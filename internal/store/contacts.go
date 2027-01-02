package store

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

type ContactRequestView struct {
	ID             string     `json:"id"`
	Direction      string     `json:"direction"` // "incoming" | "outgoing"
	Status         string     `json:"status"`    // "pending" | "accepted" | "ignored"
	UserID         string     `json:"userId"`
	Handle         string     `json:"handle"`
	Nickname       string     `json:"nickname"`
	Bio            string     `json:"bio,omitempty"`
	HasPhoto       bool       `json:"hasPhoto"`
	PhotoUpdatedAt *time.Time `json:"photoUpdatedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
}

// KeyFingerprint computes a deterministic 16-hex-char (64-bit) SHA-256 fingerprint of a user's
// ECDH P-256 public key JWK so in-person QR scans cryptographically bind identity + E2EE key.
func KeyFingerprint(publicKeyJWK string) string {
	raw := strings.TrimSpace(publicKeyJWK)
	if raw == "" {
		return ""
	}
	var obj struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		X   string `json:"x"`
		Y   string `json:"y"`
	}
	canonical := raw
	if err := json.Unmarshal([]byte(raw), &obj); err == nil && obj.X != "" && obj.Y != "" {
		canonical = obj.Kty + "|" + obj.Crv + "|" + obj.X + "|" + obj.Y
	}
	sum := sha256.Sum256([]byte(canonical))
	return strings.ToUpper(hex.EncodeToString(sum[:8]))
}

// BuildQRPayload constructs the scannable OnlyUs QR code URI for a user.
func BuildQRPayload(u User) string {
	q := url.Values{}
	q.Set("u", u.ID)
	q.Set("h", u.Handle)
	if fp := KeyFingerprint(u.PublicKeyJWK); fp != "" {
		q.Set("fp", fp)
	}
	return "onlyus://contact?" + q.Encode()
}

// ParseQRPayload extracts target userID (or handle) and optional key fingerprint from a scanned OnlyUs QR string.
func ParseQRPayload(raw string) (userID, handle, fp string, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", "", fmt.Errorf("empty QR payload")
	}
	if strings.HasPrefix(strings.ToLower(s), "onlyus://") || strings.Contains(s, "://") {
		parsed, perr := url.Parse(s)
		if perr != nil {
			return "", "", "", fmt.Errorf("invalid QR code format")
		}
		q := parsed.Query()
		userID = strings.TrimSpace(q.Get("u"))
		handle = normalizeHandle(q.Get("h"))
		fp = strings.ToUpper(strings.TrimSpace(q.Get("fp")))
		if userID == "" && handle == "" {
			return "", "", "", fmt.Errorf("QR code is missing contact information")
		}
		return userID, handle, fp, nil
	}
	// Fallback: accept compact "userId:FINGERPRINT" or raw userId
	if parts := strings.SplitN(s, ":", 2); len(parts) == 2 && len(parts[0]) >= 16 {
		return strings.TrimSpace(parts[0]), "", strings.ToUpper(strings.TrimSpace(parts[1])), nil
	}
	return "", "", "", fmt.Errorf("unrecognized OnlyUs QR code")
}

// --- Email Verification ---

func (s *Store) CreateEmailVerificationToken(userID string) (string, error) {
	tok := newToken()
	exp := now().Add(24 * time.Hour)
	res, err := s.db.Exec(
		`UPDATE users SET email_verified=0, email_verify_token=?, email_verify_expires=? WHERE id=? AND is_demo=0`,
		tok, fmtTime(exp), userID,
	)
	if err != nil {
		return "", err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return "", ErrNotFound
	}
	return tok, nil
}

func (s *Store) VerifyEmailByToken(token string) (User, error) {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return User{}, ErrNotFound
	}
	var userID, exp string
	err := s.db.QueryRow(
		`SELECT id, email_verify_expires FROM users WHERE email_verify_token=? AND email_verify_token != ''`,
		tok,
	).Scan(&userID, &exp)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	if err != nil {
		return User{}, err
	}
	if t := parseTime(exp); !t.IsZero() && t.Before(now()) {
		return User{}, fmt.Errorf("verification link has expired; please request a new one")
	}
	_, err = s.db.Exec(
		`UPDATE users SET email_verified=1, email_verify_token='', email_verify_expires='' WHERE id=?`,
		userID,
	)
	if err != nil {
		return User{}, err
	}
	return s.UserByID(userID)
}

func (s *Store) SetUserEmailVerified(userID string, verified bool) (User, error) {
	v := 0
	if verified {
		v = 1
	}
	res, err := s.db.Exec(
		`UPDATE users SET email_verified=?, email_verify_token='', email_verify_expires='' WHERE id=?`,
		v, userID,
	)
	if err != nil {
		return User{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return User{}, ErrNotFound
	}
	return s.UserByID(userID)
}

// --- Contact Relations & Verification ---

func (s *Store) VerifiedUserIDSet(verifierID string) map[string]bool {
	out := map[string]bool{}
	if verifierID == "" {
		return out
	}
	rows, err := s.db.Query(`SELECT target_id FROM user_verifications WHERE verifier_id=?`, verifierID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var tid string
		if rows.Scan(&tid) == nil && tid != "" {
			out[tid] = true
		}
	}
	return out
}

func (s *Store) AreContactsOrShared(userA, userB string) bool {
	if userA == "" || userB == "" || userA == userB {
		return false
	}
	var cnt int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM user_contacts WHERE user_id=? AND contact_id=?`, userA, userB).Scan(&cnt)
	if cnt > 0 {
		return true
	}
	// Also allow if they already share any conversation (e.g. from before switching to public endpoint or via group)
	_ = s.db.QueryRow(`
SELECT COUNT(1)
FROM conversation_members m1
JOIN conversation_members m2 ON m1.conversation_id = m2.conversation_id
WHERE m1.user_id=? AND m2.user_id=?`, userA, userB).Scan(&cnt)
	return cnt > 0
}

func (s *Store) EnsureMutualContacts(userA, userB, via string) error {
	if userA == "" || userB == "" || userA == userB {
		return fmt.Errorf("invalid contact users")
	}
	if via == "" {
		via = "email"
	}
	ts := fmtTime(now())
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, pair := range [][2]string{{userA, userB}, {userB, userA}} {
		if _, err := tx.Exec(`
INSERT INTO user_contacts(user_id, contact_id, via, created_at)
VALUES(?,?,?,?)
ON CONFLICT(user_id, contact_id) DO NOTHING`, pair[0], pair[1], via, ts); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// RequestContactByEmail creates a pending contact request from fromUserID to the user registered with targetEmail.
// If the target already has a pending request toward fromUserID, both are mutually accepted right away.
func (s *Store) RequestContactByEmail(fromUserID, targetEmail string) (req ContactRequestView, targetUserID string, autoAccepted bool, err error) {
	email := normalizeEmail(targetEmail)
	if email == "" || !strings.Contains(email, "@") {
		return ContactRequestView{}, "", false, fmt.Errorf("valid email address is required")
	}
	target, err := s.UserByEmail(email)
	if err != nil {
		return ContactRequestView{}, "", false, fmt.Errorf("no verified user found with that email address")
	}
	if target.IsDemo || !target.EmailVerified {
		return ContactRequestView{}, "", false, fmt.Errorf("no verified user found with that email address")
	}
	if target.ID == fromUserID {
		return ContactRequestView{}, "", false, fmt.Errorf("you cannot add yourself as a contact")
	}
	if s.AreContactsOrShared(fromUserID, target.ID) {
		return ContactRequestView{}, target.ID, false, fmt.Errorf("%w: you are already connected with this user", ErrConflict)
	}

	// Check if target already sent a pending request to fromUserID -> auto-accept!
	var revID string
	if err := s.db.QueryRow(
		`SELECT id FROM contact_requests WHERE from_user_id=? AND to_user_id=? AND status='pending'`,
		target.ID, fromUserID,
	).Scan(&revID); err == nil && revID != "" {
		ts := fmtTime(now())
		_, _ = s.db.Exec(`UPDATE contact_requests SET status='accepted', updated_at=? WHERE id=?`, ts, revID)
		if err := s.EnsureMutualContacts(fromUserID, target.ID, "email"); err != nil {
			return ContactRequestView{}, "", false, err
		}
		return ContactRequestView{
			ID:             revID,
			Direction:      "outgoing",
			Status:         "accepted",
			UserID:         target.ID,
			Handle:         target.Handle,
			Nickname:       target.Nickname,
			Bio:            target.Bio,
			HasPhoto:       target.HasPhoto,
			PhotoUpdatedAt: target.PhotoUpdatedAt,
			CreatedAt:      now(),
		}, target.ID, true, nil
	}

	// Check if we already have an outgoing pending request
	var existingID, existingStatus string
	err = s.db.QueryRow(
		`SELECT id, status FROM contact_requests WHERE from_user_id=? AND to_user_id=?`,
		fromUserID, target.ID,
	).Scan(&existingID, &existingStatus)
	ts := now()
	tsStr := fmtTime(ts)
	if err == nil && existingID != "" {
		if existingStatus == "pending" {
			return ContactRequestView{}, target.ID, false, fmt.Errorf("%w: contact request already pending", ErrConflict)
		}
		// Re-open previously ignored request cleanly
		if _, err := s.db.Exec(
			`UPDATE contact_requests SET status='pending', updated_at=? WHERE id=?`,
			tsStr, existingID,
		); err != nil {
			return ContactRequestView{}, "", false, err
		}
		return ContactRequestView{
			ID:             existingID,
			Direction:      "outgoing",
			Status:         "pending",
			UserID:         target.ID,
			Handle:         target.Handle,
			Nickname:       target.Nickname,
			Bio:            target.Bio,
			HasPhoto:       target.HasPhoto,
			PhotoUpdatedAt: target.PhotoUpdatedAt,
			CreatedAt:      ts,
		}, target.ID, false, nil
	}

	id := newID()
	if _, err := s.db.Exec(`
INSERT INTO contact_requests(id, from_user_id, to_user_id, status, created_at, updated_at)
VALUES(?, ?, ?, 'pending', ?, ?)`, id, fromUserID, target.ID, tsStr, tsStr); err != nil {
		return ContactRequestView{}, "", false, err
	}
	return ContactRequestView{
		ID:             id,
		Direction:      "outgoing",
		Status:         "pending",
		UserID:         target.ID,
		Handle:         target.Handle,
		Nickname:       target.Nickname,
		Bio:            target.Bio,
		HasPhoto:       target.HasPhoto,
		PhotoUpdatedAt: target.PhotoUpdatedAt,
		CreatedAt:      ts,
	}, target.ID, false, nil
}

func (s *Store) ListContactRequests(userID string) (incoming []ContactRequestView, outgoing []ContactRequestView, err error) {
	incoming = []ContactRequestView{}
	outgoing = []ContactRequestView{}

	// Incoming pending requests
	rows, err := s.db.Query(`
SELECT r.id, r.status, r.created_at, u.id, u.handle, u.nickname, u.bio, p.updated_at
FROM contact_requests r
JOIN users u ON u.id = r.from_user_id
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE r.to_user_id=? AND r.status='pending'
ORDER BY r.updated_at DESC`, userID)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var v ContactRequestView
		var created string
		var photoAt sql.NullString
		if err := rows.Scan(&v.ID, &v.Status, &created, &v.UserID, &v.Handle, &v.Nickname, &v.Bio, &photoAt); err != nil {
			rows.Close()
			return nil, nil, err
		}
		v.Direction = "incoming"
		v.CreatedAt = parseTime(created)
		if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
			if t := parseTime(photoAt.String); !t.IsZero() {
				v.HasPhoto = true
				v.PhotoUpdatedAt = &t
			}
		}
		incoming = append(incoming, v)
	}
	rows.Close()

	// Outgoing pending requests
	rows2, err := s.db.Query(`
SELECT r.id, r.status, r.created_at, u.id, u.handle, u.nickname, u.bio, p.updated_at
FROM contact_requests r
JOIN users u ON u.id = r.to_user_id
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE r.from_user_id=? AND r.status='pending'
ORDER BY r.updated_at DESC`, userID)
	if err != nil {
		return nil, nil, err
	}
	defer rows2.Close()
	for rows2.Next() {
		var v ContactRequestView
		var created string
		var photoAt sql.NullString
		if err := rows2.Scan(&v.ID, &v.Status, &created, &v.UserID, &v.Handle, &v.Nickname, &v.Bio, &photoAt); err != nil {
			return nil, nil, err
		}
		v.Direction = "outgoing"
		v.CreatedAt = parseTime(created)
		if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
			if t := parseTime(photoAt.String); !t.IsZero() {
				v.HasPhoto = true
				v.PhotoUpdatedAt = &t
			}
		}
		outgoing = append(outgoing, v)
	}
	return incoming, outgoing, rows2.Err()
}

func (s *Store) RespondContactRequest(requestID, responderID string, accept bool) (fromUserID string, err error) {
	var toUserID, status string
	err = s.db.QueryRow(
		`SELECT from_user_id, to_user_id, status FROM contact_requests WHERE id=?`,
		requestID,
	).Scan(&fromUserID, &toUserID, &status)
	if err == sql.ErrNoRows {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if toUserID != responderID {
		return "", ErrForbidden
	}
	tsStr := fmtTime(now())
	if accept {
		if _, err := s.db.Exec(`UPDATE contact_requests SET status='accepted', updated_at=? WHERE id=?`, tsStr, requestID); err != nil {
			return "", err
		}
		if err := s.EnsureMutualContacts(fromUserID, responderID, "email"); err != nil {
			return "", err
		}
		return fromUserID, nil
	}
	if _, err := s.db.Exec(`UPDATE contact_requests SET status='ignored', updated_at=? WHERE id=?`, tsStr, requestID); err != nil {
		return "", err
	}
	return fromUserID, nil
}

// AddAndVerifyContactByQR adds a mutual contact (bypassing email request since scanned in person)
// AND records an in-person verification shield for scannerID -> target.
// Also works when both users already chatted earlier (to add the verification shield).
func (s *Store) AddAndVerifyContactByQR(scannerID, targetUserID, targetHandle, scannedFP string) (User, error) {
	var target User
	var err error
	if strings.TrimSpace(targetUserID) != "" {
		target, err = s.UserByID(strings.TrimSpace(targetUserID))
	} else if strings.TrimSpace(targetHandle) != "" {
		var uid string
		if qerr := s.db.QueryRow(`SELECT id FROM users WHERE handle=?`, normalizeHandle(targetHandle)).Scan(&uid); qerr == nil {
			target, err = s.UserByID(uid)
		} else {
			err = ErrNotFound
		}
	} else {
		return User{}, fmt.Errorf("QR code missing user identifier")
	}
	if err != nil {
		return User{}, fmt.Errorf("scanned user was not found on this server")
	}
	if target.ID == scannerID {
		return User{}, fmt.Errorf("you scanned your own QR code")
	}
	if target.IsDemo {
		return User{}, fmt.Errorf("cannot verify demo account via QR")
	}
	if s.Settings().PublicEndpoint && !target.EmailVerified {
		return User{}, fmt.Errorf("this user has not verified their email address yet")
	}

	// Verify cryptographic key fingerprint if both sides have one
	actualFP := KeyFingerprint(target.PublicKeyJWK)
	cleanScannedFP := strings.ToUpper(strings.TrimSpace(scannedFP))
	if cleanScannedFP != "" && actualFP != "" && cleanScannedFP != actualFP {
		return User{}, fmt.Errorf("security key fingerprint mismatch — please ask %s to refresh their QR code", target.Nickname)
	}
	if cleanScannedFP == "" {
		cleanScannedFP = actualFP
	}

	// Mutually connect both users & accept any pending contact request between them
	if err := s.EnsureMutualContacts(scannerID, target.ID, "qr"); err != nil {
		return User{}, err
	}
	tsStr := fmtTime(now())
	_, _ = s.db.Exec(
		`UPDATE contact_requests SET status='accepted', updated_at=? WHERE status='pending' AND ((from_user_id=? AND to_user_id=?) OR (from_user_id=? AND to_user_id=?))`,
		tsStr, scannerID, target.ID, target.ID, scannerID,
	)

	// Record in-person verification shield for the scanner -> target
	_, err = s.db.Exec(`
INSERT INTO user_verifications(verifier_id, target_id, fingerprint, verified_at)
VALUES(?,?,?,?)
ON CONFLICT(verifier_id, target_id) DO UPDATE SET
  fingerprint=excluded.fingerprint,
  verified_at=excluded.verified_at`,
		scannerID, target.ID, cleanScannedFP, tsStr,
	)
	if err != nil {
		return User{}, err
	}
	return target, nil
}
