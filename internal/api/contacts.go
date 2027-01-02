package api

import (
	"crypto/tls"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"net/url"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func (s *Server) publicBaseURL(r *http.Request) string {
	st := s.Store.Settings()
	if strings.TrimSpace(st.PublicBaseURL) != "" {
		return strings.TrimRight(strings.TrimSpace(st.PublicBaseURL), "/")
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
	if host == "" {
		host = strings.TrimSpace(r.Host)
	}
	if host == "" {
		host = "localhost:8080"
	}
	return scheme + "://" + host
}

func sendControllerEmail(st store.Settings, toEmail, subject, htmlBody string) error {
	host := strings.TrimSpace(st.SMTPHost)
	fromRaw := strings.TrimSpace(st.SMTPFrom)
	if host == "" || fromRaw == "" {
		return fmt.Errorf("SMTP is not configured in Controller Settings (SMTP Host & From Address are required)")
	}
	port := st.SMTPPort
	if port <= 0 || port > 65535 {
		port = 587
	}
	fromAddr := fromRaw
	if parsed, err := mail.ParseAddress(fromRaw); err == nil && parsed.Address != "" {
		fromAddr = parsed.Address
	}
	toAddr := strings.TrimSpace(toEmail)
	if parsed, err := mail.ParseAddress(toAddr); err == nil && parsed.Address != "" {
		toAddr = parsed.Address
	}

	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	dialer := &net.Dialer{Timeout: 12 * time.Second}
	tlsCfg := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}

	var client *smtp.Client
	if st.SMTPTLS || port == 465 {
		conn, err := tls.DialWithDialer(dialer, "tcp", addr, tlsCfg)
		if err != nil {
			return fmt.Errorf("SMTP TLS dial failed: %w", err)
		}
		c, err := smtp.NewClient(conn, host)
		if err != nil {
			conn.Close()
			return fmt.Errorf("SMTP client init failed: %w", err)
		}
		client = c
	} else {
		conn, err := dialer.Dial("tcp", addr)
		if err != nil {
			return fmt.Errorf("SMTP dial failed: %w", err)
		}
		c, err := smtp.NewClient(conn, host)
		if err != nil {
			conn.Close()
			return fmt.Errorf("SMTP client init failed: %w", err)
		}
		client = c
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(tlsCfg); err != nil {
				client.Close()
				return fmt.Errorf("SMTP STARTTLS failed: %w", err)
			}
		}
	}
	defer client.Close()

	if strings.TrimSpace(st.SMTPUser) != "" {
		auth := smtp.PlainAuth("", strings.TrimSpace(st.SMTPUser), st.SMTPPass, host)
		if err := client.Auth(auth); err != nil {
			return fmt.Errorf("SMTP authentication failed: %w", err)
		}
	}

	if err := client.Mail(fromAddr); err != nil {
		return fmt.Errorf("SMTP MAIL FROM failed: %w", err)
	}
	if err := client.Rcpt(toAddr); err != nil {
		return fmt.Errorf("SMTP RCPT TO failed: %w", err)
	}
	w, err := client.Data()
	if err != nil {
		return fmt.Errorf("SMTP DATA failed: %w", err)
	}

	cleanSubj := strings.NewReplacer("\r", "", "\n", "").Replace(subject)
	msg := strings.Join([]string{
		"From: " + fromRaw,
		"To: " + toAddr,
		"Subject: " + cleanSubj,
		"Date: " + time.Now().UTC().Format(time.RFC1123Z),
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=UTF-8",
		"",
		htmlBody,
	}, "\r\n")

	if _, err := w.Write([]byte(msg)); err != nil {
		_ = w.Close()
		return fmt.Errorf("SMTP write failed: %w", err)
	}
	if err := w.Close(); err != nil {
		return fmt.Errorf("SMTP finalize failed: %w", err)
	}
	_ = client.Quit()
	return nil
}

func (s *Server) sendVerificationEmailForUser(r *http.Request, u store.User, token string) (string, error) {
	verifyURL := s.publicBaseURL(r) + "/api/auth/verify-email?token=" + url.QueryEscape(token)
	st := s.Store.Settings()
	body := fmt.Sprintf(`<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0b0f17;color:#e5edf7;padding:32px;">
<div style="max-width:520px;margin:0 auto;background:#131a26;border:1px solid #243044;border-radius:16px;padding:28px;">
  <h2 style="margin:0 0 12px;color:#ffffff;">Confirm your OnlyUs email</h2>
  <p style="line-height:1.55;color:#cbd5e1;">Hi %s,</p>
  <p style="line-height:1.55;color:#cbd5e1;">Please confirm that you own this email address to finish activating your OnlyUs account:</p>
  <p style="margin:24px 0;"><a href="%s" style="display:inline-block;background:#10b981;color:#052e16;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:10px;">Confirm Email Address</a></p>
  <p style="font-size:12px;color:#94a3b8;word-break:break-all;">Or copy and open this link in your browser:<br>%s</p>
  <p style="font-size:12px;color:#64748b;margin-top:20px;">This link expires in 24 hours. If you did not sign up for OnlyUs, you can safely ignore this message.</p>
</div></body></html>`,
		html.EscapeString(u.Nickname),
		html.EscapeString(verifyURL),
		html.EscapeString(verifyURL),
	)
	err := sendControllerEmail(st, u.Email, "Confirm your OnlyUs email address", body)
	if err != nil {
		log.Printf("[onlyus] verification email failed for %s (%v) — manual link: %s", u.Email, err, verifyURL)
	}
	return verifyURL, err
}

func (s *Server) handleVerifyEmail(w http.ResponseWriter, r *http.Request) {
	tok := strings.TrimSpace(r.URL.Query().Get("token"))
	u, err := s.Store.VerifyEmailByToken(tok)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OnlyUs · Verification Failed</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#070a10;color:#e5edf7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:24px;">
  <div style="max-width:440px;background:#111722;border:1px solid #233044;border-radius:18px;padding:28px;text-align:center;">
    <div style="font-size:42px;margin-bottom:10px;">⚠️</div>
    <h2 style="margin:0 0 10px;">Verification Link Invalid</h2>
    <p style="color:#94a3b8;line-height:1.5;">%s</p>
    <a href="/" style="display:inline-block;margin-top:16px;background:#10b981;color:#052e16;font-weight:700;text-decoration:none;padding:10px 20px;border-radius:10px;">Back to OnlyUs</a>
  </div>
</body></html>`, html.EscapeString(err.Error()))
		return
	}
	if s.Demo != nil && u.PublicKeyJWK != "" {
		s.Demo.WelcomeUser(u)
	}
	s.notifyUsersChanged()
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OnlyUs · Email Verified</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#070a10;color:#e5edf7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:24px;">
  <div style="max-width:440px;background:#111722;border:1px solid #233044;border-radius:18px;padding:28px;text-align:center;">
    <div style="font-size:44px;margin-bottom:10px;">✅</div>
    <h2 style="margin:0 0 10px;">Email Confirmed!</h2>
    <p style="color:#cbd5e1;line-height:1.5;">Welcome, <strong>%s</strong>. Your OnlyUs account is now verified and ready to sign in.</p>
    <a href="/" style="display:inline-block;margin-top:16px;background:#10b981;color:#052e16;font-weight:700;text-decoration:none;padding:11px 22px;border-radius:10px;">Open OnlyUs</a>
  </div>
</body></html>`, html.EscapeString(u.Nickname))
}

func (s *Server) handleResendVerification(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email string `json:"email"`
	}
	if err := readJSON(r, &in); err != nil || strings.TrimSpace(in.Email) == "" {
		writeError(w, http.StatusBadRequest, "email is required")
		return
	}
	u, err := s.Store.UserByEmail(in.Email)
	if err != nil || u.IsDemo || u.EmailVerified {
		// Polite generic response so unverified-status probing is minimized
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"message": "If an unverified account exists for that email, a fresh confirmation link has been sent.",
		})
		return
	}
	tok, err := s.Store.CreateEmailVerificationToken(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if _, err := s.sendVerificationEmailForUser(r, u, tok); err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not send verification email: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"message": "A fresh confirmation email has been sent. Please check your inbox.",
	})
}

// --- Contact Requests & In-Person QR Verification ---

func (s *Server) handleListContactRequests(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	inc, out, err := s.Store.ListContactRequests(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"incoming": inc,
		"outgoing": out,
	})
}

func (s *Server) handleRequestContactByEmail(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Email string `json:"email"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	reqView, targetID, autoAccepted, err := s.Store.RequestContactByEmail(u.ID, in.Email)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	var conv *store.Conversation
	if autoAccepted && targetID != "" {
		if c, cerr := s.Store.EnsureDM(u.ID, targetID); cerr == nil {
			if full, ferr := s.Store.GetConversationForUser(c.ID, u.ID, s.Hub.OnlineMap()); ferr == nil {
				conv = &full
			}
		}
		s.Hub.SendToUser(targetID, hub.Envelope{Type: "usersChanged"})
	}
	if targetID != "" {
		s.Hub.SendToUser(targetID, hub.Envelope{Type: "contactRequestsChanged"})
	}
	s.Hub.SendToUser(u.ID, hub.Envelope{Type: "contactRequestsChanged"})
	writeJSON(w, http.StatusCreated, map[string]any{
		"request":      reqView,
		"autoAccepted": autoAccepted,
		"conversation": conv,
	})
}

func (s *Server) handleRespondContactRequest(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Accept bool `json:"accept"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	reqID := r.PathValue("id")
	fromUserID, err := s.Store.RespondContactRequest(reqID, u.ID, in.Accept)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	var conv *store.Conversation
	if in.Accept && fromUserID != "" {
		if c, cerr := s.Store.EnsureDM(u.ID, fromUserID); cerr == nil {
			if full, ferr := s.Store.GetConversationForUser(c.ID, u.ID, s.Hub.OnlineMap()); ferr == nil {
				conv = &full
			}
		}
		s.Hub.SendToUser(fromUserID, hub.Envelope{Type: "usersChanged"})
		s.Hub.SendToUser(u.ID, hub.Envelope{Type: "usersChanged"})
	}
	if fromUserID != "" {
		s.Hub.SendToUser(fromUserID, hub.Envelope{Type: "contactRequestsChanged"})
	}
	s.Hub.SendToUser(u.ID, hub.Envelope{Type: "contactRequestsChanged"})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"accepted":     in.Accept,
		"conversation": conv,
	})
}

func (s *Server) handleMyQR(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"userId":      u.ID,
		"handle":      u.Handle,
		"nickname":    u.Nickname,
		"fingerprint": store.KeyFingerprint(u.PublicKeyJWK),
		"qrText":      store.BuildQRPayload(u),
	})
}

func (s *Server) handleQRScan(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		QRText      string `json:"qrText"`
		UserID      string `json:"userId"`
		Handle      string `json:"handle"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	targetID := strings.TrimSpace(in.UserID)
	targetHandle := strings.TrimSpace(in.Handle)
	fp := strings.TrimSpace(in.Fingerprint)
	if strings.TrimSpace(in.QRText) != "" {
		var perr error
		targetID, targetHandle, fp, perr = store.ParseQRPayload(in.QRText)
		if perr != nil {
			writeError(w, http.StatusBadRequest, perr.Error())
			return
		}
	}

	target, err := s.Store.AddAndVerifyContactByQR(u.ID, targetID, targetHandle, fp)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	var conv *store.Conversation
	if c, cerr := s.Store.EnsureDM(u.ID, target.ID); cerr == nil {
		if full, ferr := s.Store.GetConversationForUser(c.ID, u.ID, s.Hub.OnlineMap()); ferr == nil {
			conv = &full
		}
	}
	s.Hub.SendToUser(target.ID, hub.Envelope{Type: "usersChanged"})
	s.Hub.SendToUser(target.ID, hub.Envelope{Type: "contactRequestsChanged"})
	s.Hub.SendToUser(u.ID, hub.Envelope{Type: "usersChanged"})
	s.Hub.SendToUser(u.ID, hub.Envelope{Type: "contactRequestsChanged"})

	writeJSON(w, http.StatusOK, map[string]any{
		"verified":     true,
		"user":         target,
		"conversation": conv,
	})
}

// --- Controller Admin Helpers (SMTP Test + Manual User Verification) ---

func (s *Server) handleControllerSMTPTest(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		To       string `json:"to"`
		SMTPHost string `json:"smtpHost"`
		SMTPPort int    `json:"smtpPort"`
		SMTPUser string `json:"smtpUser"`
		SMTPPass string `json:"smtpPass"`
		SMTPFrom string `json:"smtpFrom"`
		SMTPTLS  bool   `json:"smtpTls"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	st := s.Store.Settings()
	if strings.TrimSpace(in.SMTPHost) != "" {
		st.SMTPHost = strings.TrimSpace(in.SMTPHost)
	}
	if in.SMTPPort > 0 {
		st.SMTPPort = in.SMTPPort
	}
	if strings.TrimSpace(in.SMTPUser) != "" {
		st.SMTPUser = strings.TrimSpace(in.SMTPUser)
	}
	if strings.TrimSpace(in.SMTPPass) != "" {
		st.SMTPPass = strings.TrimSpace(in.SMTPPass)
	}
	if strings.TrimSpace(in.SMTPFrom) != "" {
		st.SMTPFrom = strings.TrimSpace(in.SMTPFrom)
	}
	st.SMTPTLS = in.SMTPTLS

	to := strings.TrimSpace(in.To)
	if to == "" {
		to = st.SMTPFrom
	}
	if to == "" {
		writeError(w, http.StatusBadRequest, "Enter a recipient or From email address to send the test email")
		return
	}
	err := sendControllerEmail(st, to, "OnlyUs SMTP Test Email", "<p>Your OnlyUs Controller SMTP settings are working properly.</p>")
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sentTo": to})
}

func (s *Server) handleControllerVerifyUser(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	u, err := s.Store.SetUserEmailVerified(r.PathValue("id"), true)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": u})
}
