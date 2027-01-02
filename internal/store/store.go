package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

var (
	ErrNotFound     = errors.New("not found")
	ErrUnauthorized = errors.New("unauthorized")
	ErrConflict     = errors.New("conflict")
	ErrForbidden    = errors.New("forbidden")
)

var handleRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,29}$`)

type Store struct {
	db       *sql.DB
	dataDir  string
	mediaDir string
}

type User struct {
	ID                 string     `json:"id"`
	Handle             string     `json:"handle"`
	Nickname           string     `json:"nickname"`
	Email              string     `json:"email"`
	Bio                string     `json:"bio"`
	IsDemo             bool       `json:"isDemo,omitempty"`
	EmailVerified      bool       `json:"emailVerified"`
	HasPhoto           bool       `json:"hasPhoto"`
	PhotoUpdatedAt     *time.Time `json:"photoUpdatedAt,omitempty"`
	PublicKeyJWK       string     `json:"publicKeyJwk,omitempty"`
	KeyBackup          string     `json:"keyBackup,omitempty"`
	MustChangePassword bool       `json:"mustChangePassword,omitempty"`
	CreatedAt          time.Time  `json:"createdAt"`
	LastSeenAt         *time.Time `json:"lastSeenAt,omitempty"`
}

type Contact struct {
	ID             string     `json:"id"`
	Handle         string     `json:"handle"`
	Nickname       string     `json:"nickname"`
	Bio            string     `json:"bio"`
	IsDemo         bool       `json:"isDemo,omitempty"`
	Verified       bool       `json:"verified,omitempty"`
	HasPhoto       bool       `json:"hasPhoto"`
	PhotoUpdatedAt *time.Time `json:"photoUpdatedAt,omitempty"`
	PublicKeyJWK   string     `json:"publicKeyJwk,omitempty"`
	Online         bool       `json:"online"`
	LastSeenAt     *time.Time `json:"lastSeenAt,omitempty"`
}

type Settings struct {
	AllowRegistration bool   `json:"allowRegistration"`
	PublicEndpoint    bool   `json:"publicEndpoint"`
	PublicBaseURL     string `json:"publicBaseUrl"`
	SMTPHost          string `json:"smtpHost"`
	SMTPPort          int    `json:"smtpPort"`
	SMTPUser          string `json:"smtpUser"`
	SMTPPass          string `json:"smtpPass,omitempty"`
	SMTPFrom          string `json:"smtpFrom"`
	SMTPTLS           bool   `json:"smtpTls"`
	SMTPConfigured    bool   `json:"smtpConfigured"`
	DemoEnabled       bool   `json:"demoEnabled"`
	DemoName          string `json:"demoName"`
	DemoBio           string `json:"demoBio"`
	AIEnabled         bool   `json:"aiEnabled"`
	AIBaseURL         string `json:"aiBaseUrl"`
	AIModel           string `json:"aiModel"`
	AIAPIKey          string `json:"aiApiKey,omitempty"`
}

type rowScanner interface {
	Scan(dest ...any) error
}

func Open(dbPath string) (*Store, error) {
	dir := filepath.Dir(dbPath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, err
		}
	}
	mediaDir := filepath.Join(dir, "media")
	if err := os.MkdirAll(mediaDir, 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, dataDir: dir, mediaDir: mediaDir}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *Store) DataDir() string {
	if s == nil {
		return ""
	}
	return s.dataDir
}

func (s *Store) migrate() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			handle TEXT NOT NULL UNIQUE,
			nickname TEXT NOT NULL,
			email TEXT NOT NULL UNIQUE,
			bio TEXT NOT NULL DEFAULT '',
			password_hash TEXT NOT NULL,
			must_change_password INTEGER NOT NULL DEFAULT 0,
			is_demo INTEGER NOT NULL DEFAULT 0,
			public_key_jwk TEXT NOT NULL DEFAULT '',
			key_backup TEXT NOT NULL DEFAULT '',
			key_updated_at TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			token TEXT PRIMARY KEY,
			user_id TEXT NOT NULL DEFAULT '',
			is_controller INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS user_photos (
			user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
			mime TEXT NOT NULL,
			data BLOB NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS settings (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS conversations (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL DEFAULT 'dm',
			title TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS conversation_members (
			conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			joined_at TEXT NOT NULL,
			last_read_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (conversation_id, user_id)
		)`,
		`CREATE TABLE IF NOT EXISTS messages (
			id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
			sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			e2ee INTEGER NOT NULL DEFAULT 1,
			iv TEXT NOT NULL DEFAULT '',
			ciphertext TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL DEFAULT 'text',
			media_id TEXT NOT NULL DEFAULT '',
			media_iv TEXT NOT NULL DEFAULT '',
			media_mime TEXT NOT NULL DEFAULT '',
			media_size INTEGER NOT NULL DEFAULT 0,
			reply_to TEXT NOT NULL DEFAULT '',
			edited_at TEXT NOT NULL DEFAULT '',
			deleted INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS reactions (
			message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			emoji TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (message_id, user_id, emoji)
		)`,
		`CREATE TABLE IF NOT EXISTS message_receipts (
			message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			server_at TEXT NOT NULL DEFAULT '',
			delivered_at TEXT NOT NULL DEFAULT '',
			delivered_via TEXT NOT NULL DEFAULT '',
			seen_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (message_id, user_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_receipts_msg ON message_receipts(message_id)`,
		`CREATE TABLE IF NOT EXISTS statuses (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			kind TEXT NOT NULL,
			text TEXT NOT NULL DEFAULT '',
			bg TEXT NOT NULL DEFAULT '',
			media_file TEXT NOT NULL DEFAULT '',
			media_mime TEXT NOT NULL DEFAULT '',
			media_size INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_statuses_expires ON statuses(expires_at)`,
		`CREATE INDEX IF NOT EXISTS idx_statuses_user_created ON statuses(user_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS status_views (
			status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
			viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			viewed_at TEXT NOT NULL,
			PRIMARY KEY (status_id, viewer_id)
		)`,
		`CREATE TABLE IF NOT EXISTS call_logs (
			id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL DEFAULT '',
			caller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			peer_id TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL DEFAULT 'audio',
			mode TEXT NOT NULL DEFAULT 'p2p',
			status TEXT NOT NULL DEFAULT 'completed',
			duration_sec INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_call_logs_created ON call_logs(created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS streams (
			id TEXT PRIMARY KEY,
			host_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			title TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL DEFAULT 'video',
			status TEXT NOT NULL DEFAULT 'planned',
			scheduled_at TEXT NOT NULL DEFAULT '',
			started_at TEXT NOT NULL DEFAULT '',
			ended_at TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_streams_status_sched ON streams(status, scheduled_at)`,
		`CREATE TABLE IF NOT EXISTS email_accounts (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			provider TEXT NOT NULL,
			email_address TEXT NOT NULL DEFAULT '',
			oauth_client_id TEXT NOT NULL DEFAULT '',
			imap_host TEXT NOT NULL DEFAULT '',
			imap_port INTEGER NOT NULL DEFAULT 993,
			smtp_host TEXT NOT NULL DEFAULT '',
			smtp_port INTEGER NOT NULL DEFAULT 587,
			username TEXT NOT NULL DEFAULT '',
			password TEXT NOT NULL DEFAULT '',
			use_tls INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_email_accounts_user ON email_accounts(user_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS social_pages (
			id TEXT PRIMARY KEY,
			owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			kind TEXT NOT NULL DEFAULT 'personal',
			name TEXT NOT NULL,
			handle TEXT NOT NULL DEFAULT '',
			bio TEXT NOT NULL DEFAULT '',
			cover_bg TEXT NOT NULL DEFAULT 'ocean',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_social_pages_owner ON social_pages(owner_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS social_posts (
			id TEXT PRIMARY KEY,
			page_id TEXT NOT NULL REFERENCES social_pages(id) ON DELETE CASCADE,
			author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			kind TEXT NOT NULL DEFAULT 'article',
			title TEXT NOT NULL DEFAULT '',
			body TEXT NOT NULL DEFAULT '',
			media_file TEXT NOT NULL DEFAULT '',
			media_mime TEXT NOT NULL DEFAULT '',
			media_size INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_social_posts_page_created ON social_posts(page_id, created_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_social_posts_created ON social_posts(created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS social_reactions (
			post_id TEXT NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			emoji TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (post_id, user_id, emoji)
		)`,
		`CREATE TABLE IF NOT EXISTS social_comments (
			id TEXT PRIMARY KEY,
			post_id TEXT NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
			author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			body TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_social_comments_post ON social_comments(post_id, created_at ASC)`,
		`CREATE TABLE IF NOT EXISTS calendar_subscriptions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			url TEXT NOT NULL DEFAULT '',
			ics_data TEXT NOT NULL DEFAULT '',
			color TEXT NOT NULL DEFAULT '#10b981',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_calendars_user ON calendar_subscriptions(user_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS webauthn_credentials (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			label TEXT NOT NULL,
			spki_der TEXT NOT NULL,
			alg INTEGER NOT NULL DEFAULT -7,
			sign_count INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			last_used_at TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_webauthn_user ON webauthn_credentials(user_id, created_at)`,
		`CREATE TABLE IF NOT EXISTS chat_backups (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			label TEXT NOT NULL DEFAULT '',
			file_name TEXT NOT NULL,
			size_bytes INTEGER NOT NULL DEFAULT 0,
			conv_count INTEGER NOT NULL DEFAULT 0,
			msg_count INTEGER NOT NULL DEFAULT 0,
			biometric_signed INTEGER NOT NULL DEFAULT 0,
			biometric_device TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_backups_user ON chat_backups(user_id, created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS user_locations (
			user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
			share_mode TEXT NOT NULL DEFAULT 'off',
			lat REAL NOT NULL DEFAULT 0,
			lng REAL NOT NULL DEFAULT 0,
			accuracy REAL NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT '',
			has_fix INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE TABLE IF NOT EXISTS poll_votes (
			message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			option_idx INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY(message_id, user_id, option_idx)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_poll_votes_msg ON poll_votes(message_id)`,
		`CREATE TABLE IF NOT EXISTS poll_closures (
			message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
			closed_by TEXT NOT NULL,
			closed_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS contact_requests (
			id TEXT PRIMARY KEY,
			from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(from_user_id, to_user_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_contact_req_to ON contact_requests(to_user_id, status)`,
		`CREATE TABLE IF NOT EXISTS user_contacts (
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			contact_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			via TEXT NOT NULL DEFAULT 'email',
			created_at TEXT NOT NULL,
			PRIMARY KEY(user_id, contact_id)
		)`,
		`CREATE TABLE IF NOT EXISTS user_verifications (
			verifier_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			target_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			fingerprint TEXT NOT NULL DEFAULT '',
			verified_at TEXT NOT NULL,
			PRIMARY KEY(verifier_id, target_id)
		)`,
	}
	for _, q := range stmts {
		if _, err := s.db.Exec(q); err != nil {
			return fmt.Errorf("migrate: %w", err)
		}
	}
	// Idempotent column migrations for E2EE group keys, P2P-only mode, ephemeral attachments, & public email verification.
	for _, alter := range []string{
		`ALTER TABLE conversations ADD COLUMN p2p_only INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE conversation_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'`,
		`ALTER TABLE conversation_members ADD COLUMN encrypted_group_key TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE conversation_members ADD COLUMN group_key_iv TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE conversation_members ADD COLUMN group_key_sender TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE messages ADD COLUMN media_max_views INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE messages ADD COLUMN media_views_used INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE messages ADD COLUMN media_ttl TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE messages ADD COLUMN media_expires_at TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE messages ADD COLUMN media_gone INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1`,
		`ALTER TABLE users ADD COLUMN email_verify_token TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE users ADD COLUMN email_verify_expires TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE poll_closures ADD COLUMN final_options_json TEXT NOT NULL DEFAULT '[]'`,
		`ALTER TABLE poll_closures ADD COLUMN close_comment TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE poll_closures ADD COLUMN close_comment_ct TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE poll_closures ADD COLUMN close_comment_iv TEXT NOT NULL DEFAULT ''`,
	} {
		_, _ = s.db.Exec(alter)
	}
	return nil
}

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func newToken() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func now() time.Time {
	return time.Now().UTC()
}

func fmtTime(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

func parseTime(s string) time.Time {
	if s == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC()
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC()
	}
	return time.Time{}
}

func normalizeEmail(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func normalizeHandle(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.TrimPrefix(s, "@")
	return s
}

func slugHandle(nickname, email string) string {
	base := strings.ToLower(strings.TrimSpace(nickname))
	if base == "" {
		base, _, _ = strings.Cut(normalizeEmail(email), "@")
	}
	var b strings.Builder
	for _, r := range base {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '.' || r == '_' || r == '-' || r == ' ':
			if b.Len() > 0 {
				b.WriteByte('_')
			}
		}
	}
	out := strings.Trim(b.String(), "._-")
	if len(out) < 2 {
		out = "user_" + newID()[:6]
	}
	if len(out) > 24 {
		out = out[:24]
	}
	return out
}

func (s *Store) GetSetting(key, def string) string {
	var val string
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key=?`, key).Scan(&val); err != nil {
		return def
	}
	return val
}

func (s *Store) SetSetting(key, value string) error {
	_, err := s.db.Exec(`
INSERT INTO settings(key, value) VALUES(?, ?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value)
	return err
}

func (s *Store) Settings() Settings {
	smtpPort := 587
	if rawPort := strings.TrimSpace(s.GetSetting("smtp_port", "587")); rawPort != "" {
		if p, err := fmt.Sscanf(rawPort, "%d", &smtpPort); p != 1 || err != nil || smtpPort <= 0 || smtpPort > 65535 {
			smtpPort = 587
		}
	}
	smtpHost := strings.TrimSpace(s.GetSetting("smtp_host", ""))
	smtpFrom := strings.TrimSpace(s.GetSetting("smtp_from", ""))
	return Settings{
		AllowRegistration: s.GetSetting("allow_registration", "true") != "false",
		PublicEndpoint:    s.GetSetting("public_endpoint", "false") == "true",
		PublicBaseURL:     strings.TrimSpace(s.GetSetting("public_base_url", "")),
		SMTPHost:          smtpHost,
		SMTPPort:          smtpPort,
		SMTPUser:          strings.TrimSpace(s.GetSetting("smtp_user", "")),
		SMTPPass:          s.GetSetting("smtp_pass", ""),
		SMTPFrom:          smtpFrom,
		SMTPTLS:           s.GetSetting("smtp_tls", "false") == "true",
		SMTPConfigured:    smtpHost != "" && smtpFrom != "",
		DemoEnabled:       s.GetSetting("demo_enabled", "true") != "false",
		DemoName:          s.GetSetting("demo_name", "Nova · Demo"),
		DemoBio:           s.GetSetting("demo_bio", "Automated Go controller companion · E2EE active"),
		AIEnabled:         s.GetSetting("ai_enabled", "false") == "true",
		AIBaseURL:         s.GetSetting("ai_base_url", "http://127.0.0.1:8080/v1"),
		AIModel:           s.GetSetting("ai_model", "Ministral-3-3B-Instruct-2512"),
		AIAPIKey:          s.GetSetting("ai_api_key", ""),
	}
}

func (s *Store) UpdateSettings(in Settings) (Settings, error) {
	allow := "false"
	if in.AllowRegistration {
		allow = "true"
	}
	pubEP := "false"
	if in.PublicEndpoint {
		pubEP = "true"
	}
	smtpTLS := "false"
	if in.SMTPTLS {
		smtpTLS = "true"
	}
	smtpPort := in.SMTPPort
	if smtpPort <= 0 || smtpPort > 65535 {
		smtpPort = 587
	}
	demoOn := "false"
	if in.DemoEnabled {
		demoOn = "true"
	}
	aiOn := "false"
	if in.AIEnabled {
		aiOn = "true"
	}
	name := strings.TrimSpace(in.DemoName)
	if name == "" {
		name = "Nova · Demo"
	}
	bio := strings.TrimSpace(in.DemoBio)
	if bio == "" {
		bio = "Automated Go controller companion · E2EE active"
	}
	aiURL := strings.TrimSpace(in.AIBaseURL)
	if aiURL == "" {
		aiURL = "http://127.0.0.1:8080/v1"
	}
	aiModel := strings.TrimSpace(in.AIModel)
	if aiModel == "" {
		aiModel = "Ministral-3-3B-Instruct-2512"
	}
	for k, v := range map[string]string{
		"allow_registration": allow,
		"public_endpoint":    pubEP,
		"public_base_url":    strings.TrimRight(strings.TrimSpace(in.PublicBaseURL), "/"),
		"smtp_host":          strings.TrimSpace(in.SMTPHost),
		"smtp_port":          fmt.Sprintf("%d", smtpPort),
		"smtp_user":          strings.TrimSpace(in.SMTPUser),
		"smtp_from":          strings.TrimSpace(in.SMTPFrom),
		"smtp_tls":           smtpTLS,
		"demo_enabled":       demoOn,
		"demo_name":          name,
		"demo_bio":           bio,
		"ai_enabled":         aiOn,
		"ai_base_url":        aiURL,
		"ai_model":           aiModel,
	} {
		if err := s.SetSetting(k, v); err != nil {
			return Settings{}, err
		}
	}
	if in.SMTPPass == "__CLEAR__" {
		if err := s.SetSetting("smtp_pass", ""); err != nil {
			return Settings{}, err
		}
	} else if strings.TrimSpace(in.SMTPPass) != "" {
		if err := s.SetSetting("smtp_pass", strings.TrimSpace(in.SMTPPass)); err != nil {
			return Settings{}, err
		}
	}
	// Preserve existing key if caller passes special sentinel or empty? Let explicit string update when provided; clear only when explicitly "__CLEAR__".
	if in.AIAPIKey == "__CLEAR__" {
		if err := s.SetSetting("ai_api_key", ""); err != nil {
			return Settings{}, err
		}
	} else if strings.TrimSpace(in.AIAPIKey) != "" {
		if err := s.SetSetting("ai_api_key", strings.TrimSpace(in.AIAPIKey)); err != nil {
			return Settings{}, err
		}
	}
	// Keep demo user profile synced with settings.
	_, _ = s.db.Exec(`UPDATE users SET nickname=?, bio=? WHERE is_demo=1`, name, bio)
	return s.Settings(), nil
}

type CreateUserInput struct {
	Handle             string
	Nickname           string
	Email              string
	Bio                string
	Password           string
	MustChangePassword bool
	IsDemo             bool
	EmailUnverified    bool
	PublicKeyJWK       string
	KeyBackup          string
}

func (s *Store) CreateUser(in CreateUserInput) (User, error) {
	nickname := strings.TrimSpace(in.Nickname)
	email := normalizeEmail(in.Email)
	if nickname == "" {
		return User{}, fmt.Errorf("nickname is required")
	}
	if email == "" || !strings.Contains(email, "@") {
		return User{}, fmt.Errorf("valid email is required")
	}
	if !in.IsDemo && len(in.Password) < 6 {
		return User{}, fmt.Errorf("password must be at least 6 characters")
	}
	handle := normalizeHandle(in.Handle)
	if handle == "" {
		handle = slugHandle(nickname, email)
		for i := 0; i < 10; i++ {
			var cnt int
			_ = s.db.QueryRow(`SELECT COUNT(1) FROM users WHERE handle=?`, handle).Scan(&cnt)
			if cnt == 0 {
				break
			}
			handle = fmt.Sprintf("%s_%s", slugHandle(nickname, email), newID()[:4])
		}
	}
	if !handleRe.MatchString(handle) {
		return User{}, fmt.Errorf("handle must be 2–30 chars (a-z, 0-9, ., _, -)")
	}
	pw := in.Password
	if pw == "" {
		pw = newToken()
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.DefaultCost)
	if err != nil {
		return User{}, err
	}
	ts := now()
	id := newID()
	mustChange := 0
	if in.MustChangePassword {
		mustChange = 1
	}
	isDemo := 0
	if in.IsDemo {
		isDemo = 1
	}
	emailVerified := 1
	if in.EmailUnverified && !in.IsDemo {
		emailVerified = 0
	}
	keyUpdated := ""
	if strings.TrimSpace(in.PublicKeyJWK) != "" {
		keyUpdated = fmtTime(ts)
	}
	_, err = s.db.Exec(`
INSERT INTO users(id, handle, nickname, email, bio, password_hash, must_change_password, is_demo, email_verified, public_key_jwk, key_backup, key_updated_at, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, handle, nickname, email, strings.TrimSpace(in.Bio), string(hash), mustChange, isDemo, emailVerified,
		strings.TrimSpace(in.PublicKeyJWK), strings.TrimSpace(in.KeyBackup), keyUpdated, fmtTime(ts),
	)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return User{}, fmt.Errorf("%w: email or handle already exists", ErrConflict)
		}
		return User{}, err
	}
	return s.UserByID(id)
}

func (s *Store) UpdateUserAdmin(id, handle, nickname, email, bio, newPassword string) (User, error) {
	u, err := s.UserByID(id)
	if err != nil {
		return User{}, err
	}
	if handle != "" {
		h := normalizeHandle(handle)
		if !handleRe.MatchString(h) {
			return User{}, fmt.Errorf("invalid handle")
		}
		u.Handle = h
	}
	if strings.TrimSpace(nickname) != "" {
		u.Nickname = strings.TrimSpace(nickname)
	}
	if strings.TrimSpace(email) != "" {
		e := normalizeEmail(email)
		if !strings.Contains(e, "@") {
			return User{}, fmt.Errorf("valid email is required")
		}
		u.Email = e
	}
	u.Bio = strings.TrimSpace(bio)
	if strings.TrimSpace(newPassword) != "" {
		if len(newPassword) < 6 {
			return User{}, fmt.Errorf("password must be at least 6 characters")
		}
		hash, err := bcrypt.GenerateFromPassword([]byte(newPassword), bcrypt.DefaultCost)
		if err != nil {
			return User{}, err
		}
		_, err = s.db.Exec(`UPDATE users SET handle=?, nickname=?, email=?, bio=?, password_hash=?, must_change_password=1 WHERE id=?`,
			u.Handle, u.Nickname, u.Email, u.Bio, string(hash), id)
		if err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "unique") {
				return User{}, fmt.Errorf("%w: email or handle already exists", ErrConflict)
			}
			return User{}, err
		}
	} else {
		_, err = s.db.Exec(`UPDATE users SET handle=?, nickname=?, email=?, bio=? WHERE id=?`,
			u.Handle, u.Nickname, u.Email, u.Bio, id)
		if err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "unique") {
				return User{}, fmt.Errorf("%w: email or handle already exists", ErrConflict)
			}
			return User{}, err
		}
	}
	return s.UserByID(id)
}

func (s *Store) UpdateProfile(userID, nickname, bio string) (User, error) {
	nickname = strings.TrimSpace(nickname)
	if nickname == "" {
		return User{}, fmt.Errorf("nickname is required")
	}
	bio = strings.TrimSpace(bio)
	if len([]rune(bio)) > 200 {
		bio = string([]rune(bio)[:200])
	}
	res, err := s.db.Exec(`UPDATE users SET nickname=?, bio=? WHERE id=?`, nickname, bio, userID)
	if err != nil {
		return User{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return User{}, ErrNotFound
	}
	return s.UserByID(userID)
}

func (s *Store) SetUserKeys(userID, publicKeyJWK, keyBackup string) (User, error) {
	publicKeyJWK = strings.TrimSpace(publicKeyJWK)
	if publicKeyJWK == "" {
		return User{}, fmt.Errorf("public key is required")
	}
	keyBackup = strings.TrimSpace(keyBackup)
	if keyBackup != "" {
		_, err := s.db.Exec(`UPDATE users SET public_key_jwk=?, key_backup=?, key_updated_at=? WHERE id=?`,
			publicKeyJWK, keyBackup, fmtTime(now()), userID)
		if err != nil {
			return User{}, err
		}
	} else {
		_, err := s.db.Exec(`UPDATE users SET public_key_jwk=?, key_updated_at=? WHERE id=?`,
			publicKeyJWK, fmtTime(now()), userID)
		if err != nil {
			return User{}, err
		}
	}
	return s.UserByID(userID)
}

func (s *Store) ChangePassword(userID, newPassword, keyBackup string) (User, error) {
	if len(newPassword) < 6 {
		return User{}, fmt.Errorf("password must be at least 6 characters")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(newPassword), bcrypt.DefaultCost)
	if err != nil {
		return User{}, err
	}
	if strings.TrimSpace(keyBackup) != "" {
		_, err = s.db.Exec(`UPDATE users SET password_hash=?, must_change_password=0, key_backup=? WHERE id=?`,
			string(hash), strings.TrimSpace(keyBackup), userID)
	} else {
		_, err = s.db.Exec(`UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?`,
			string(hash), userID)
	}
	if err != nil {
		return User{}, err
	}
	return s.UserByID(userID)
}

func (s *Store) DeleteUser(id string) error {
	u, err := s.UserByID(id)
	if err != nil {
		return err
	}
	if u.IsDemo {
		return fmt.Errorf("%w: demo user cannot be deleted", ErrForbidden)
	}
	_, _ = s.db.Exec(`DELETE FROM sessions WHERE user_id=?`, id)
	res, err := s.db.Exec(`DELETE FROM users WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) Authenticate(identifier, password string) (User, error) {
	idOrEmail := strings.ToLower(strings.TrimSpace(identifier))
	idOrEmail = strings.TrimPrefix(idOrEmail, "@")
	if idOrEmail == "" || password == "" {
		return User{}, ErrUnauthorized
	}
	var userID, hash string
	var isDemo int
	err := s.db.QueryRow(`SELECT id, password_hash, is_demo FROM users WHERE email=? OR handle=?`, idOrEmail, idOrEmail).
		Scan(&userID, &hash, &isDemo)
	if err == sql.ErrNoRows {
		return User{}, ErrUnauthorized
	}
	if err != nil {
		return User{}, err
	}
	if isDemo == 1 {
		return User{}, ErrUnauthorized
	}
	if err := bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)); err != nil {
		return User{}, ErrUnauthorized
	}
	_ = s.TouchLastSeen(userID)
	return s.UserByID(userID)
}

func (s *Store) TouchLastSeen(userID string) error {
	_, err := s.db.Exec(`UPDATE users SET last_seen_at=? WHERE id=?`, fmtTime(now()), userID)
	return err
}

func (s *Store) UserByID(id string) (User, error) {
	row := s.db.QueryRow(`
SELECT u.id, u.handle, u.nickname, u.email, u.bio, u.must_change_password, u.is_demo, u.email_verified,
       u.public_key_jwk, u.key_backup, u.created_at, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.id=?`, id)
	u, err := scanUser(row)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	return u, err
}

func (s *Store) UserByEmail(email string) (User, error) {
	e := normalizeEmail(email)
	if e == "" {
		return User{}, ErrNotFound
	}
	row := s.db.QueryRow(`
SELECT u.id, u.handle, u.nickname, u.email, u.bio, u.must_change_password, u.is_demo, u.email_verified,
       u.public_key_jwk, u.key_backup, u.created_at, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.email=?`, e)
	u, err := scanUser(row)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	return u, err
}

func (s *Store) DemoUser() (User, error) {
	row := s.db.QueryRow(`
SELECT u.id, u.handle, u.nickname, u.email, u.bio, u.must_change_password, u.is_demo, u.email_verified,
       u.public_key_jwk, u.key_backup, u.created_at, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.is_demo=1 LIMIT 1`)
	u, err := scanUser(row)
	if err == sql.ErrNoRows {
		return User{}, ErrNotFound
	}
	return u, err
}

func (s *Store) ListUsers() ([]User, error) {
	rows, err := s.db.Query(`
SELECT u.id, u.handle, u.nickname, u.email, u.bio, u.must_change_password, u.is_demo, u.email_verified,
       u.public_key_jwk, u.key_backup, u.created_at, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
ORDER BY u.is_demo DESC, u.nickname COLLATE NOCASE ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func scanUser(rs rowScanner) (User, error) {
	var u User
	var mustChange, isDemo, emailVer int
	var created, lastSeen string
	var photoAt sql.NullString
	if err := rs.Scan(
		&u.ID, &u.Handle, &u.Nickname, &u.Email, &u.Bio, &mustChange, &isDemo, &emailVer,
		&u.PublicKeyJWK, &u.KeyBackup, &created, &lastSeen, &photoAt,
	); err != nil {
		return User{}, err
	}
	u.MustChangePassword = mustChange != 0
	u.IsDemo = isDemo != 0
	u.EmailVerified = emailVer != 0
	u.CreatedAt = parseTime(created)
	if lastSeen != "" {
		t := parseTime(lastSeen)
		if !t.IsZero() {
			u.LastSeenAt = &t
		}
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		t := parseTime(photoAt.String)
		if !t.IsZero() {
			u.HasPhoto = true
			u.PhotoUpdatedAt = &t
		}
	}
	return u, nil
}

func (s *Store) CreateSession(userID string, isController bool) (string, error) {
	tok := newToken()
	ts := now()
	exp := ts.Add(30 * 24 * time.Hour)
	ctrl := 0
	if isController {
		ctrl = 1
	}
	_, err := s.db.Exec(
		`INSERT INTO sessions(token, user_id, is_controller, created_at, expires_at) VALUES(?,?,?,?,?)`,
		tok, userID, ctrl, fmtTime(ts), fmtTime(exp),
	)
	if err != nil {
		return "", err
	}
	return tok, nil
}

func (s *Store) UserBySession(token string) (User, error) {
	if token == "" {
		return User{}, ErrUnauthorized
	}
	var userID, exp string
	err := s.db.QueryRow(`SELECT user_id, expires_at FROM sessions WHERE token=? AND is_controller=0`, token).
		Scan(&userID, &exp)
	if err == sql.ErrNoRows {
		return User{}, ErrUnauthorized
	}
	if err != nil {
		return User{}, err
	}
	if parseTime(exp).Before(now()) {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token=?`, token)
		return User{}, ErrUnauthorized
	}
	return s.UserByID(userID)
}

func (s *Store) ValidControllerSession(token string) bool {
	if token == "" {
		return false
	}
	var exp string
	err := s.db.QueryRow(`SELECT expires_at FROM sessions WHERE token=? AND is_controller=1`, token).Scan(&exp)
	if err != nil {
		return false
	}
	if parseTime(exp).Before(now()) {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token=?`, token)
		return false
	}
	return true
}

func (s *Store) DeleteSession(token string) {
	if token == "" {
		return
	}
	_, _ = s.db.Exec(`DELETE FROM sessions WHERE token=?`, token)
}

func (s *Store) Stats() (users, conversations, messages int) {
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM conversations`).Scan(&conversations)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM messages WHERE deleted=0`).Scan(&messages)
	return
}
