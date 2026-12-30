package store

import (
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	MaxActiveStatusesPerUser = 10
	StatusTTL                = 24 * time.Hour
	MaxStatusMediaBytes      = 32 << 20 // 32 MiB for photos & short movies
)

var ErrStatusLimitReached = errors.New("maximum of 10 active statuses reached")

type StatusItem struct {
	ID        string    `json:"id"`
	UserID    string    `json:"userId"`
	Kind      string    `json:"kind"` // "text" | "image" | "video"
	Text      string    `json:"text,omitempty"`
	BG        string    `json:"bg,omitempty"`
	MediaURL  string    `json:"mediaUrl,omitempty"`
	MediaMime string    `json:"mediaMime,omitempty"`
	MediaSize int64     `json:"mediaSize,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	Viewed    bool      `json:"viewed"`
	ViewCount int       `json:"viewCount,omitempty"`
}

func (s *Store) statusMediaDir() (string, error) {
	dir := filepath.Join(s.mediaDir, "status")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, nil
}

// PurgeExpiredStatuses removes all statuses past their 24h expiry from SQLite and disk.
func (s *Store) PurgeExpiredStatuses() error {
	cutoff := now().Format(time.RFC3339Nano)
	rows, err := s.db.Query(`SELECT id, media_file FROM statuses WHERE expires_at <= ?`, cutoff)
	if err != nil {
		return err
	}
	var ids []string
	var files []string
	for rows.Next() {
		var id, mf string
		if err := rows.Scan(&id, &mf); err == nil {
			ids = append(ids, id)
			if mf != "" {
				files = append(files, mf)
			}
		}
	}
	rows.Close()

	if len(ids) == 0 {
		return nil
	}
	if _, err := s.db.Exec(`DELETE FROM statuses WHERE expires_at <= ?`, cutoff); err != nil {
		return err
	}
	if dir, err := s.statusMediaDir(); err == nil {
		for _, mf := range files {
			_ = os.Remove(filepath.Join(dir, filepath.Base(mf)))
		}
	}
	return nil
}

func (s *Store) CountActiveStatuses(userID string) (int, error) {
	cutoff := now().Format(time.RFC3339Nano)
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM statuses WHERE user_id = ? AND expires_at > ?`,
		userID, cutoff,
	).Scan(&n)
	return n, err
}

func allowedStatusMediaExt(kind, mime string) (string, error) {
	m := strings.ToLower(strings.TrimSpace(strings.Split(mime, ";")[0]))
	switch kind {
	case "image":
		switch m {
		case "image/jpeg", "image/jpg":
			return ".jpg", nil
		case "image/png":
			return ".png", nil
		case "image/webp":
			return ".webp", nil
		case "image/gif":
			return ".gif", nil
		default:
			return "", fmt.Errorf("unsupported image format: %s", m)
		}
	case "video":
		switch m {
		case "video/mp4":
			return ".mp4", nil
		case "video/webm":
			return ".webm", nil
		case "video/quicktime":
			return ".mov", nil
		case "video/ogg":
			return ".ogv", nil
		default:
			return "", fmt.Errorf("unsupported video format: %s", m)
		}
	default:
		return "", errors.New("invalid status kind")
	}
}

func (s *Store) CreateStatus(userID, kind, text, bg, mediaMime string, media io.Reader) (*StatusItem, error) {
	_ = s.PurgeExpiredStatuses()

	kind = strings.ToLower(strings.TrimSpace(kind))
	text = strings.TrimSpace(text)
	bg = strings.TrimSpace(bg)

	if kind != "text" && kind != "image" && kind != "video" {
		return nil, errors.New("status kind must be text, image, or video")
	}
	if kind == "text" {
		if text == "" {
			return nil, errors.New("status text is required")
		}
		if len([]rune(text)) > 700 {
			text = string([]rune(text)[:700])
		}
		if bg == "" {
			bg = "emerald"
		}
	} else {
		if media == nil {
			return nil, errors.New("media file is required for image or video status")
		}
		if len([]rune(text)) > 300 {
			text = string([]rune(text)[:300])
		}
	}

	activeCount, err := s.CountActiveStatuses(userID)
	if err != nil {
		return nil, err
	}
	if activeCount >= MaxActiveStatusesPerUser {
		return nil, ErrStatusLimitReached
	}

	id := newID()
	var mediaFile string
	var mediaSize int64
	cleanMime := strings.ToLower(strings.TrimSpace(strings.Split(mediaMime, ";")[0]))

	if kind == "image" || kind == "video" {
		ext, err := allowedStatusMediaExt(kind, cleanMime)
		if err != nil {
			return nil, err
		}
		dir, err := s.statusMediaDir()
		if err != nil {
			return nil, err
		}
		mediaFile = id + ext
		dstPath := filepath.Join(dir, mediaFile)
		f, err := os.Create(dstPath)
		if err != nil {
			return nil, err
		}
		written, copyErr := io.Copy(f, io.LimitReader(media, MaxStatusMediaBytes+1))
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(dstPath)
			return nil, errors.New("failed to save status media")
		}
		if written == 0 {
			_ = os.Remove(dstPath)
			return nil, errors.New("empty media file")
		}
		if written > MaxStatusMediaBytes {
			_ = os.Remove(dstPath)
			return nil, errors.New("media exceeds 32 MiB limit")
		}
		mediaSize = written
	} else {
		cleanMime = ""
	}

	ts := now()
	exp := ts.Add(StatusTTL)
	_, err = s.db.Exec(
		`INSERT INTO statuses(id, user_id, kind, text, bg, media_file, media_mime, media_size, created_at, expires_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, userID, kind, text, bg, mediaFile, cleanMime, mediaSize,
		ts.Format(time.RFC3339Nano), exp.Format(time.RFC3339Nano),
	)
	if err != nil {
		if mediaFile != "" {
			if dir, derr := s.statusMediaDir(); derr == nil {
				_ = os.Remove(filepath.Join(dir, mediaFile))
			}
		}
		return nil, err
	}

	item := &StatusItem{
		ID:        id,
		UserID:    userID,
		Kind:      kind,
		Text:      text,
		BG:        bg,
		MediaMime: cleanMime,
		MediaSize: mediaSize,
		CreatedAt: ts,
		ExpiresAt: exp,
		Viewed:    true,
		ViewCount: 0,
	}
	if mediaFile != "" {
		item.MediaURL = "/api/statuses/" + id + "/media"
	}
	return item, nil
}

// ListActiveStatuses returns all unexpired statuses ordered chronologically,
// annotated with whether viewerID has seen each status and total view count.
func (s *Store) ListActiveStatuses(viewerID string) ([]StatusItem, error) {
	_ = s.PurgeExpiredStatuses()
	cutoff := now().Format(time.RFC3339Nano)
	rows, err := s.db.Query(`
		SELECT
			st.id, st.user_id, st.kind, st.text, st.bg, st.media_file, st.media_mime, st.media_size,
			st.created_at, st.expires_at,
			EXISTS(SELECT 1 FROM status_views sv WHERE sv.status_id = st.id AND sv.viewer_id = ?) AS viewed,
			(SELECT COUNT(*) FROM status_views sv WHERE sv.status_id = st.id AND sv.viewer_id != st.user_id) AS view_count
		FROM statuses st
		WHERE st.expires_at > ?
		ORDER BY st.created_at ASC
	`, viewerID, cutoff)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []StatusItem
	for rows.Next() {
		var it StatusItem
		var mediaFile, createdStr, expiresStr string
		var viewedInt int
		if err := rows.Scan(
			&it.ID, &it.UserID, &it.Kind, &it.Text, &it.BG, &mediaFile, &it.MediaMime, &it.MediaSize,
			&createdStr, &expiresStr, &viewedInt, &it.ViewCount,
		); err != nil {
			return nil, err
		}
		it.CreatedAt = parseTime(createdStr)
		it.ExpiresAt = parseTime(expiresStr)
		it.Viewed = viewedInt != 0 || it.UserID == viewerID
		if mediaFile != "" {
			it.MediaURL = "/api/statuses/" + it.ID + "/media"
		}
		if it.UserID != viewerID {
			it.ViewCount = 0
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

func (s *Store) MarkStatusViewed(statusID, viewerID string) (ownerID string, err error) {
	_ = s.PurgeExpiredStatuses()
	cutoff := now().Format(time.RFC3339Nano)
	err = s.db.QueryRow(
		`SELECT user_id FROM statuses WHERE id = ? AND expires_at > ?`,
		statusID, cutoff,
	).Scan(&ownerID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if ownerID == viewerID {
		return ownerID, nil
	}
	_, err = s.db.Exec(
		`INSERT OR IGNORE INTO status_views(status_id, viewer_id, viewed_at) VALUES(?, ?, ?)`,
		statusID, viewerID, now().Format(time.RFC3339Nano),
	)
	return ownerID, err
}

func (s *Store) DeleteStatus(statusID, userID string) error {
	var ownerID, mediaFile string
	err := s.db.QueryRow(`SELECT user_id, media_file FROM statuses WHERE id = ?`, statusID).Scan(&ownerID, &mediaFile)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if ownerID != userID {
		return ErrForbidden
	}
	if _, err := s.db.Exec(`DELETE FROM statuses WHERE id = ?`, statusID); err != nil {
		return err
	}
	if mediaFile != "" {
		if dir, derr := s.statusMediaDir(); derr == nil {
			_ = os.Remove(filepath.Join(dir, filepath.Base(mediaFile)))
		}
	}
	return nil
}

func (s *Store) GetStatusMedia(statusID string) (string, string, error) {
	_ = s.PurgeExpiredStatuses()
	cutoff := now().Format(time.RFC3339Nano)
	var mediaFile, mediaMime string
	err := s.db.QueryRow(
		`SELECT media_file, media_mime FROM statuses WHERE id = ? AND expires_at > ?`,
		statusID, cutoff,
	).Scan(&mediaFile, &mediaMime)
	if errors.Is(err, sql.ErrNoRows) || mediaFile == "" {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	dir, err := s.statusMediaDir()
	if err != nil {
		return "", "", err
	}
	full := filepath.Join(dir, filepath.Base(mediaFile))
	if _, err := os.Stat(full); err != nil {
		return "", "", ErrNotFound
	}
	return full, mediaMime, nil
}
