package api

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	defaultStartpageSearchURL = "https://www.startpage.com/sp/search"
	maxSearchHTMLBytes        = 4 << 20 // 4 MiB cap
)

var (
	reHeadOpen     = regexp.MustCompile(`(?i)<head\b[^>]*>`)
	reBaseTag      = regexp.MustCompile(`(?i)<base\b[^>]*>`)
	reMetaCSP      = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>`)
	reScriptBlock  = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>`)
	reMetaRefresh  = regexp.MustCompile(`(?i)<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>`)
)

// startpageSearchEndpoint allows tests to point to an httptest.Server while production uses Startpage.
func (s *Server) startpageSearchEndpoint() string {
	if strings.TrimSpace(s.StartpageURL) != "" {
		return strings.TrimSpace(s.StartpageURL)
	}
	return defaultStartpageSearchURL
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
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to construct search request")
		return
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9,de;q=0.8")

	client := &http.Client{Timeout: 12 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, renderSearchFallbackHTML(q, "Could not reach Startpage right now: "+err.Error()))
		return
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxSearchHTMLBytes))
	if err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, renderSearchFallbackHTML(q, "Failed reading Startpage response."))
		return
	}

	processed := rewriteStartpageHTML(raw, "https://www.startpage.com/")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Search-Upstream-Status", fmt.Sprintf("%d", resp.StatusCode))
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
