package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func TestBraveSearchWebEndpoint(t *testing.T) {
	mockBrave := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query().Get("q")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>Brave</title><meta http-equiv="Content-Security-Policy" content="frame-ancestors 'none'"><script>alert(1)</script></head><body style="opacity:0"><a href="https://example.org/doc" target="_self">Result for `+q+`</a></body></html>`)
	}))
	defer mockBrave.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "search-brave-web.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret"}, nil, nil)
	srv.BraveSearchURL = mockBrave.URL + "/search"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@brave.test")
	res, err := alice.Get(ts.URL + "/api/search?q=onlyus")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("brave web search failed: %v %v", err, res)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	body := string(raw)

	if res.Header.Get("X-Search-Provider") != "brave-web" {
		t.Fatalf("expected X-Search-Provider brave-web, got %q", res.Header.Get("X-Search-Provider"))
	}
	if !strings.Contains(body, `<base href="https://search.brave.com/" target="_blank">`) {
		t.Fatalf("expected injected Brave base href, got: %s", body)
	}
	if !strings.Contains(body, `target="_blank" rel="noopener noreferrer"`) {
		t.Fatalf("expected links rewritten to open in new tab, got: %s", body)
	}
	if strings.Contains(body, "<script>") || strings.Contains(body, "frame-ancestors") {
		t.Fatalf("expected scripts and meta CSP stripped, got: %s", body)
	}
}

func TestBraveSearchOfficialAPIEndpoint(t *testing.T) {
	mockAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Subscription-Token") != "BSA-test-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"web": map[string]any{
				"results": []map[string]any{
					{
						"title":       "OnlyUs Encrypted Messenger",
						"url":         "https://example.org/onlyus",
						"description": "End-to-end encrypted chats & Brave Search.",
						"age":         "2 days ago",
						"profile":     map[string]any{"name": "Example", "long_name": "example.org"},
					},
				},
			},
		})
	}))
	defer mockAPI.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "search-brave-api.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret", BraveAPIKey: "BSA-test-key"}, nil, nil)
	srv.BraveAPIURL = mockAPI.URL + "/res/v1/web/search"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@braveapi.test")
	res, err := alice.Get(ts.URL + "/api/search?q=onlyus")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("brave api search failed: %v %v", err, res)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	body := string(raw)

	if res.Header.Get("X-Search-Provider") != "brave-api" {
		t.Fatalf("expected brave-api provider, got %q", res.Header.Get("X-Search-Provider"))
	}
	if !strings.Contains(body, "OnlyUs Encrypted Messenger") || !strings.Contains(body, `target="_blank" rel="noopener noreferrer"`) {
		t.Fatalf("expected rendered Brave API result card with new-tab links, got: %s", body)
	}
}

func TestBraveCaptchaStaysStrictlyOnBraveSearch(t *testing.T) {
	mockBrave429 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, "Brave Search decided to schedule a captcha for you")
	}))
	defer mockBrave429.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "search-brave-direct.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret"}, nil, nil)
	srv.BraveSearchURL = mockBrave429.URL + "/search"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@bravedirect.test")
	res, err := alice.Get(ts.URL + "/api/search?q=privacy")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 brave-direct launch card, got %v %v", err, res)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	body := string(raw)

	if res.Header.Get("X-Search-Provider") != "brave-direct" {
		t.Fatalf("expected brave-direct provider, got %q", res.Header.Get("X-Search-Provider"))
	}
	if !strings.Contains(body, "https://search.brave.com/search?q=privacy") {
		t.Fatalf("expected direct search.brave.com link, got: %s", body)
	}
	if strings.Contains(strings.ToLower(body), "startpage") {
		t.Fatalf("must never reference startpage, got: %s", body)
	}
}
