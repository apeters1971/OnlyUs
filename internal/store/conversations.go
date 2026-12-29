package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

type Conversation struct {
	ID          string     `json:"id"`
	Kind        string     `json:"kind"`
	Title       string     `json:"title,omitempty"`
	Peer        *Contact   `json:"peer,omitempty"`
	UnreadCount int        `json:"unreadCount"`
	LastMessage *Message   `json:"lastMessage,omitempty"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
}

func DMConversationID(a, b string) string {
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	if a == "" || b == "" || a == b {
		return ""
	}
	if a > b {
		a, b = b, a
	}
	return "dm:" + a + ":" + b
}

func (s *Store) EnsureDM(userA, userB string) (Conversation, error) {
	convID := DMConversationID(userA, userB)
	if convID == "" {
		return Conversation{}, fmt.Errorf("invalid conversation participants")
	}
	if _, err := s.UserByID(userA); err != nil {
		return Conversation{}, err
	}
	if _, err := s.UserByID(userB); err != nil {
		return Conversation{}, err
	}
	ts := fmtTime(now())
	_, err := s.db.Exec(`
INSERT OR IGNORE INTO conversations(id, kind, title, created_at, updated_at)
VALUES(?, 'dm', '', ?, ?)`, convID, ts, ts)
	if err != nil {
		return Conversation{}, err
	}
	for _, uid := range []string{userA, userB} {
		_, err := s.db.Exec(`
INSERT OR IGNORE INTO conversation_members(conversation_id, user_id, joined_at, last_read_at)
VALUES(?, ?, ?, '')`, convID, uid, ts)
		if err != nil {
			return Conversation{}, err
		}
	}
	return s.GetConversationForUser(convID, userA, nil)
}

func (s *Store) IsConversationMember(convID, userID string) bool {
	var cnt int
	err := s.db.QueryRow(
		`SELECT COUNT(1) FROM conversation_members WHERE conversation_id=? AND user_id=?`,
		convID, userID,
	).Scan(&cnt)
	return err == nil && cnt > 0
}

func (s *Store) ConversationMemberIDs(convID string) ([]string, error) {
	rows, err := s.db.Query(`SELECT user_id FROM conversation_members WHERE conversation_id=?`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (s *Store) MarkConversationRead(convID, userID string) (time.Time, error) {
	if !s.IsConversationMember(convID, userID) {
		return time.Time{}, ErrForbidden
	}
	ts := now()
	_, err := s.db.Exec(
		`UPDATE conversation_members SET last_read_at=? WHERE conversation_id=? AND user_id=?`,
		fmtTime(ts), convID, userID,
	)
	return ts, err
}

func (s *Store) GetConversationForUser(convID, userID string, online map[string]bool) (Conversation, error) {
	if !s.IsConversationMember(convID, userID) {
		return Conversation{}, ErrForbidden
	}
	var c Conversation
	var created, updated, lastRead string
	err := s.db.QueryRow(`
SELECT c.id, c.kind, c.title, c.created_at, c.updated_at, m.last_read_at
FROM conversations c
JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = ?
WHERE c.id = ?`, userID, convID).Scan(&c.ID, &c.Kind, &c.Title, &created, &updated, &lastRead)
	if err == sql.ErrNoRows {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, err
	}
	c.CreatedAt = parseTime(created)
	c.UpdatedAt = parseTime(updated)
	if c.Kind == "dm" {
		peer, err := s.dmPeerContact(convID, userID, online)
		if err == nil {
			c.Peer = &peer
		}
	}
	_ = s.db.QueryRow(`
SELECT COUNT(*) FROM messages
WHERE conversation_id=? AND sender_id!=? AND deleted=0 AND created_at > ?`,
		c.ID, userID, lastRead).Scan(&c.UnreadCount)
	if last, err := s.lastMessage(c.ID, userID); err == nil {
		c.LastMessage = &last
	}
	return c, nil
}

func (s *Store) ListConversationsForUser(userID string, online map[string]bool) ([]Conversation, error) {
	rows, err := s.db.Query(`
SELECT c.id, c.kind, c.title, c.created_at, c.updated_at, m.last_read_at
FROM conversations c
JOIN conversation_members m ON m.conversation_id = c.id
WHERE m.user_id = ?
ORDER BY c.updated_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type item struct {
		c        Conversation
		lastRead string
	}
	items := []item{}
	for rows.Next() {
		var it item
		var created, updated string
		if err := rows.Scan(&it.c.ID, &it.c.Kind, &it.c.Title, &created, &updated, &it.lastRead); err != nil {
			return nil, err
		}
		it.c.CreatedAt = parseTime(created)
		it.c.UpdatedAt = parseTime(updated)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Conversation, 0, len(items))
	for _, it := range items {
		c := it.c
		if c.Kind == "dm" {
			peer, err := s.dmPeerContact(c.ID, userID, online)
			if err != nil {
				continue
			}
			c.Peer = &peer
		}
		_ = s.db.QueryRow(`
SELECT COUNT(*) FROM messages
WHERE conversation_id=? AND sender_id!=? AND deleted=0 AND created_at > ?`,
			c.ID, userID, it.lastRead).Scan(&c.UnreadCount)
		if last, err := s.lastMessage(c.ID, userID); err == nil {
			c.LastMessage = &last
		}
		out = append(out, c)
	}
	return out, nil
}

func (s *Store) dmPeerContact(convID, selfID string, online map[string]bool) (Contact, error) {
	row := s.db.QueryRow(`
SELECT u.id, u.handle, u.nickname, u.bio, u.is_demo, u.public_key_jwk, u.last_seen_at, p.updated_at
FROM conversation_members m
JOIN users u ON u.id = m.user_id
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE m.conversation_id = ? AND m.user_id != ?
LIMIT 1`, convID, selfID)
	return scanContact(row, online)
}

func (s *Store) ListContacts(excludeUserID string, includeDemo bool, online map[string]bool) ([]Contact, error) {
	q := `
SELECT u.id, u.handle, u.nickname, u.bio, u.is_demo, u.public_key_jwk, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.id != ?`
	if !includeDemo {
		q += ` AND u.is_demo = 0`
	}
	q += ` ORDER BY u.is_demo DESC, u.nickname COLLATE NOCASE ASC`
	rows, err := s.db.Query(q, excludeUserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Contact{}
	for rows.Next() {
		c, err := scanContact(rows, online)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func scanContact(rs rowScanner, online map[string]bool) (Contact, error) {
	var c Contact
	var isDemo int
	var lastSeen string
	var photoAt sql.NullString
	if err := rs.Scan(&c.ID, &c.Handle, &c.Nickname, &c.Bio, &isDemo, &c.PublicKeyJWK, &lastSeen, &photoAt); err != nil {
		return Contact{}, err
	}
	c.IsDemo = isDemo != 0
	if c.IsDemo {
		c.Online = true
	} else if online != nil {
		c.Online = online[c.ID]
	}
	if lastSeen != "" {
		t := parseTime(lastSeen)
		if !t.IsZero() {
			c.LastSeenAt = &t
		}
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		t := parseTime(photoAt.String)
		if !t.IsZero() {
			c.HasPhoto = true
			c.PhotoUpdatedAt = &t
		}
	}
	return c, nil
}
