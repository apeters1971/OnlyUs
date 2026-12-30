package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func TestStartpageSearchEndpoint(t *testing.T) {
	// Mock Startpage upstream server
	var receivedQuery string
	mockSP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedQuery = r.URL.Query().Get("query")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("X-Frame-Options", "DENY")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>Startpage</title><meta http-equiv="Content-Security-Policy" content="frame-ancestors 'none'"><script>alert('xss')</script></head><body><main><a href="/result/1">OnlyUs Privacy Result</a></main></body></html>`)
	}))
	defer mockSP.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "search-test.db"))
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
	srv.StartpageURL = mockSP.URL + "/sp/search"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Unauthenticated must be 401
	unauth, _ := http.Get(ts.URL + "/api/search?q=onlyus")
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth, got %d", unauth.StatusCode)
	}
	unauth.Body.Close()

	// Register authenticated user
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	_, pub, _ := demo.GenerateKeyPair()
	regBody, _ := json.Marshal(map[string]any{
		"nickname":     "Alice",
		"email":        "alice@search.test",
		"password":     "pass1234",
		"publicKeyJwk": pub,
	})
	regRes, err := client.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(regBody))
	if err != nil || regRes.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: %v %v", err, regRes)
	}
	regRes.Body.Close()

	// Empty query -> 400
	emptyRes, _ := client.Get(ts.URL + "/api/search")
	if emptyRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty query, got %d", emptyRes.StatusCode)
	}
	emptyRes.Body.Close()

	// Real query -> proxies Startpage HTML, injects <base>, strips <script> & meta CSP & X-Frame-Options
	res, err := client.Get(ts.URL + "/api/search?q=onlyus+p2p+messenger")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("search failed: err=%v res=%v", err, res)
	}
	bodyBytes, _ := io.ReadAll(res.Body)
	res.Body.Close()
	body := string(bodyBytes)

	if receivedQuery != "onlyus p2p messenger" {
		t.Fatalf("expected upstream query %q, got %q", "onlyus p2p messenger", receivedQuery)
	}
	if res.Header.Get("X-Frame-Options") != "" {
		t.Fatalf("expected X-Frame-Options not forwarded, got %q", res.Header.Get("X-Frame-Options"))
	}
	if !strings.Contains(body, `<base href="https://www.startpage.com/" target="_blank">`) {
		t.Fatalf("expected injected base tag, got: %s", body)
	}
	if strings.Contains(body, "<script>") || strings.Contains(body, "frame-ancestors") {
		t.Fatalf("expected scripts and meta CSP stripped, got: %s", body)
	}
	if !strings.Contains(body, "OnlyUs Privacy Result") {
		t.Fatalf("expected result content preserved, got: %s", body)
	}
}

func TestStartpageAnubisChallengeResolution(t *testing.T) {
	const randomData = "abcdef0123456789testchallenge"
	const chalID = "chal-test-1"
	const verifiedCookie = "anubis_ok=1"

	challengeHits := 0
	mockSP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.within.website/x/cmd/anubis/api/pass-challenge" {
			id := r.URL.Query().Get("id")
			nonce := r.URL.Query().Get("nonce")
			respHash := r.URL.Query().Get("response")
			redir := r.URL.Query().Get("redir")
			sum := sha256.Sum256([]byte(randomData + nonce))
			expected := hex.EncodeToString(sum[:])
			if id != chalID || respHash != expected || !strings.HasPrefix(expected, "000") {
				http.Error(w, "bad pow", http.StatusForbidden)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "anubis_ok", Value: "1", Path: "/"})
			http.Redirect(w, r, redir, http.StatusFound)
			return
		}
		if c, err := r.Cookie("anubis_ok"); err != nil || c.Value != "1" {
			challengeHits++
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, `<!doctype html><html><head>`+
				`<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast","difficulty":3},"challenge":{"id":"`+chalID+`","randomData":"`+randomData+`","difficulty":3}}</script>`+
				`<script id="anubis_base_prefix" type="application/json">""</script>`+
				`</head><body><p>Verifying...</p></body></html>`)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>Startpage</title></head><body><main><h1>Results for `+r.URL.Query().Get("query")+`</h1></main></body></html>`)
	}))
	defer mockSP.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "search-anubis.db"))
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
	srv.StartpageURL = mockSP.URL + "/sp/search"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@anubis.test")

	// First search solves Anubis PoW and returns the real results page
	res, err := alice.Get(ts.URL + "/api/search?q=privacy")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("first search failed: err=%v res=%v", err, res)
	}
	b1, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !strings.Contains(string(b1), "Results for privacy") {
		t.Fatalf("expected real results after solving Anubis PoW, got: %s", string(b1))
	}

	// Second search must reuse the persisted cookie without hitting Anubis again!
	res2, err := alice.Get(ts.URL + "/api/search?q=golang")
	if err != nil || res2.StatusCode != http.StatusOK {
		t.Fatalf("second search failed: err=%v res=%v", err, res2)
	}
	b2, _ := io.ReadAll(res2.Body)
	res2.Body.Close()
	if !strings.Contains(string(b2), "Results for golang") {
		t.Fatalf("expected real results on second query, got: %s", string(b2))
	}
	if challengeHits != 1 {
		t.Fatalf("expected Anubis challenge solved once and cookie reused, got %d hits", challengeHits)
	}
	_ = verifiedCookie
}
