package api

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/store"
)

type EmailMessageItem struct {
	ID       string `json:"id"`
	From     string `json:"from"`
	To       string `json:"to"`
	Subject  string `json:"subject"`
	Date     string `json:"date"`
	Snippet  string `json:"snippet"`
	BodyText string `json:"bodyText,omitempty"`
	BodyHTML string `json:"bodyHtml,omitempty"`
	Unread   bool   `json:"unread"`
}

func (s *Server) handleListEmailAccounts(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	list, err := s.Store.ListEmailAccounts(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": list})
}

func (s *Server) handleCreateEmailAccount(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Name          string `json:"name"`
		Provider      string `json:"provider"`
		EmailAddress  string `json:"emailAddress"`
		OAuthClientID string `json:"oauthClientId"`
		IMAPHost      string `json:"imapHost"`
		IMAPPort      int    `json:"imapPort"`
		SMTPHost      string `json:"smtpHost"`
		SMTPPort      int    `json:"smtpPort"`
		Username      string `json:"username"`
		Password      string `json:"password"`
		UseTLS        *bool  `json:"useTls"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	useTLS := true
	if in.UseTLS != nil {
		useTLS = *in.UseTLS
	}
	acc, err := s.Store.CreateEmailAccount(store.CreateEmailAccountInput{
		UserID:        u.ID,
		Name:          in.Name,
		Provider:      in.Provider,
		EmailAddress:  in.EmailAddress,
		OAuthClientID: in.OAuthClientID,
		IMAPHost:      in.IMAPHost,
		IMAPPort:      in.IMAPPort,
		SMTPHost:      in.SMTPHost,
		SMTPPort:      in.SMTPPort,
		Username:      in.Username,
		Password:      in.Password,
		UseTLS:        useTLS,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"account": acc})
}

func (s *Server) handleDeleteEmailAccount(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.Store.DeleteEmailAccount(r.PathValue("id"), u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleListNativeEmailMessages fetches recent inbox messages for a native IMAP/SMTP account.
func (s *Server) handleListNativeEmailMessages(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sec, err := s.Store.GetEmailAccountSecret(r.PathValue("id"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if sec.Provider != "smtp" {
		writeError(w, http.StatusBadRequest, "Gmail and Outlook accounts sync directly in the browser via OAuth REST APIs")
		return
	}
	if strings.TrimSpace(sec.IMAPHost) == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"messages": []EmailMessageItem{},
			"note":     "No IMAP host configured for this native account (SMTP send-only).",
		})
		return
	}
	user := sec.Username
	if user == "" {
		user = sec.EmailAddress
	}
	msgs, err := fetchIMAPInbox(sec.IMAPHost, sec.IMAPPort, user, sec.Password, sec.UseTLS, 25)
	if err != nil {
		writeError(w, http.StatusBadGateway, "IMAP sync failed: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
}

// handleSendNativeEmail sends an email via the user's configured native SMTP server.
func (s *Server) handleSendNativeEmail(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sec, err := s.Store.GetEmailAccountSecret(r.PathValue("id"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if sec.Provider != "smtp" || strings.TrimSpace(sec.SMTPHost) == "" {
		writeError(w, http.StatusBadRequest, "SMTP host is not configured for this account")
		return
	}
	var in struct {
		To      string `json:"to"`
		Subject string `json:"subject"`
		Body    string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	toAddr := strings.TrimSpace(in.To)
	if toAddr == "" || !strings.Contains(toAddr, "@") {
		writeError(w, http.StatusBadRequest, "valid recipient email is required")
		return
	}
	fromAddr := strings.TrimSpace(sec.EmailAddress)
	if fromAddr == "" {
		fromAddr = sec.Username
	}
	if err := sendNativeSMTP(sec, fromAddr, toAddr, in.Subject, in.Body); err != nil {
		writeError(w, http.StatusBadGateway, "SMTP send failed: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Pure-Go Minimal IMAP4rev1 Client (TLS / Plain) ---

var (
	reIMAPExists  = regexp.MustCompile(`(?i)^\*\s+(\d+)\s+EXISTS`)
	reIMAPLiteral = regexp.MustCompile(`\{(\d+)\}\r?\n?$`)
)

func fetchIMAPInbox(host string, port int, username, password string, useTLS bool, limit int) ([]EmailMessageItem, error) {
	if port <= 0 {
		port = 993
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	var err error
	if useTLS || port == 993 {
		conn, err = tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{ServerName: host})
	} else {
		conn, err = dialer.Dial("tcp", addr)
	}
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))

	br := bufio.NewReaderSize(conn, 64<<10)
	// Greeting
	if _, err := br.ReadString('\n'); err != nil {
		return nil, fmt.Errorf("greeting: %w", err)
	}

	tagSeq := 0
	sendCmd := func(cmd string) ([]string, [][]byte, error) {
		tagSeq++
		tag := fmt.Sprintf("A%04d", tagSeq)
		if _, err := fmt.Fprintf(conn, "%s %s\r\n", tag, cmd); err != nil {
			return nil, nil, err
		}
		var lines []string
		var literals [][]byte
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				return lines, literals, err
			}
			lines = append(lines, line)
			if m := reIMAPLiteral.FindStringSubmatch(line); m != nil {
				n, _ := strconv.Atoi(m[1])
				if n > 0 && n <= 4<<20 {
					lit := make([]byte, n)
					if _, err := io.ReadFull(br, lit); err != nil {
						return lines, literals, err
					}
					literals = append(literals, lit)
				}
			}
			if strings.HasPrefix(line, tag+" ") {
				if strings.HasPrefix(strings.ToUpper(line), tag+" OK") {
					return lines, literals, nil
				}
				return lines, literals, fmt.Errorf("imap error: %s", strings.TrimSpace(line))
			}
		}
	}

	quoteIMAP := func(s string) string {
		s = strings.ReplaceAll(s, `\`, `\\`)
		s = strings.ReplaceAll(s, `"`, `\"`)
		return `"` + s + `"`
	}

	if _, _, err := sendCmd("LOGIN " + quoteIMAP(username) + " " + quoteIMAP(password)); err != nil {
		return nil, fmt.Errorf("login: %w", err)
	}
	selLines, _, err := sendCmd("EXAMINE INBOX")
	if err != nil {
		return nil, fmt.Errorf("select inbox: %w", err)
	}

	exists := 0
	for _, l := range selLines {
		if m := reIMAPExists.FindStringSubmatch(l); m != nil {
			exists, _ = strconv.Atoi(m[1])
		}
	}
	if exists == 0 {
		_, _, _ = sendCmd("LOGOUT")
		return []EmailMessageItem{}, nil
	}

	start := exists - limit + 1
	if start < 1 {
		start = 1
	}
	// Fetch latest messages (peek so we don't accidentally alter Seen flags)
	_, lits, err := sendCmd(fmt.Sprintf("FETCH %d:%d (FLAGS BODY.PEEK[])", start, exists))
	_, _, _ = sendCmd("LOGOUT")
	if err != nil {
		return nil, fmt.Errorf("fetch: %w", err)
	}

	items := make([]EmailMessageItem, 0, len(lits))
	for i := len(lits) - 1; i >= 0; i-- {
		seqNum := start + i
		items = append(items, parseRFC822Email(fmt.Sprintf("imap-%d", seqNum), lits[i]))
	}
	return items, nil
}

func parseRFC822Email(id string, raw []byte) EmailMessageItem {
	item := EmailMessageItem{
		ID:      id,
		Subject: "(No subject)",
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		item.BodyText = string(raw)
		item.Snippet = truncateSnippet(item.BodyText, 140)
		return item
	}
	dec := new(mime.WordDecoder)
	decodeHdr := func(v string) string {
		if v == "" {
			return ""
		}
		if d, err := dec.DecodeHeader(v); err == nil {
			return d
		}
		return v
	}
	item.From = decodeHdr(msg.Header.Get("From"))
	item.To = decodeHdr(msg.Header.Get("To"))
	if subj := decodeHdr(msg.Header.Get("Subject")); strings.TrimSpace(subj) != "" {
		item.Subject = subj
	}
	if dt, err := msg.Header.Date(); err == nil {
		item.Date = dt.UTC().Format(time.RFC3339)
	} else {
		item.Date = msg.Header.Get("Date")
	}

	textBody, htmlBody := extractMIMEBodies(msg.Header.Get("Content-Type"), msg.Header.Get("Content-Transfer-Encoding"), msg.Body)
	item.BodyText = textBody
	item.BodyHTML = htmlBody
	if textBody != "" {
		item.Snippet = truncateSnippet(textBody, 140)
	} else if htmlBody != "" {
		item.Snippet = truncateSnippet(stripHTMLTagsQuick(htmlBody), 140)
	}
	return item
}

func extractMIMEBodies(ct, cte string, body io.Reader) (string, string) {
	if ct == "" {
		ct = "text/plain"
	}
	mt, params, err := mime.ParseMediaType(ct)
	if err != nil {
		b, _ := io.ReadAll(io.LimitReader(decodeTransfer(cte, body), 512<<10))
		return string(b), ""
	}
	if strings.HasPrefix(mt, "multipart/") && params["boundary"] != "" {
		mr := multipart.NewReader(body, params["boundary"])
		var textOut, htmlOut string
		for {
			part, err := mr.NextPart()
			if err != nil {
				break
			}
			t, h := extractMIMEBodies(part.Header.Get("Content-Type"), part.Header.Get("Content-Transfer-Encoding"), part)
			if textOut == "" && t != "" {
				textOut = t
			}
			if htmlOut == "" && h != "" {
				htmlOut = h
			}
			part.Close()
		}
		return textOut, htmlOut
	}
	b, _ := io.ReadAll(io.LimitReader(decodeTransfer(cte, body), 512<<10))
	if mt == "text/html" {
		return "", string(b)
	}
	if strings.HasPrefix(mt, "text/") {
		return string(b), ""
	}
	return "", ""
}

func decodeTransfer(cte string, r io.Reader) io.Reader {
	switch strings.ToLower(strings.TrimSpace(cte)) {
	case "base64":
		return base64.NewDecoder(base64.StdEncoding, r)
	case "quoted-printable":
		return quotedprintable.NewReader(r)
	default:
		return r
	}
}

var reQuickHTMLTag = regexp.MustCompile(`<[^>]+>`)

func stripHTMLTagsQuick(s string) string {
	return strings.Join(strings.Fields(reQuickHTMLTag.ReplaceAllString(s, " ")), " ")
}

func truncateSnippet(s string, maxLen int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "…"
}

func sendNativeSMTP(sec store.EmailAccountSecret, fromAddr, toAddr, subject, body string) error {
	port := sec.SMTPPort
	if port <= 0 {
		port = 587
	}
	addr := net.JoinHostPort(sec.SMTPHost, strconv.Itoa(port))
	user := sec.Username
	if user == "" {
		user = sec.EmailAddress
	}
	cleanHdr := func(v string) string {
		return strings.NewReplacer("\r", "", "\n", "").Replace(strings.TrimSpace(v))
	}
	msg := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n%s",
		cleanHdr(fromAddr), cleanHdr(toAddr), cleanHdr(subject), body)

	var auth smtp.Auth
	if user != "" && sec.Password != "" {
		auth = smtp.PlainAuth("", user, sec.Password, sec.SMTPHost)
	}
	// Implicit TLS on port 465
	if port == 465 {
		conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", addr, &tls.Config{ServerName: sec.SMTPHost})
		if err != nil {
			return err
		}
		c, err := smtp.NewClient(conn, sec.SMTPHost)
		if err != nil {
			conn.Close()
			return err
		}
		defer c.Close()
		if auth != nil {
			if err := c.Auth(auth); err != nil {
				return err
			}
		}
		if err := c.Mail(fromAddr); err != nil {
			return err
		}
		if err := c.Rcpt(toAddr); err != nil {
			return err
		}
		wc, err := c.Data()
		if err != nil {
			return err
		}
		if _, err := io.WriteString(wc, msg); err != nil {
			wc.Close()
			return err
		}
		if err := wc.Close(); err != nil {
			return err
		}
		return c.Quit()
	}
	return smtp.SendMail(addr, auth, fromAddr, []string{toAddr}, []byte(msg))
}
