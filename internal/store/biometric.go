package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

type WebAuthnCredential struct {
	ID         string     `json:"id"`
	UserID     string     `json:"userId"`
	Label      string     `json:"label"`
	Alg        int        `json:"alg"`
	SignCount  uint32     `json:"signCount"`
	CreatedAt  time.Time  `json:"createdAt"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
}

type WebAuthnCredentialSecret struct {
	WebAuthnCredential
	SPKIDer string
}

func (s *Store) VerifyUserPassword(userID, password string) error {
	var hash string
	err := s.db.QueryRow(`SELECT password_hash FROM users WHERE id = ?`, userID).Scan(&hash)
	if err == sql.ErrNoRows {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if err := bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)); err != nil {
		return ErrUnauthorized
	}
	return nil
}

func (s *Store) CreateWebAuthnCredential(userID, credID, label, spkiDer string, alg int) (WebAuthnCredential, error) {
	credID = strings.TrimSpace(credID)
	label = strings.TrimSpace(label)
	spkiDer = strings.TrimSpace(spkiDer)
	if credID == "" || spkiDer == "" {
		return WebAuthnCredential{}, fmt.Errorf("credential id and public key are required")
	}
	if label == "" {
		label = "Biometric Device"
	}
	if len(label) > 80 {
		label = label[:80]
	}
	if alg == 0 {
		alg = -7
	}
	now := time.Now().UTC()
	_, err := s.db.Exec(
		`INSERT OR REPLACE INTO webauthn_credentials (id, user_id, label, spki_der, alg, sign_count, created_at, last_used_at)
		 VALUES (?, ?, ?, ?, ?, 0, ?, '')`,
		credID, userID, label, spkiDer, alg, now.Format(time.RFC3339Nano),
	)
	if err != nil {
		return WebAuthnCredential{}, err
	}
	return WebAuthnCredential{
		ID:        credID,
		UserID:    userID,
		Label:     label,
		Alg:       alg,
		SignCount: 0,
		CreatedAt: now,
	}, nil
}

func (s *Store) ListWebAuthnCredentials(userID string) ([]WebAuthnCredential, error) {
	rows, err := s.db.Query(
		`SELECT id, user_id, label, alg, sign_count, created_at, last_used_at
		 FROM webauthn_credentials
		 WHERE user_id = ?
		 ORDER BY created_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]WebAuthnCredential, 0)
	for rows.Next() {
		var c WebAuthnCredential
		var createdStr, usedStr string
		if err := rows.Scan(&c.ID, &c.UserID, &c.Label, &c.Alg, &c.SignCount, &createdStr, &usedStr); err != nil {
			return nil, err
		}
		c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
		if usedStr != "" {
			if t, err := time.Parse(time.RFC3339Nano, usedStr); err == nil {
				c.LastUsedAt = &t
			}
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) GetWebAuthnCredential(credID, userID string) (WebAuthnCredentialSecret, error) {
	var c WebAuthnCredentialSecret
	var createdStr, usedStr string
	err := s.db.QueryRow(
		`SELECT id, user_id, label, spki_der, alg, sign_count, created_at, last_used_at
		 FROM webauthn_credentials
		 WHERE id = ? AND user_id = ?`,
		credID, userID,
	).Scan(&c.ID, &c.UserID, &c.Label, &c.SPKIDer, &c.Alg, &c.SignCount, &createdStr, &usedStr)
	if err == sql.ErrNoRows {
		return WebAuthnCredentialSecret{}, ErrNotFound
	}
	if err != nil {
		return WebAuthnCredentialSecret{}, err
	}
	c.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdStr)
	if usedStr != "" {
		if t, err := time.Parse(time.RFC3339Nano, usedStr); err == nil {
			c.LastUsedAt = &t
		}
	}
	return c, nil
}

func (s *Store) TouchWebAuthnCredential(credID, userID string, signCount uint32) error {
	_, err := s.db.Exec(
		`UPDATE webauthn_credentials SET sign_count = ?, last_used_at = ? WHERE id = ? AND user_id = ?`,
		signCount, time.Now().UTC().Format(time.RFC3339Nano), credID, userID,
	)
	return err
}

func (s *Store) DeleteWebAuthnCredential(credID, userID string) error {
	res, err := s.db.Exec(`DELETE FROM webauthn_credentials WHERE id = ? AND user_id = ?`, credID, userID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}
