package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	htmlpkg "html"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	defaultBraveSearchURL = "https://search.brave.com/search"
	defaultBraveAPIURL    = "https://api.search.brave.com/res/v1/web/search"
	maxSearchHTMLBytes    = 4 << 20 // 4 MiB cap
)

var (
	reScriptBlock = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>`)
	reMetaCSP     = regexp.MustCompile(`(?is)<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>`)
	reMetaRefresh = regexp.MustCompile(`(?is)<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>`)
	reBaseTag     = regexp.MustCompile(`(?is)<base\b[^>]*>`)
	reHeadOpen    = regexp.MustCompile(`(?i)<head\b[^>]*>`)
	reBodyOpen    = regexp.MustCompile(`(?i)<body\b[^>]*>`)
	reAnchorOpen  = regexp.MustCompile(`(?is)<a\b([^>]*)>`)
	reAttrTarget  = regexp.MustCompile(`(?i)\s+target\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)`)
	reAttrRel     = regexp.MustCompile(`(?i)\s+rel\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)`)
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

// getSearchHTTPClient returns a shared HTTP client with a persistent cookie jar
// for Brave Search requests.
func (s *Server) getSearchHTTPClient() *http.Client {
	s.searchMu.Lock()
	defer s.searchMu.Unlock()
	if s.searchClient == nil {
		jar, _ := cookiejar.New(nil)
		s.searchClient = &http.Client{
			Timeout: 14 * time.Second,
			Jar:     jar,
		}
	}
	return s.searchClient
}

func setSearchHeaders(req *http.Request) {
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
}

// --- Official Brave Search API (used automatically whenever BRAVE_API_KEY is set) ---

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
	resp, err := s.getSearchHTTPClient().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("brave api status %d", resp.StatusCode)
	}
	var parsed braveAPIResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxSearchHTMLBytes)).Decode(&parsed); err != nil {
		return nil, err
	}
	return []byte(renderBraveAPIResultsHTML(q, parsed)), nil
}

func renderBraveAPIResultsHTML(query string, data braveAPIResponse) string {
	escQ := htmlpkg.EscapeString(query)
	directURL := "https://search.brave.com/search?q=" + url.QueryEscape(query)
	var b strings.Builder
	b.WriteString(`<!doctype html><html><head><meta charset="utf-8"><base href="https://search.brave.com/" target="_blank"><style>
*{box-sizing:border-box}
body{margin:0;padding:18px 22px 40px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0d1117;color:#e6edf3;line-height:1.5}
.hdr{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:14px;margin-bottom:18px;border-bottom:1px solid rgba(255,255,255,0.08)}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:15px;color:#fb542b}
.ext{color:#93c5fd;text-decoration:none;font-size:13px;font-weight:600;padding:6px 12px;border-radius:999px;border:1px solid rgba(147,197,253,0.3)}
.ext:hover{background:rgba(147,197,253,0.1)}
.list{max-width:780px;display:flex;flex-direction:column;gap:18px}
.card{padding:14px 16px;border-radius:14px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07)}
.site{font-size:12px;color:#8b949e;margin-bottom:3px;word-break:break-all}
.title{display:inline-block;font-size:17px;font-weight:600;color:#60a5fa;text-decoration:none;margin-bottom:4px}
.title:hover{text-decoration:underline}
.desc{font-size:13.5px;color:#c9d1d9;margin:0}
.age{font-size:11.5px;color:#8b949e;margin-left:8px}
.empty{color:#8b949e;padding:24px 0}
</style></head><body>`)
	fmt.Fprintf(&b, `<div class="hdr"><div class="brand">🦁 Brave Search · “%s”</div><a class="ext" href="%s" target="_blank" rel="noopener noreferrer">Open on search.brave.com ↗</a></div>`, escQ, directURL)
	b.WriteString(`<div class="list">`)
	if len(data.Web.Results) == 0 {
		fmt.Fprintf(&b, `<div class="empty">No web results returned for “%s”. <a class="title" href="%s" target="_blank" rel="noopener noreferrer">Try on search.brave.com ↗</a></div>`, escQ, directURL)
	}
	for _, r := range data.Web.Results {
		site := r.Profile.LongName
		if site == "" {
			site = r.Profile.Name
		}
		if site == "" {
			site = r.URL
		}
		fmt.Fprintf(&b, `<article class="card"><div class="site">%s`, htmlpkg.EscapeString(site))
		if r.Age != "" {
			fmt.Fprintf(&b, `<span class="age">· %s</span>`, htmlpkg.EscapeString(r.Age))
		}
		fmt.Fprintf(&b, `</div><a class="title" href="%s" target="_blank" rel="noopener noreferrer">%s</a><p class="desc">%s</p></article>`,
			htmlpkg.EscapeString(r.URL),
			htmlpkg.EscapeString(r.Title),
			htmlpkg.EscapeString(r.Description),
		)
	}
	b.WriteString(`</div></body></html>`)
	return b.String()
}

// --- Direct Brave Search Web Fetcher ---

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

// handleBraveSearch serves GET /api/search?q=... strictly via Brave Search:
// 1. Official Brave Search API if BRAVE_API_KEY is configured.
// 2. Direct https://search.brave.com/search?q=... if not CAPTCHA-gated.
// 3. Direct Brave Search launch card (never redirects to another provider).
func (s *Server) handleBraveSearch(w http.ResponseWriter, r *http.Request) {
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

	ctx, cancel := context.WithTimeout(r.Context(), 14*time.Second)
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

	// Tier 3: Brave web requested browser PoW verification — stay strictly on Brave Search
	// (no third-party fallback).
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Search-Provider", "brave-direct")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, renderSearchFallbackHTML(q, "Brave Search requires your browser session (or a server BRAVE_API_KEY for inline results)."))
}

// rewriteSearchHTML prepares fetched Brave Search HTML for clean, safe rendering inside OnlyUs's
// sandboxed iframe: strips scripts/meta-CSP/frame-busting tags and forces every <a> link to open
// cleanly in a new browser tab.
func rewriteSearchHTML(raw []byte, baseHref, topBanner string) []byte {
	html := string(raw)
	html = reScriptBlock.ReplaceAllString(html, "")
	html = reMetaCSP.ReplaceAllString(html, "")
	html = reMetaRefresh.ReplaceAllString(html, "")
	html = reBaseTag.ReplaceAllString(html, "")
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
		if loc := reBodyOpen.FindStringIndex(html); loc != nil {
			html = html[:loc[1]] + topBanner + html[loc[1]:]
		}
	}
	return []byte(html)
}

func renderSearchFallbackHTML(query, reason string) string {
	escQ := htmlpkg.EscapeString(query)
	escR := htmlpkg.EscapeString(reason)
	direct := "https://search.brave.com/search?q=" + url.QueryEscape(query)
	return fmt.Sprintf(`<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b1118;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;padding:24px;}
.card{max-width:480px;text-align:center;background:#121b26;border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:28px 24px;}
h2{margin:0 0 8px;font-size:19px;color:#fb542b;}
p{margin:0 0 18px;color:#94a3b8;font-size:14px;line-height:1.5;}
a{display:inline-block;padding:11px 20px;border-radius:999px;background:#fb542b;color:#fff;font-weight:700;text-decoration:none;}
a:hover{filter:brightness(1.08);}
code{background:rgba(255,255,255,0.08);padding:2px 6px;border-radius:6px;font-size:12px;}
</style></head><body><div class="card">
<h2>🦁 Brave Search · “%s”</h2>
<p>%s</p>
<a href="%s" target="_blank" rel="noopener noreferrer">Open on search.brave.com ↗</a>
</div></body></html>`, escQ, escR, direct)
}
