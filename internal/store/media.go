package store

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const MaxMediaBytes = 64 << 20 // 64 MiB encrypted blob cap

func (s *Store) SaveMediaBlob(r io.Reader) (mediaID string, size int64, err error) {
	if r == nil {
		return "", 0, fmt.Errorf("file is required")
	}
	id := newID()
	dest := filepath.Join(s.mediaDir, id)
	f, err := os.Create(dest)
	if err != nil {
		return "", 0, err
	}
	n, copyErr := io.Copy(f, io.LimitReader(r, MaxMediaBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(dest)
		return "", 0, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(dest)
		return "", 0, closeErr
	}
	if n == 0 {
		_ = os.Remove(dest)
		return "", 0, fmt.Errorf("file is empty")
	}
	if n > MaxMediaBytes {
		_ = os.Remove(dest)
		return "", 0, fmt.Errorf("file is too large (max 64 MB)")
	}
	return id, n, nil
}

func (s *Store) MediaBlobPath(convID, mediaID, viewerID string) (string, error) {
	if !s.IsConversationMember(convID, viewerID) {
		return "", ErrForbidden
	}
	mediaID = strings.TrimSpace(mediaID)
	if mediaID == "" || strings.ContainsAny(mediaID, `/\..`) {
		return "", ErrNotFound
	}
	s.PurgeExpiredMedia()
	var cnt int
	err := s.db.QueryRow(
		`SELECT COUNT(1) FROM messages WHERE conversation_id=? AND media_id=? AND deleted=0 AND media_gone=0`,
		convID, mediaID,
	).Scan(&cnt)
	if err != nil || cnt == 0 {
		return "", ErrNotFound
	}
	p := filepath.Join(s.mediaDir, mediaID)
	if _, err := os.Stat(p); err != nil {
		if os.IsNotExist(err) {
			return "", ErrNotFound
		}
		return "", err
	}
	return p, nil
}

func (s *Store) MediaBlobPathInternal(mediaID string) (string, error) {
	mediaID = strings.TrimSpace(mediaID)
	if mediaID == "" || strings.ContainsAny(mediaID, `/\..`) {
		return "", ErrNotFound
	}
	p := filepath.Join(s.mediaDir, mediaID)
	if _, err := os.Stat(p); err != nil {
		return "", ErrNotFound
	}
	return p, nil
}

func (s *Store) DeleteMediaBlob(mediaID string) {
	if mediaID == "" || strings.ContainsAny(mediaID, `/\..`) {
		return
	}
	_ = os.Remove(filepath.Join(s.mediaDir, mediaID))
}
