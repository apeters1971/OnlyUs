package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// LinkPreview holds rich metadata prefetched on the sender's behalf so the
// entire preview (including a compact thumbnail) can be encrypted inside the
// E2EE message payload without leaking the recipient's IP address.
type LinkPreview struct {
	URL         string `json:"url"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	SiteName    string `json:"siteName,omitempty"`
	Domain      string `json:"domain,omitempty"`
	Kind        string `json:"kind,omitempty"`    // "youtube" | "website"
	VideoID     string `json:"videoId,omitempty"` // YouTube 11-char video ID
	Author      string `json:"author,omitempty"`
	ImageData   string `json:"imageData,omitempty"` // compact data:image/jpeg;base64,...
}

const (
	previewMaxHTMLBytes  = 512 * 1024
	previewMaxImageBytes = 2 * 1024 * 1024
	previewMaxThumbWidth = 480
	previewUserAgent     = "Mozilla/5.0 (compatible; DirectApp/1.0; +https://directapp.local)"
)

// linkPreviewClientOverride is nil in production (using the SSRF-hardened client).
// Tests may override it to point at local httptest servers.
var linkPreviewClientOverride *http.Client

func (s *Server) handleLinkPreview(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	if rawURL == "" {
		writeError(w, http.StatusBadRequest, "url parameter is required")
		return
	}
	parsed, err := validatePreviewURL(rawURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	client := linkPreviewClientOverride
	if client == nil {
		client = newSafePreviewClient()
	}

	prev, err := fetchLinkPreview(ctx, client, parsed)
	if err != nil {
		writeError(w, http.StatusBadGateway, "could not fetch link preview")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"preview": prev})
}

func validatePreviewURL(raw string) (*url.URL, error) {
	if len(raw) > 2048 {
		return nil, errors.New("url is too long")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, errors.New("invalid url")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, errors.New("only http and https urls are supported")
	}
	if u.User != nil {
		return nil, errors.New("credentials in url are not allowed")
	}
	return u, nil
}

func isPublicIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		// Block CGNAT 100.64.0.0/10 and 0.0.0.0/8 and broadcast
		if ip4[0] == 0 || (ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127) || ip4[0] >= 240 {
			return false
		}
	}
	return true
}

func newSafePreviewClient() *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, errors.New("dns lookup failed")
			}
			var v4s, v6s []net.IP
			for _, ipAddr := range ips {
				if !isPublicIP(ipAddr.IP) {
					return nil, errors.New("blocked private or local network address")
				}
				if ipAddr.IP.To4() != nil {
					v4s = append(v4s, ipAddr.IP)
				} else {
					v6s = append(v6s, ipAddr.IP)
				}
			}
			// Prefer IPv4 first, then fall back to IPv6 so networks without IPv6 routing never fail!
			ordered := append(v4s, v6s...)
			var lastErr error
			for _, ip := range ordered {
				conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr == nil {
				lastErr = errors.New("no reachable public ip")
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Timeout:   8 * time.Second,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if _, err := validatePreviewURL(req.URL.String()); err != nil {
				return err
			}
			return nil
		},
	}
}

var ytIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)

// extractYouTubeID recognizes watch, youtu.be, shorts, embed, and live URLs.
func extractYouTubeID(u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	host = strings.TrimPrefix(host, "www.")
	host = strings.TrimPrefix(host, "m.")
	host = strings.TrimPrefix(host, "music.")

	if host == "youtu.be" {
		seg := strings.Trim(u.Path, "/")
		if i := strings.IndexByte(seg, '/'); i >= 0 {
			seg = seg[:i]
		}
		if ytIDPattern.MatchString(seg) {
			return seg
		}
		return ""
	}
	if host != "youtube.com" && host != "youtube-nocookie.com" {
		return ""
	}
	if v := u.Query().Get("v"); ytIDPattern.MatchString(v) {
		return v
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) >= 2 {
		switch parts[0] {
		case "shorts", "embed", "live", "v":
			if ytIDPattern.MatchString(parts[1]) {
				return parts[1]
			}
		}
	}
	return ""
}

func fetchLinkPreview(ctx context.Context, client *http.Client, target *url.URL) (LinkPreview, error) {
	domain := strings.TrimPrefix(strings.ToLower(target.Hostname()), "www.")
	prev := LinkPreview{
		URL:    target.String(),
		Domain: domain,
		Kind:   "website",
	}

	// Fast path for YouTube URLs using public oEmbed API + hqdefault thumbnail
	if vid := extractYouTubeID(target); vid != "" {
		prev.Kind = "youtube"
		prev.VideoID = vid
		prev.SiteName = "YouTube"
		if yt, err := fetchYouTubeOEmbed(ctx, client, vid); err == nil && yt.Title != "" {
			prev.Title = yt.Title
			prev.Author = yt.AuthorName
			prev.Description = yt.AuthorName
			// Prefer mqdefault.jpg (clean 16:9 without black letterbox bars), fallback to oEmbed thumbnail.
			mqThumb := fmt.Sprintf("https://i.ytimg.com/vi/%s/mqdefault.jpg", vid)
			if dataURI, err := fetchAndShrinkThumbnail(ctx, client, mqThumb); err == nil {
				prev.ImageData = dataURI
			} else if yt.ThumbnailURL != "" {
				if dataURI, err := fetchAndShrinkThumbnail(ctx, client, yt.ThumbnailURL); err == nil {
					prev.ImageData = dataURI
				}
			}
			return prev, nil
		}
	}

	// Standard OpenGraph / Twitter Card / HTML <title> scrape
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return prev, err
	}
	req.Header.Set("User-Agent", previewUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")
	req.Header.Set("Accept-Language", "en-US,en;q=0.8,de;q=0.7")

	res, err := client.Do(req)
	if err != nil {
		return prev, err
	}
	defer res.Body.Close()

	if res.StatusCode < 200 || res.StatusCode >= 400 {
		return prev, fmt.Errorf("upstream status %d", res.StatusCode)
	}

	ct := strings.ToLower(res.Header.Get("Content-Type"))
	if !strings.Contains(ct, "text/html") && !strings.Contains(ct, "application/xhtml") {
		// Still handle direct image links gracefully
		if strings.HasPrefix(ct, "image/jpeg") || strings.HasPrefix(ct, "image/png") {
			rawImg, _ := io.ReadAll(io.LimitReader(res.Body, previewMaxImageBytes))
			if dataURI, err := shrinkImageToDataURI(rawImg); err == nil {
				prev.Title = domain
				prev.ImageData = dataURI
				return prev, nil
			}
		}
		return prev, errors.New("unsupported content type")
	}

	rawHTML, err := io.ReadAll(io.LimitReader(res.Body, previewMaxHTMLBytes))
	if err != nil {
		return prev, err
	}
	meta := parseHTMLMetadata(string(rawHTML))
	if prev.Title == "" {
		prev.Title = truncateClean(firstNonEmpty(meta["og:title"], meta["twitter:title"], meta["title"]), 160)
	}
	if prev.Description == "" {
		prev.Description = truncateClean(firstNonEmpty(meta["og:description"], meta["twitter:description"], meta["description"]), 240)
	}
	if prev.SiteName == "" {
		prev.SiteName = truncateClean(firstNonEmpty(meta["og:site_name"], domain), 60)
	}

	imgRaw := firstNonEmpty(meta["og:image"], meta["twitter:image"], meta["twitter:image:src"])
	if imgRaw != "" {
		baseURL := res.Request.URL
		if resolved, err := baseURL.Parse(imgRaw); err == nil {
			if _, vErr := validatePreviewURL(resolved.String()); vErr == nil {
				if dataURI, err := fetchAndShrinkThumbnail(ctx, client, resolved.String()); err == nil {
					prev.ImageData = dataURI
				}
			}
		}
	}

	if prev.Title == "" && prev.Description == "" && prev.ImageData == "" {
		return prev, errors.New("no preview metadata found")
	}
	if prev.Title == "" {
		prev.Title = prev.Domain
	}
	return prev, nil
}

type ytOEmbedResp struct {
	Title        string `json:"title"`
	AuthorName   string `json:"author_name"`
	ThumbnailURL string `json:"thumbnail_url"`
}

func fetchYouTubeOEmbed(ctx context.Context, client *http.Client, videoID string) (ytOEmbedResp, error) {
	var out ytOEmbedResp
	watchURL := "https://www.youtube.com/watch?v=" + videoID
	ep := "https://www.youtube.com/oembed?url=" + url.QueryEscape(watchURL) + "&format=json"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep, nil)
	if err != nil {
		return out, err
	}
	req.Header.Set("User-Agent", previewUserAgent)
	res, err := client.Do(req)
	if err != nil {
		return out, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return out, fmt.Errorf("oembed status %d", res.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64*1024)).Decode(&out); err != nil {
		return out, err
	}
	return out, nil
}

var (
	reTitleTag  = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reMetaTag   = regexp.MustCompile(`(?is)<meta\s+[^>]+>`)
	reAttrPair  = regexp.MustCompile(`(?is)([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>` + "`" + `]+))`)
	reMultiWS   = regexp.MustCompile(`\s+`)
)

func parseHTMLMetadata(doc string) map[string]string {
	out := make(map[string]string)
	if m := reTitleTag.FindStringSubmatch(doc); len(m) > 1 {
		out["title"] = cleanMetaValue(m[1])
	}
	for _, tag := range reMetaTag.FindAllString(doc, 120) {
		attrs := make(map[string]string)
		for _, pair := range reAttrPair.FindAllStringSubmatch(tag, 12) {
			key := strings.ToLower(pair[1])
			val := firstNonEmpty(pair[2], pair[3], pair[4])
			attrs[key] = val
		}
		k := strings.ToLower(firstNonEmpty(attrs["property"], attrs["name"]))
		v := cleanMetaValue(attrs["content"])
		if k != "" && v != "" {
			if _, exists := out[k]; !exists {
				out[k] = v
			}
		}
	}
	return out
}

func cleanMetaValue(s string) string {
	s = html.UnescapeString(s)
	s = reMultiWS.ReplaceAllString(strings.TrimSpace(s), " ")
	return s
}

func truncateClean(s string, maxRunes int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= maxRunes {
		return string(r)
	}
	return strings.TrimSpace(string(r[:maxRunes-1])) + "…"
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func fetchAndShrinkThumbnail(ctx context.Context, client *http.Client, imgURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, imgURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", previewUserAgent)
	req.Header.Set("Accept", "image/jpeg,image/png,image/*;q=0.5")
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return "", fmt.Errorf("img status %d", res.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, previewMaxImageBytes))
	if err != nil || len(raw) == 0 {
		return "", errors.New("empty image")
	}
	if dataURI, err := shrinkImageToDataURI(raw); err == nil {
		return dataURI, nil
	}
	// Pass through compact WebP thumbnails natively (all modern browsers render WebP)
	ct := strings.ToLower(res.Header.Get("Content-Type"))
	if strings.Contains(ct, "image/webp") && len(raw) <= 96*1024 {
		return "data:image/webp;base64," + base64.StdEncoding.EncodeToString(raw), nil
	}
	return "", errors.New("unsupported image format")
}

func shrinkImageToDataURI(raw []byte) (string, error) {
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return "", errors.New("invalid image dimensions")
	}
	dw, dh := sw, sh
	if dw > previewMaxThumbWidth {
		dh = max(1, (sh*previewMaxThumbWidth)/sw)
		dw = previewMaxThumbWidth
	}
	if dh > 320 {
		dw = max(1, (dw*320)/dh)
		dh = 320
	}

	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	// Fast bilinear downscale (zero external dependencies)
	for y := 0; y < dh; y++ {
		sy := (float64(y)+0.5)*float64(sh)/float64(dh) - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		y1 := min(y0+1, sh-1)
		fy := sy - float64(y0)
		for x := 0; x < dw; x++ {
			sx := (float64(x)+0.5)*float64(sw)/float64(dw) - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			x1 := min(x0+1, sw-1)
			fx := sx - float64(x0)

			c00 := color.RGBAModel.Convert(src.At(b.Min.X+x0, b.Min.Y+y0)).(color.RGBA)
			c10 := color.RGBAModel.Convert(src.At(b.Min.X+x1, b.Min.Y+y0)).(color.RGBA)
			c01 := color.RGBAModel.Convert(src.At(b.Min.X+x0, b.Min.Y+y1)).(color.RGBA)
			c11 := color.RGBAModel.Convert(src.At(b.Min.X+x1, b.Min.Y+y1)).(color.RGBA)

			lerp := func(a, b, c, d uint8) uint8 {
				top := float64(a)*(1-fx) + float64(b)*fx
				bot := float64(c)*(1-fx) + float64(d)*fx
				return uint8(top*(1-fy) + bot*fy + 0.5)
			}
			dst.SetRGBA(x, y, color.RGBA{
				R: lerp(c00.R, c10.R, c01.R, c11.R),
				G: lerp(c00.G, c10.G, c01.G, c11.G),
				B: lerp(c00.B, c10.B, c01.B, c11.B),
				A: 255,
			})
		}
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 74}); err != nil {
		return "", err
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}
