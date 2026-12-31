package main

import (
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/api"
	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/apeters/mapp/web"
)

func main() {
	certFile := flag.String("cert", os.Getenv("TLS_CERT"), "TLS certificate PEM; enables HTTPS on :8443")
	keyFile := flag.String("key", os.Getenv("TLS_KEY"), "TLS private key PEM (defaults next to -cert)")
	flag.Parse()

	dataDir := env("DATA_DIR", "data")
	secret := os.Getenv("CONTROLLER_SECRET")
	if secret == "" {
		log.Println("warning: CONTROLLER_SECRET is empty; controller login will be unavailable")
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		log.Fatal(err)
	}

	st, err := store.Open(filepath.Join(dataDir, "mapp.db"))
	if err != nil {
		log.Fatal(err)
	}
	defer st.Close()

	// Seed optional PocketAI env overrides if provided
	if pURL := strings.TrimSpace(os.Getenv("POCKETAI_URL")); pURL != "" {
		cur := st.Settings()
		cur.AIEnabled = true
		cur.AIBaseURL = pURL
		if m := strings.TrimSpace(os.Getenv("POCKETAI_MODEL")); m != "" {
			cur.AIModel = m
		}
		if k := strings.TrimSpace(os.Getenv("POCKETAI_API_KEY")); k != "" {
			cur.AIAPIKey = k
		}
		_, _ = st.UpdateSettings(cur)
		log.Printf("local AI (PocketAI): %s (%s)", cur.AIBaseURL, cur.AIModel)
	}

	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		log.Fatal(err)
	}

	clientFS, err := fs.Sub(web.Client, "client")
	if err != nil {
		log.Fatal(err)
	}
	controllerFS, err := fs.Sub(web.Controller, "controller")
	if err != nil {
		log.Fatal(err)
	}

	cfToken := strings.TrimSpace(os.Getenv("CLOUDFLARE_API_TOKEN"))
	cfAccount := ""
	if cfToken == "" {
		log.Printf("voice transcription: on-device Web Speech API (set CLOUDFLARE_API_TOKEN for server Whisper)")
	} else if id, err := api.ResolveCloudflareAccountID(cfToken, os.Getenv("CLOUDFLARE_ACCOUNT_ID")); err != nil {
		log.Printf("warning: Cloudflare Whisper disabled: %v", err)
	} else {
		cfAccount = id
		log.Printf("voice transcription: on-device Web Speech + Cloudflare Whisper")
	}

	braveKey := strings.TrimSpace(os.Getenv("BRAVE_API_KEY"))
	if braveKey != "" {
		log.Printf("private search: Brave Search API enabled")
	}

	srv := api.New(st, h, bot, api.Options{
		ControllerSecret:    secret,
		CloudflareToken:     cfToken,
		CloudflareAccountID: cfAccount,
		BraveAPIKey:         braveKey,
	}, clientFS, controllerFS)

	cert := strings.TrimSpace(*certFile)
	key := strings.TrimSpace(*keyFile)
	tls := cert != ""
	if tls && key == "" {
		key = inferKey(cert)
		if key == "" {
			log.Fatal("TLS key is required: pass -key or set TLS_KEY")
		}
	}
	addr := os.Getenv("ADDR")
	if addr == "" {
		if tls {
			addr = ":8443"
		} else {
			addr = ":8080"
		}
	}
	scheme := "http"
	if tls {
		scheme = "https"
	}
	log.Printf("OnlyUs controller listening on %s", addr)
	if tls {
		log.Printf("TLS certificate: %s", cert)
		if filepath.Base(cert) == "cert.pem" {
			fc := filepath.Join(filepath.Dir(cert), "fullchain.pem")
			if _, err := os.Stat(fc); err == nil {
				log.Printf("tip: found %s next to cert.pem — use TLS_CERT=%s so Android Chrome trusts the full TLS chain and enables 1-tap PWA Home Screen install!", fc, fc)
			}
		}
	}
	log.Printf("messenger UI:   %s://localhost%s/", scheme, addr)
	log.Printf("controller UI:  %s://localhost%s/controller", scheme, addr)
	log.Printf("demo account:   @nova (automated E2EE virtual user)")

	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	if tls {
		err = httpSrv.ListenAndServeTLS(cert, key)
	} else {
		err = httpSrv.ListenAndServe()
	}
	if err != nil {
		log.Fatal(err)
	}
}

func inferKey(cert string) string {
	ext := filepath.Ext(cert)
	base := strings.TrimSuffix(cert, ext)
	dir := filepath.Dir(cert)
	candidates := []string{
		base + ".key",
		base + "-key" + ext,
		filepath.Join(dir, "key.pem"),
		filepath.Join(dir, "privkey.pem"),
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
