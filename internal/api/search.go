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
	defaultBraveSearchURL     = "https://search.brave.com/search"
	defaultBraveAPIURL        = "https://api.search.brave.com/res/v1/web/search"
	defaultStartpageSearchURL = "https://www.startpage.com/sp/search"
	searchBrowserUserAgent    = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	maxSearchHTMLBytes        = 4 << 20 // 4 MiB cap
)

var (
	reHeadOpen        = regexp.MustCompile(`(?i)<head\b[^>]*>`)
	reBodyOpen        = regexp.MustCompile(`(?i)<body\b[^>]*>`)
	reBaseTag         = regexp.MustCompile(`(?i)<base\b[^>]*>`)
	reMetaCSP         = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>`)
	reScriptBlock     = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>`)
	reMetaRefresh     = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>`)
	reAnchorOpen      = regexp.MustCompile(`(?i)<a\b([^>]*)>`)
	reAttrTarget      = regexp.MustCompile(`(?i)\s+target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)`)
	reAttrRel         = regexp.MustCompile(`(?i)\s+rel\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)`)
	reAnubisChallenge = regexp.MustCompile(`(?is)<script\b[^>]*id\s*=\s*["']anubis_challenge["'][^>]*>(.*?)</script>`)
	reAnubisPrefix    = regexp.MustCompile(`(?is)<script\b[^>]*id\s*=\s*["']anubis_base_prefix["'][^>]*>(.*?)</script>`)
)

func (s *Server) braveSearchEndpoint() string {
	if strings.TrimSpace(s.BraveSearchURL) != "" {
		return strings.TrimSpace(s.BraveSearchURL)
	}
	return defaultBraveSearchURL
}

func (s *Server) braveAPIEndpoint() string {
	if strings.TrimSpace(s.BraveAPIURL) != "" {
		return strings.TrimSpace(s.BraveAPIURL)
	}
	return defaultBraveAPIURL
}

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
				setSearchHeaders(req)
				return nil
			},
		}
	}
	return s.searchClient
}

func setSearchHeaders(req *http.Request) {
	req.Header.Set("User-Agent", searchBrowserUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,de;q=0.8")
}

// --- Brave Search Official JSON API (when BRAVE_API_KEY is configured) ---

type braveAPIResponse struct {
	Web struct {
		Results []struct {
			Title       string `json:"title"`
			URL         string `json:"url"`
			Description string `json:"description"`
			Age         string `json:"age"`
			Profile     struct {
				Name     string `json:"name"`
				LongName string `json:"long_name"`
				Img      string `json:"img"`
			} `json:"profile"`
		} `json:"results"`
	} `json:"web"`
}

func (s *Server) fetchBraveSearchAPI(ctx context.Context, q string) ([]byte, error) {
	u := fmt.Sprintf("%s?q=%s&count=20", s.braveAPIEndpoint(), url.QueryEscape(q))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Subscription-Token", s.BraveAPIKey)

	client := &http.Client{Timeout: 12 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Brave Search API returned HTTP %d", resp.StatusCode)
	}
	var parsed braveAPIResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxSearchHTMLBytes)).Decode(&parsed); err != nil {
		return nil, err
	}
	return []byte(renderBraveAPIResultsHTML(q, parsed)), nil
}

func renderBraveAPIResultsHTML(query string, data braveAPIResponse) string {
	escQ := htmlEscapeMinimal(query)
	directURL := "https://search.brave.com/search?q=" + url.QueryEscape(query)
	var b strings.Builder
	b.WriteString(`<!doctype html><html><head><meta charset="utf-8"><base href="https://search.brave.com/" target="_blank"><style>
body{margin:0;padding:18px 22px 36px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0e1218;color:#e6edf6;line-height:1.5;}
.wrap{max-width:780px;margin:0 auto;}
.hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;margin-bottom:18px;border-bottom:1px solid rgba(255,255,255,0.1);flex-wrap:wrap;}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:0.95rem;color:#fb542b;}
.ext{font-size:0.8rem;color:#94a3b8;text-decoration:none;padding:5px 11px;border:1px solid rgba(255,255,255,0.14);border-radius:999px;}
.ext:hover{color:#fff;border-color:#fb542b;}
.item{margin-bottom:20px;padding:14px 16px;border-radius:14px;background:#151b24;border:1px solid rgba(255,255,255,0.08);}
.item:hover{border-color:rgba(251,84,43,0.45);}
.src{font-size:0.78rem;color:#94a3b8;margin-bottom:3px;word-break:break-all;}
.ttl{display:inline-block;font-size:1.05rem;font-weight:650;color:#60a5fa;text-decoration:none;margin-bottom:5px;}
.ttl:hover{text-decoration:underline;}
.desc{margin:0;font-size:0.88rem;color:#cbd5e1;}
.age{font-size:0.75rem;color:#64748b;margin-left:6px;}
.empty{text-align:center;padding:36px 16px;color:#94a3b8;}
</style></head><body><div class="wrap">`)
	fmt.Fprintf(&b, `<div class="hdr"><div class="brand">🦁 Brave Search · “%s”</div><a class="ext" href="%s" target="_blank" rel="noopener noreferrer">Open on search.brave.com ↗</a></div>`, escQ, directURL)
	if len(data.Web.Results) == 0 {
		b.WriteString(`<div class="empty">No web results returned for this query.</div>`)
	}
	for _, r := range data.Web.Results {
		if r.URL == "" {
			continue
		}
		src := r.Profile.LongName
		if src == "" {
			src = r.URL
		}
		b.WriteString(`<article class="item">`)
		fmt.Fprintf(&b, `<div class="src">%s`, htmlEscapeMinimal(src))
		if r.Age != "" {
			fmt.Fprintf(&b, `<span class="age">· %s</span>`, htmlEscapeMinimal(r.Age))
		}
		b.WriteString(`</div>`)
		fmt.Fprintf(&b, `<a class="ttl" href="%s" target="_blank" rel="noopener noreferrer">%s</a>`, htmlEscapeMinimal(r.URL), htmlEscapeMinimal(r.Title))
		if r.Description != "" {
			fmt.Fprintf(&b, `<p class="desc">%s</p>`, htmlEscapeMinimal(stripHTMLTagsQuick(r.Description)))
		}
		b.WriteString(`</article>`)
	}
	b.WriteString(`</div></body></html>`)
	return b.String()
}

// --- Direct Brave Search Web Fetch ---

func isBraveBlockedOrCaptcha(status int, raw []byte) bool {
	if status == http.StatusTooManyRequests || status == http.StatusForbidden {
		return true
	}
	low := strings.ToLower(string(raw))
	return strings.Contains(low, "decided to schedule a captcha") ||
		strings.Contains(low, "flagged as being suspicious") ||
		strings.Contains(low, "pow-captcha")
}

func (s *Server) fetchBraveSearchWeb(ctx context.Context, q string) ([]byte, int, bool, error) {
	u := fmt.Sprintf("%s?q=%s&source=web", s.braveSearchEndpoint(), url.QueryEscape(q))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, 0, false, err
	}
	setSearchHeaders(req)
	req.Header.Set("Sec-Fetch-Dest", "document")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Sec-Fetch-Site", "none")
	req.Header.Set("Sec-Fetch-User", "?1")
	req.Header.Set("Upgrade-Insecure-Requests", "1")

	resp, err := s.getSearchHTTPClient().Do(req)
	if err != nil {
		return nil, 0, false, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxSearchHTMLBytes))
	if err != nil {
		return nil, resp.StatusCode, false, err
	}
	if isBraveBlockedOrCaptcha(resp.StatusCode, raw) {
		return raw, resp.StatusCode, true, nil
	}
	return raw, resp.StatusCode, false, nil
}

// --- Anubis PoW Solver (used by automatic inline fallback if Brave web triggers CloudFront 429) ---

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
		setSearchHeaders(req)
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

	if chal, basePrefix, ok := parseAnubisChallenge(raw); ok {
		hashHex, nonce, elapsed, serr := solveAnubisPoW(ctx, chal.Challenge.RandomData, chal.Challenge.Difficulty)
		if serr != nil {
			return nil, http.StatusBadGateway, fmt.Errorf("browser verification failed: %w", serr)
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
		if _, _, stillChallenge := parseAnubisChallenge(raw); stillChallenge {
			return nil, http.StatusBadGateway, fmt.Errorf("interactive verification required")
		}
	}

	return raw, status, nil
}

// handleStartpageSearch serves GET /api/search?q=... using Brave Search as the primary provider:
// 1. Official Brave Search API if BRAVE_API_KEY is configured.
// 2. Direct https://search.brave.com/search?q=... if not CAPTCHA-gated.
// 3. Seamless inline fallback with a 1-click "Open on Brave Search ↗" banner if Brave returns 429/CAPTCHA.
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

	ctx, cancel := context.WithTimeout(r.Context(), 16*time.Second)
	defer cancel()

	// Tier 1: Official Brave Search API (cleanest, fastest, zero CAPTCHA)
	if s.BraveAPIKey != "" {
		if apiHTML, err := s.fetchBraveSearchAPI(ctx, q); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Search-Provider", "brave-api")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(apiHTML)
			return
		}
	}

	// Tier 2: Direct https://search.brave.com/search?q=...
	if raw, status, blocked, err := s.fetchBraveSearchWeb(ctx, q); err == nil && !blocked && status >= 200 && status < 400 {
		processed := rewriteSearchHTML(raw, "https://search.brave.com/", "")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Search-Provider", "brave-web")
		w.Header().Set("X-Search-Upstream-Status", fmt.Sprintf("%d", status))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(processed)
		return
	}

	// Tier 3: Brave web requested a browser CAPTCHA (HTTP 429) — serve live inline results via
	// our Anubis-solving fallback so the user never hits a dead end, plus a direct Brave link bar.
	spURL := fmt.Sprintf("%s?query=%s", s.startpageSearchEndpoint(), url.QueryEscape(q))
	if raw, status, err := s.fetchStartpageWithChallenge(ctx, spURL); err == nil && status >= 200 && status < 400 {
		banner := renderBraveSwitchBanner(q)
		processed := rewriteSearchHTML(raw, "https://www.startpage.com/", banner)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Search-Provider", "brave-fallback")
		w.Header().Set("X-Search-Upstream-Status", fmt.Sprintf("%d", status))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(processed)
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusBadGateway)
	_, _ = io.WriteString(w, renderSearchFallbackHTML(q, "Brave Search requested browser verification on this network. Open directly on search.brave.com or set BRAVE_API_KEY on the server for direct Brave API results."))
}

func renderBraveSwitchBanner(query string) string {
	direct := "https://search.brave.com/search?q=" + url.QueryEscape(query)
	return fmt.Sprintf(`<div style="font-family:system-ui,-apple-system,sans-serif;background:#131722;color:#e2e8f0;padding:8px 14px;font-size:12.5px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;border-bottom:1px solid rgba(255,255,255,0.12);">`+
		`<span>🦁 Brave Search requested a browser CAPTCHA for server proxy — showing inline results automatically. <span style="opacity:.75;">(Tip: set <code>BRAVE_API_KEY</code> for direct Brave API results.)</span></span>`+
		`<a href="%s" target="_blank" rel="noopener noreferrer" style="background:#fb542b;color:#fff;text-decoration:none;font-weight:700;padding:5px 11px;border-radius:999px;white-space:nowrap;">Open on Brave Search ↗</a>`+
		`</div>`, direct)
}

// rewriteSearchHTML prepares fetched search HTML for clean, safe rendering inside OnlyUs's
// sandboxed iframe: strips scripts/meta-CSP/frame-busting tags and injects <base href="..." target="_blank">
// so relative styles/images resolve and result links open cleanly in a new tab.
func rewriteSearchHTML(raw []byte, baseHref, topBanner string) []byte {
	html := string(raw)
	html = reScriptBlock.ReplaceAllString(html, "")
	html = reMetaCSP.ReplaceAllString(html, "")
	html = reMetaRefresh.ReplaceAllString(html, "")
	html = reBaseTag.ReplaceAllString(html, "")
	// Force every <a> link to open in a new browser tab instead of navigating inside the sandboxed iframe.
	html = reAnchorOpen.ReplaceAllStringFunc(html, func(tag string) string {
		m := reAnchorOpen.FindStringSubmatch(tag)
		if len(m) < 2 {
			return tag
		}
		attrs := reAttrTarget.ReplaceAllString(m[1], "")
		attrs = reAttrRel.ReplaceAllString(attrs, "")
		return `<a` + attrs + ` target="_blank" rel="noopener noreferrer">`
	})

	inject := fmt.Sprintf(`<base href="%s" target="_blank"><style>body{margin:0;opacity:1 !important;animation:none !important;}</style>`, baseHref)
	if loc := reHeadOpen.FindStringIndex(html); loc != nil {
		var buf bytes.Buffer
		buf.Grow(len(html) + len(inject) + len(topBanner))
		buf.WriteString(html[:loc[1]])
		buf.WriteString(inject)
		buf.WriteString(html[loc[1]:])
		html = buf.String()
	} else {
		html = "<!doctype html><html><head>" + inject + "</head><body>" + html + "</body></html>"
	}

	if topBanner != "" {
		if bloc := reBodyOpen.FindStringIndex(html); bloc != nil {
			html = html[:bloc[1]] + topBanner + html[bloc[1]:]
		}
	}
	return []byte(html)
}

func renderSearchFallbackHTML(query, reason string) string {
	escQ := htmlEscapeMinimal(query)
	escReason := htmlEscapeMinimal(reason)
	direct := "https://search.brave.com/search?q=" + url.QueryEscape(query)
	return fmt.Sprintf(`<!doctype html>
<html><head><meta charset="utf-8"><style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1118;color:#e2e8f0;display:grid;place-items:center;min-height:90vh;margin:0;padding:24px;}
.card{max-width:480px;background:#131c27;border:1px solid rgba(255,255,255,0.12);border-radius:18px;padding:24px;text-align:center;}
h2{margin:0 0 8px;font-size:1.1rem;}
p{color:#94a3b8;font-size:0.9rem;line-height:1.45;}
a{display:inline-block;margin-top:14px;padding:10px 18px;border-radius:999px;background:#fb542b;color:#fff;text-decoration:none;font-weight:700;}
</style></head><body><div class="card">
<h2>🦁 Brave Search: “%s”</h2>
<p>%s</p>
<a href="%s" target="_blank" rel="noopener noreferrer">Open directly on search.brave.com ↗</a>
</div></body></html>`, escQ, escReason, direct)
}

func htmlEscapeMinimal(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}
