package store

import (
	"bytes"
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"strings"
)

const MaxPhotoBytes = 4 << 20

func (s *Store) SetUserPhoto(userID string, r io.Reader) (User, error) {
	if r == nil {
		return User{}, fmt.Errorf("photo is required")
	}
	data, err := io.ReadAll(io.LimitReader(r, MaxPhotoBytes+1))
	if err != nil {
		return User{}, err
	}
	if len(data) < 32 {
		return User{}, fmt.Errorf("photo is required")
	}
	if len(data) > MaxPhotoBytes {
		return User{}, fmt.Errorf("photo is too large")
	}
	mime := http.DetectContentType(data)
	if i := strings.IndexByte(mime, ';'); i >= 0 {
		mime = strings.TrimSpace(mime[:i])
	}
	// Reject animated GIFs; keep crisp static photos.
	switch mime {
	case "image/jpeg", "image/png", "image/webp":
	default:
		return User{}, fmt.Errorf("only JPEG, PNG, or WebP photos are allowed")
	}
	_, err = s.db.Exec(`
INSERT INTO user_photos(user_id, mime, data, updated_at) VALUES(?,?,?,?)
ON CONFLICT(user_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=excluded.updated_at`,
		userID, mime, data, fmtTime(now()),
	)
	if err != nil {
		return User{}, err
	}
	return s.UserByID(userID)
}

func (s *Store) SetUserPhotoBytes(userID, mime string, data []byte) error {
	_, err := s.db.Exec(`
INSERT INTO user_photos(user_id, mime, data, updated_at) VALUES(?,?,?,?)
ON CONFLICT(user_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=excluded.updated_at`,
		userID, mime, bytes.Clone(data), fmtTime(now()),
	)
	return err
}

func (s *Store) DeleteUserPhoto(userID string) (User, error) {
	_, err := s.db.Exec(`DELETE FROM user_photos WHERE user_id=?`, userID)
	if err != nil {
		return User{}, err
	}
	return s.UserByID(userID)
}

func (s *Store) GetUserPhoto(userID string) (mime string, data []byte, err error) {
	err = s.db.QueryRow(`SELECT mime, data FROM user_photos WHERE user_id=?`, userID).Scan(&mime, &data)
	if err == sql.ErrNoRows {
		return "", nil, ErrNotFound
	}
	return mime, data, err
}
