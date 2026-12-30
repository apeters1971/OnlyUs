package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

type Stream struct {
	ID           string     `json:"id"`
	HostID       string     `json:"hostId"`
	HostName     string     `json:"hostName"`
	HostHandle   string     `json:"hostHandle"`
	HostHasPhoto bool       `json:"hostHasPhoto"`
	HostPhotoAt  *time.Time `json:"hostPhotoAt,omitempty"`
	Title        string     `json:"title"`
	Description  string     `json:"description,omitempty"`
	Kind         string     `json:"kind"`   // "video" | "audio"
	Status       string     `json:"status"` // "planned" | "live" | "ended"
	ScheduledAt  *time.Time `json:"scheduledAt,omitempty"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	EndedAt      *time.Time `json:"endedAt,omitempty"`
	CreatedAt    time.Time  `json:"createdAt"`
	ViewerCount  int        `json:"viewerCount"`
	IsMine       bool       `json:"isMine"`
}

type CreateStreamInput struct {
	HostID      string
	Title       string
	Description string
	Kind        string // "video" | "audio"
	Mode        string // "live" | "planned"
	ScheduledAt *time.Time
}

func (s *Store) CreateStream(in CreateStreamInput) (Stream, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return Stream{}, fmt.Errorf("stream title is required")
	}
	if len(title) > 120 {
		title = title[:120]
	}
	desc := strings.TrimSpace(in.Description)
	if len(desc) > 500 {
		desc = desc[:500]
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind != "audio" {
		kind = "video"
	}
	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	status := "planned"
	ts := now()
	var schedStr, startStr string
	if mode == "live" {
		status = "live"
		startStr = fmtTime(ts)
	} else {
		if in.ScheduledAt == nil || in.ScheduledAt.IsZero() {
			return Stream{}, fmt.Errorf("scheduled date/time is required for planned streams")
		}
		schedStr = fmtTime(in.ScheduledAt.UTC())
	}

	id := newID()
	_, err := s.db.Exec(`
INSERT INTO streams(id, host_id, title, description, kind, status, scheduled_at, started_at, ended_at, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?)`,
		id, in.HostID, title, desc, kind, status, schedStr, startStr, "", fmtTime(ts),
	)
	if err != nil {
		return Stream{}, err
	}
	return s.GetStream(id, in.HostID)
}

func (s *Store) GetStream(id, viewerID string) (Stream, error) {
	row := s.db.QueryRow(`
SELECT st.id, st.host_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), p.updated_at,
       st.title, st.description, st.kind, st.status, st.scheduled_at, st.started_at, st.ended_at, st.created_at
FROM streams st
LEFT JOIN users u ON u.id = st.host_id
LEFT JOIN user_photos p ON p.user_id = st.host_id
WHERE st.id=?`, id)
	st, err := scanStream(row, viewerID)
	if err == sql.ErrNoRows {
		return Stream{}, ErrNotFound
	}
	return st, err
}

func (s *Store) ListActiveStreams(viewerID string) ([]Stream, error) {
	rows, err := s.db.Query(`
SELECT st.id, st.host_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), p.updated_at,
       st.title, st.description, st.kind, st.status, st.scheduled_at, st.started_at, st.ended_at, st.created_at
FROM streams st
LEFT JOIN users u ON u.id = st.host_id
LEFT JOIN user_photos p ON p.user_id = st.host_id
WHERE st.status IN ('live', 'planned')
ORDER BY
  CASE WHEN st.status = 'live' THEN 0 ELSE 1 END ASC,
  CASE WHEN st.status = 'live' THEN st.started_at ELSE st.scheduled_at END ASC,
  st.created_at DESC
LIMIT 60`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Stream{}
	for rows.Next() {
		st, err := scanStream(rows, viewerID)
		if err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

func (s *Store) GoLiveStream(id, userID string) (Stream, error) {
	var hostID, status string
	err := s.db.QueryRow(`SELECT host_id, status FROM streams WHERE id=?`, id).Scan(&hostID, &status)
	if err == sql.ErrNoRows {
		return Stream{}, ErrNotFound
	}
	if err != nil {
		return Stream{}, err
	}
	if hostID != userID {
		return Stream{}, fmt.Errorf("%w: only the streamer can go live", ErrForbidden)
	}
	if status == "ended" {
		return Stream{}, fmt.Errorf("stream has already ended")
	}
	if status != "live" {
		_, err = s.db.Exec(`UPDATE streams SET status='live', started_at=? WHERE id=?`, fmtTime(now()), id)
		if err != nil {
			return Stream{}, err
		}
	}
	return s.GetStream(id, userID)
}

func (s *Store) EndStream(id, userID string) (Stream, error) {
	var hostID string
	err := s.db.QueryRow(`SELECT host_id FROM streams WHERE id=?`, id).Scan(&hostID)
	if err == sql.ErrNoRows {
		return Stream{}, ErrNotFound
	}
	if err != nil {
		return Stream{}, err
	}
	if hostID != userID {
		return Stream{}, fmt.Errorf("%w: only the streamer can end this stream", ErrForbidden)
	}
	_, err = s.db.Exec(`UPDATE streams SET status='ended', ended_at=? WHERE id=?`, fmtTime(now()), id)
	if err != nil {
		return Stream{}, err
	}
	return s.GetStream(id, userID)
}

func (s *Store) DeleteStream(id, userID string) error {
	var hostID string
	err := s.db.QueryRow(`SELECT host_id FROM streams WHERE id=?`, id).Scan(&hostID)
	if err == sql.ErrNoRows {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if hostID != userID {
		return fmt.Errorf("%w: only the streamer can delete this stream", ErrForbidden)
	}
	_, err = s.db.Exec(`DELETE FROM streams WHERE id=?`, id)
	return err
}

func scanStream(rs rowScanner, viewerID string) (Stream, error) {
	var st Stream
	var photoAt sql.NullString
	var schedStr, startStr, endStr, createdStr string
	if err := rs.Scan(
		&st.ID, &st.HostID, &st.HostName, &st.HostHandle, &photoAt,
		&st.Title, &st.Description, &st.Kind, &st.Status, &schedStr, &startStr, &endStr, &createdStr,
	); err != nil {
		return Stream{}, err
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		if t := parseTime(photoAt.String); !t.IsZero() {
			st.HostHasPhoto = true
			st.HostPhotoAt = &t
		}
	}
	if t := parseTime(schedStr); !t.IsZero() {
		st.ScheduledAt = &t
	}
	if t := parseTime(startStr); !t.IsZero() {
		st.StartedAt = &t
	}
	if t := parseTime(endStr); !t.IsZero() {
		st.EndedAt = &t
	}
	st.CreatedAt = parseTime(createdStr)
	st.IsMine = viewerID != "" && st.HostID == viewerID
	return st, nil
}
