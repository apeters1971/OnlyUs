package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

type EmailAccount struct {
	ID            string    `json:"id"`
	UserID        string    `json:"userId"`
	Name          string    `json:"name"`
	Provider      string    `json:"provider"` // "gmail" | "outlook" | "smtp"
	EmailAddress  string    `json:"emailAddress"`
	OAuthClientID string    `json:"oauthClientId,omitempty"`
	IMAPHost      string    `json:"imapHost,omitempty"`
	IMAPPort      int       `json:"imapPort,omitempty"`
	SMTPHost      string    `json:"smtpHost,omitempty"`
	SMTPPort      int       `json:"smtpPort,omitempty"`
	Username      string    `json:"username,omitempty"`
	HasPassword   bool      `json:"hasPassword,omitempty"`
	UseTLS        bool      `json:"useTls"`
	CreatedAt     time.Time `json:"createdAt"`
}

// EmailAccountSecret extends EmailAccount with stored credentials for backend IMAP/SMTP operations only.
type EmailAccountSecret struct {
	EmailAccount
	Password string
}

type CreateEmailAccountInput struct {
	UserID        string
	Name          string
	Provider      string
	EmailAddress  string
	OAuthClientID string
	IMAPHost      string
	IMAPPort      int
	SMTPHost      string
	SMTPPort      int
	Username      string
	Password      string
	UseTLS        bool
}

func (s *Store) CreateEmailAccount(in CreateEmailAccountInput) (EmailAccount, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return EmailAccount{}, fmt.Errorf("channel name is required")
	}
	if len(name) > 80 {
		name = name[:80]
	}
	prov := strings.ToLower(strings.TrimSpace(in.Provider))
	switch prov {
	case "gmail", "outlook", "smtp":
	default:
		return EmailAccount{}, fmt.Errorf("provider must be gmail, outlook, or smtp")
	}
	addr := strings.TrimSpace(in.EmailAddress)
	imapPort := in.IMAPPort
	if imapPort <= 0 {
		imapPort = 993
	}
	smtpPort := in.SMTPPort
	if smtpPort <= 0 {
		smtpPort = 587
	}
	useTLS := 0
	if in.UseTLS {
		useTLS = 1
	}
	id := newID()
	ts := fmtTime(now())
	_, err := s.db.Exec(`
INSERT INTO email_accounts(id, user_id, name, provider, email_address, oauth_client_id, imap_host, imap_port, smtp_host, smtp_port, username, password, use_tls, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, in.UserID, name, prov, addr, strings.TrimSpace(in.OAuthClientID),
		strings.TrimSpace(in.IMAPHost), imapPort, strings.TrimSpace(in.SMTPHost), smtpPort,
		strings.TrimSpace(in.Username), in.Password, useTLS, ts,
	)
	if err != nil {
		return EmailAccount{}, err
	}
	acc, err := s.GetEmailAccountSecret(id, in.UserID)
	if err != nil {
		return EmailAccount{}, err
	}
	return acc.EmailAccount, nil
}

func (s *Store) ListEmailAccounts(userID string) ([]EmailAccount, error) {
	rows, err := s.db.Query(`
SELECT id, user_id, name, provider, email_address, oauth_client_id, imap_host, imap_port, smtp_host, smtp_port, username, password, use_tls, created_at
FROM email_accounts
WHERE user_id=?
ORDER BY created_at ASC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EmailAccount{}
	for rows.Next() {
		sec, err := scanEmailAccount(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sec.EmailAccount)
	}
	return out, rows.Err()
}

func (s *Store) GetEmailAccountSecret(id, userID string) (EmailAccountSecret, error) {
	row := s.db.QueryRow(`
SELECT id, user_id, name, provider, email_address, oauth_client_id, imap_host, imap_port, smtp_host, smtp_port, username, password, use_tls, created_at
FROM email_accounts
WHERE id=? AND user_id=?`, id, userID)
	sec, err := scanEmailAccount(row)
	if err == sql.ErrNoRows {
		return EmailAccountSecret{}, ErrNotFound
	}
	return sec, err
}

func (s *Store) DeleteEmailAccount(id, userID string) error {
	res, err := s.db.Exec(`DELETE FROM email_accounts WHERE id=? AND user_id=?`, id, userID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func scanEmailAccount(rs rowScanner) (EmailAccountSecret, error) {
	var sec EmailAccountSecret
	var useTLS int
	var created string
	if err := rs.Scan(
		&sec.ID, &sec.UserID, &sec.Name, &sec.Provider, &sec.EmailAddress, &sec.OAuthClientID,
		&sec.IMAPHost, &sec.IMAPPort, &sec.SMTPHost, &sec.SMTPPort, &sec.Username, &sec.Password, &useTLS, &created,
	); err != nil {
		return EmailAccountSecret{}, err
	}
	sec.UseTLS = useTLS != 0
	sec.HasPassword = sec.Password != ""
	sec.CreatedAt = parseTime(created)
	return sec, nil
}
