package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	defaultStartpageSearchURL = "https://www.startpage.com/sp/search"
	startpageUserAgent        = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	maxSearchHTMLBytes        = 4 << 20 // 4 MiB cap
)

var (
	reHeadOpen        = regexp.MustCompile(`(?i)<head\b[^>]*>`)
	reBaseTag         = regexp.MustCompile(`(?i)<base\b[^>]*>`)
	reMetaCSP         = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>`)
	reScriptBlock     = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>`)
	reMetaRefresh     = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>`)
	reAnubisChallenge = regexp.MustCompile(`(?is)<script\b[^>]*id\s*=\s*["']anubis_challenge["'][^>]*>(.*?)</script>`)
	reAnubisPrefix    = regexp.MustCompile(`(?is)<script\b[^>]*id\s*=\s*["']anubis_base_prefix["'][^>]*>(.*?)</script>`)
)

// startpageSearchEndpoint allows tests to point to an httptest.Server while production uses Startpage.
func (s *Server) startpageSearchEndpoint() string {
	if strings.TrimSpace(s.StartpageURL) != "" {
		return strings.TrimSpace(s.StartpageURL)
	}
	return defaultStartpageSearchURL
}

func (s *Server) getSearchHTTPClient() *http.Client {
	s.searchMu.Lock()
	defer s.searchMu.Unlock()
	if s.searchClient == nil {
		jar, _ := cookiejar.New(nil)
		s.searchClient = &http.Client{
			Jar:     jar,
			Timeout: 15 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 10 {
					return fmt.Errorf("too many redirects")
				}
				setStartpageHeaders(req)
				return nil
			},
		}
	}
	return s.searchClient
}

func setStartpageHeaders(req *http.Request) {
	req.Header.Set("User-Agent", startpageUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,de;q=0.8")
}

type anubisChallengeDoc struct {
	Rules struct {
		Algorithm  string `json:"algorithm"`
		Difficulty int    `json:"difficulty"`
	} `json:"rules"`
	Challenge struct {
		ID         string `json:"id"`
		Method     string `json:"method"`
		RandomData string `json:"randomData"`
		Difficulty int    `json:"difficulty"`
	} `json:"challenge"`
}

func parseAnubisChallenge(raw []byte) (anubisChallengeDoc, string, bool) {
	m := reAnubisChallenge.FindSubmatch(raw)
	if m == nil {
		return anubisChallengeDoc{}, "", false
	}
	var doc anubisChallengeDoc
	if err := json.Unmarshal(bytes.TrimSpace(m[1]), &doc); err != nil {
		return anubisChallengeDoc{}, "", false
	}
	if doc.Challenge.ID == "" || doc.Challenge.RandomData == "" {
		return anubisChallengeDoc{}, "", false
	}
	if doc.Challenge.Difficulty <= 0 {
		doc.Challenge.Difficulty = doc.Rules.Difficulty
	}
	if doc.Challenge.Difficulty <= 0 {
		doc.Challenge.Difficulty = 4
	}
	prefix := ""
	if pm := reAnubisPrefix.FindSubmatch(raw); pm != nil {
		_ = json.Unmarshal(bytes.TrimSpace(pm[1]), &prefix)
	}
	return doc, strings.TrimRight(prefix, "/"), true
}

// solveAnubisPoW solves Anubis's SHA-256 leading-hex-zero Proof of Work (sha256(randomData + nonce)).
func solveAnubisPoW(ctx context.Context, randomData string, difficulty int) (string, uint64, time.Duration, error) {
	if difficulty > 6 {
		return "", 0, 0, fmt.Errorf("challenge difficulty %d exceeds local cap", difficulty)
	}
	start := time.Now()
	fullZeroBytes := difficulty / 2
	halfZeroByte := difficulty%2 == 1
	prefixBytes := []byte(randomData)
	var numBuf [32]byte
	buf := make([]byte, 0, len(prefixBytes)+24)

	for nonce := uint64(0); ; nonce++ {
		if (nonce & 0x3fff) == 0 {
			if err := ctx.Err(); err != nil {
				return "", 0, time.Since(start), err
			}
		}
		buf = append(buf[:0], prefixBytes...)
		buf = append(buf, strconv.AppendUint(numBuf[:0], nonce, 10)...)
		sum := sha256.Sum256(buf)

		ok := true
		for i := 0; i < fullZeroBytes; i++ {
			if sum[i] != 0 {
				ok = false
				break
			}
		}
		if ok && halfZeroByte && (sum[fullZeroBytes]>>4) != 0 {
			ok = false
		}
		if ok {
			return hex.EncodeToString(sum[:]), nonce, time.Since(start), nil
		}
	}
}

func (s *Server) fetchStartpageWithChallenge(ctx context.Context, targetURL string) ([]byte, int, error) {
	client := s.getSearchHTTPClient()

	doGet := func(u string) ([]byte, int, *url.URL, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, 0, nil, err
		}
		setStartpageHeaders(req)
		resp, err := client.Do(req)
		if err != nil {
			return nil, 0, nil, err
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxSearchHTMLBytes))
		return body, resp.StatusCode, resp.Request.URL, err
	}

	raw, status, finalURL, err := doGet(targetURL)
	if err != nil {
		return nil, status, err
	}

	// Startpage uses Anubis Proof-of-Work browser verification on fresh sessions.
	// Solve it transparently in Go (~5-15ms for difficulty 4) and persist the verified cookie in our jar.
	if chal, basePrefix, ok := parseAnubisChallenge(raw); ok {
		hashHex, nonce, elapsed, serr := solveAnubisPoW(ctx, chal.Challenge.RandomData, chal.Challenge.Difficulty)
		if serr != nil {
			return nil, http.StatusBadGateway, fmt.Errorf("Startpage browser verification failed: %w", serr)
		}
		origin := "https://www.startpage.com"
		redirPath := targetURL
		if finalURL != nil {
			origin = finalURL.Scheme + "://" + finalURL.Host
			redirPath = finalURL.RequestURI()
		} else if pu, perr := url.Parse(targetURL); perr == nil && pu.Host != "" {
			origin = pu.Scheme + "://" + pu.Host
			redirPath = pu.RequestURI()
		}
		elapsedMs := elapsed.Milliseconds()
		if elapsedMs < 1 {
			elapsedMs = 1
		}
		params := url.Values{}
		params.Set("id", chal.Challenge.ID)
		params.Set("response", hashHex)
		params.Set("nonce", strconv.FormatUint(nonce, 10))
		params.Set("redir", redirPath)
		params.Set("elapsedTime", strconv.FormatInt(elapsedMs, 10))

		passURL := fmt.Sprintf("%s%s/.within.website/x/cmd/anubis/api/pass-challenge?%s", origin, basePrefix, params.Encode())
		raw, status, _, err = doGet(passURL)
		if err != nil {
			return nil, status, err
		}
		// If Anubis returned another challenge, fail cleanly to fallback link instead of hanging on "Verifying...".
		if _, _, stillChallenge := parseAnubisChallenge(raw); stillChallenge {
			return nil, http.StatusBadGateway, fmt.Errorf("Startpage requested interactive verification")
		}
	}

	return raw, status, nil
}

func (s *Server) handleStartpageSearch(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		q = strings.TrimSpace(r.URL.Query().Get("query"))
	}
	if q == "" {
		writeError(w, http.StatusBadRequest, "query parameter q is required")
		return
	}
	if len(q) > 400 {
		q = q[:400]
	}

	targetURL := fmt.Sprintf("%s?query=%s", s.startpageSearchEndpoint(), url.QueryEscape(q))
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	raw, upstreamStatus, err := s.fetchStartpageWithChallenge(ctx, targetURL)
	if err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, renderSearchFallbackHTML(q, "Could not complete Startpage search inline: "+err.Error()))
		return
	}

	processed := rewriteStartpageHTML(raw, "https://www.startpage.com/")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Search-Upstream-Status", fmt.Sprintf("%d", upstreamStatus))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(processed)
}

// rewriteStartpageHTML prepares fetched Startpage HTML for clean, safe rendering inside OnlyUs's
// sandboxed iframe: strips scripts/meta-CSP/frame-busting tags and injects <base href="..." target="_blank">
// so relative styles/images resolve and result links open cleanly in a new tab.
func rewriteStartpageHTML(raw []byte, baseHref string) []byte {
	html := string(raw)
	html = reScriptBlock.ReplaceAllString(html, "")
	html = reMetaCSP.ReplaceAllString(html, "")
	html = reMetaRefresh.ReplaceAllString(html, "")
	html = reBaseTag.ReplaceAllString(html, "")

	inject := fmt.Sprintf(`<base href="%s" target="_blank"><style>body{margin:0;}</style>`, baseHref)
	if loc := reHeadOpen.FindStringIndex(html); loc != nil {
		var buf bytes.Buffer
		buf.Grow(len(html) + len(inject))
		buf.WriteString(html[:loc[1]])
		buf.WriteString(inject)
		buf.WriteString(html[loc[1]:])
		return buf.Bytes()
	}
	return []byte("<!doctype html><html><head>" + inject + "</head><body>" + html + "</body></html>")
}

func renderSearchFallbackHTML(query, reason string) string {
	escQ := htmlEscapeMinimal(query)
	escReason := htmlEscapeMinimal(reason)
	direct := "https://www.startpage.com/sp/search?query=" + url.QueryEscape(query)
	return fmt.Sprintf(`<!doctype html>
<html><head><meta charset="utf-8"><style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1118;color:#e2e8f0;display:grid;place-items:center;min-height:90vh;margin:0;padding:24px;}
.card{max-width:460px;background:#131c27;border:1px solid rgba(255,255,255,0.12);border-radius:18px;padding:24px;text-align:center;}
h2{margin:0 0 8px;font-size:1.1rem;}
p{color:#94a3b8;font-size:0.9rem;line-height:1.45;}
a{display:inline-block;margin-top:14px;padding:10px 18px;border-radius:999px;background:#10b981;color:#fff;text-decoration:none;font-weight:700;}
</style></head><body><div class="card">
<h2>Startpage Search: “%s”</h2>
<p>%s</p>
<a href="%s" target="_blank" rel="noopener noreferrer">Open directly on Startpage ↗</a>
</div></body></html>`, escQ, escReason, direct)
}

func htmlEscapeMinimal(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}
