package store

import (
	"strings"
	"time"
)

type CallLog struct {
	ID             string    `json:"id"`
	ConversationID string    `json:"conversationId,omitempty"`
	CallerID       string    `json:"callerId"`
	PeerID         string    `json:"peerId,omitempty"`
	Kind           string    `json:"kind"`   // "audio" | "video"
	Mode           string    `json:"mode"`   // "p2p" | "controller"
	Status         string    `json:"status"` // "completed" | "missed" | "declined" | "ended"
	DurationSec    int       `json:"durationSec"`
	CreatedAt      time.Time `json:"createdAt"`
}

func (s *Store) RecordCallLog(convID, callerID, peerID, kind, mode, status string, durationSec int) (*CallLog, error) {
	if kind != "video" {
		kind = "audio"
	}
	if mode != "controller" {
		mode = "p2p"
	}
	status = strings.TrimSpace(status)
	if status == "" {
		status = "completed"
	}
	if durationSec < 0 {
		durationSec = 0
	}
	id := newID()
	ts := now()
	_, err := s.db.Exec(
		`INSERT INTO call_logs(id, conversation_id, caller_id, peer_id, kind, mode, status, duration_sec, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, convID, callerID, peerID, kind, mode, status, durationSec, ts.Format(time.RFC3339Nano),
	)
	if err != nil {
		return nil, err
	}
	return &CallLog{
		ID:             id,
		ConversationID: convID,
		CallerID:       callerID,
		PeerID:         peerID,
		Kind:           kind,
		Mode:           mode,
		Status:         status,
		DurationSec:    durationSec,
		CreatedAt:      ts,
	}, nil
}

// ListCallLogs returns recent call history visible to userID (either as caller, 1:1 peer, or member of the group conversation).
func (s *Store) ListCallLogs(userID, kindFilter string, limit int) ([]CallLog, error) {
	if limit <= 0 || limit > 100 {
		limit = 40
	}
	kindFilter = strings.ToLower(strings.TrimSpace(kindFilter))
	query := `
		SELECT cl.id, cl.conversation_id, cl.caller_id, cl.peer_id, cl.kind, cl.mode, cl.status, cl.duration_sec, cl.created_at
		FROM call_logs cl
		WHERE (
			cl.caller_id = ?
			OR cl.peer_id = ?
			OR (cl.conversation_id != '' AND EXISTS(
				SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = cl.conversation_id AND cm.user_id = ?
			))
		)
	`
	args := []any{userID, userID, userID}
	if kindFilter == "audio" || kindFilter == "video" {
		query += ` AND cl.kind = ?`
		args = append(args, kindFilter)
	}
	query += ` ORDER BY cl.created_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CallLog, 0)
	for rows.Next() {
		var l CallLog
		var createdStr string
		if err := rows.Scan(
			&l.ID, &l.ConversationID, &l.CallerID, &l.PeerID, &l.Kind, &l.Mode, &l.Status, &l.DurationSec, &createdStr,
		); err != nil {
			return nil, err
		}
		l.CreatedAt = parseTime(createdStr)
		out = append(out, l)
	}
	return out, rows.Err()
}
