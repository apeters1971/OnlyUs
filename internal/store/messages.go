package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

var AllowedReactionEmojis = []string{
	"👍", "❤️", "😂", "😮", "😢", "🎉", "🔥", "🙏", "👏", "🤔", "💯", "✨", "👋",
}

func ValidReactionEmoji(e string) bool {
	for _, a := range AllowedReactionEmojis {
		if e == a {
			return true
		}
	}
	return false
}

type Reaction struct {
	Emoji string `json:"emoji"`
	Count int    `json:"count"`
	Mine  bool   `json:"mine"`
}

type MessageReceipt struct {
	UserID         string     `json:"userId"`
	Nickname       string     `json:"nickname"`
	HasPhoto       bool       `json:"hasPhoto"`
	PhotoUpdatedAt *time.Time `json:"photoUpdatedAt,omitempty"`
	ServerAt       *time.Time `json:"serverAt,omitempty"`
	DeliveredAt    *time.Time `json:"deliveredAt,omitempty"`
	DeliveredVia   string     `json:"deliveredVia,omitempty"` // "p2p" | "relay"
	SeenAt         *time.Time `json:"seenAt,omitempty"`
}

type Message struct {
	ID             string           `json:"id"`
	ConversationID string           `json:"conversationId"`
	SenderID       string           `json:"senderId"`
	SenderName     string           `json:"senderName"`
	E2EE           bool             `json:"e2ee"`
	IV             string           `json:"iv"`
	Ciphertext     string           `json:"ciphertext"`
	Kind           string           `json:"kind"`
	MediaID        string           `json:"mediaId,omitempty"`
	MediaIV        string           `json:"mediaIv,omitempty"`
	MediaMIME      string           `json:"mediaMime,omitempty"`
	MediaSize      int64            `json:"mediaSize,omitempty"`
	ReplyTo        string           `json:"replyTo,omitempty"`
	EditedAt       *time.Time       `json:"editedAt,omitempty"`
	Deleted        bool             `json:"deleted,omitempty"`
	Transport      string           `json:"transport"` // "relay" from server, "p2p" when sent direct
	CreatedAt      time.Time        `json:"createdAt"`
	Reactions      []Reaction       `json:"reactions"`
	Receipts       []MessageReceipt `json:"receipts,omitempty"`
}

type AddMessageInput struct {
	ID             string
	ConversationID string
	SenderID       string
	E2EE           bool
	IV             string
	Ciphertext     string
	Kind           string
	MediaID        string
	MediaIV        string
	MediaMIME      string
	MediaSize      int64
	ReplyTo        string
}

func (s *Store) AddMessage(in AddMessageInput) (Message, error) {
	if !s.IsConversationMember(in.ConversationID, in.SenderID) {
		return Message{}, ErrForbidden
	}
	if strings.TrimSpace(in.Ciphertext) == "" {
		return Message{}, fmt.Errorf("ciphertext is required")
	}
	if len(in.Ciphertext) > 128<<10 {
		return Message{}, fmt.Errorf("message payload is too large")
	}
	kind := strings.TrimSpace(in.Kind)
	switch kind {
	case "text", "voice", "image", "video", "file", "system":
	default:
		kind = "text"
	}
	id := strings.TrimSpace(in.ID)
	if id == "" {
		id = newID()
	}
	ts := now()
	tsStr := fmtTime(ts)
	e2ee := 0
	if in.E2EE {
		e2ee = 1
	}
	_, err := s.db.Exec(`
INSERT INTO messages(id, conversation_id, sender_id, e2ee, iv, ciphertext, kind, media_id, media_iv, media_mime, media_size, reply_to, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, in.ConversationID, in.SenderID, e2ee, in.IV, in.Ciphertext, kind,
		in.MediaID, in.MediaIV, in.MediaMIME, in.MediaSize, in.ReplyTo, tsStr,
	)
	if err != nil {
		return Message{}, err
	}
	_, _ = s.db.Exec(`UPDATE conversations SET updated_at=? WHERE id=?`, tsStr, in.ConversationID)

	// Record initial "sent to messaging server" receipt for all other members in the conversation!
	if members, err := s.ConversationMemberIDs(in.ConversationID); err == nil {
		for _, mid := range members {
			if mid == in.SenderID {
				continue
			}
			_, _ = s.db.Exec(`
INSERT OR IGNORE INTO message_receipts(message_id, user_id, server_at)
VALUES(?, ?, ?)`, id, mid, tsStr)
		}
	}

	return s.GetMessage(id, in.SenderID)
}

// UpdateMessageReceipt upgrades a member's delivery state ("delivered" -> user device, or "seen") idempotently.
func (s *Store) UpdateMessageReceipt(convID, msgID, userID, status, via string) (MessageReceipt, error) {
	if !s.IsConversationMember(convID, userID) {
		return MessageReceipt{}, ErrForbidden
	}
	var cID, senderID string
	err := s.db.QueryRow(`SELECT conversation_id, sender_id FROM messages WHERE id=?`, msgID).Scan(&cID, &senderID)
	if err == sql.ErrNoRows || cID != convID {
		return MessageReceipt{}, ErrNotFound
	}
	if err != nil {
		return MessageReceipt{}, err
	}
	if senderID == userID {
		return MessageReceipt{}, nil
	}
	if via != "p2p" {
		via = "relay"
	}
	tsStr := fmtTime(now())
	switch status {
	case "delivered":
		_, err = s.db.Exec(`
INSERT INTO message_receipts(message_id, user_id, server_at, delivered_at, delivered_via)
VALUES(?, ?, ?, ?, ?)
ON CONFLICT(message_id, user_id) DO UPDATE SET
  delivered_at = CASE WHEN message_receipts.delivered_at = '' THEN excluded.delivered_at ELSE message_receipts.delivered_at END,
  delivered_via = CASE WHEN message_receipts.delivered_via = '' OR excluded.delivered_via = 'p2p' THEN excluded.delivered_via ELSE message_receipts.delivered_via END`,
			msgID, userID, tsStr, tsStr, via)
	case "seen":
		_, err = s.db.Exec(`
INSERT INTO message_receipts(message_id, user_id, server_at, delivered_at, delivered_via, seen_at)
VALUES(?, ?, ?, ?, ?, ?)
ON CONFLICT(message_id, user_id) DO UPDATE SET
  delivered_at = CASE WHEN message_receipts.delivered_at = '' THEN excluded.delivered_at ELSE message_receipts.delivered_at END,
  delivered_via = CASE WHEN message_receipts.delivered_via = '' THEN excluded.delivered_via ELSE message_receipts.delivered_via END,
  seen_at = CASE WHEN message_receipts.seen_at = '' THEN excluded.seen_at ELSE message_receipts.seen_at END`,
			msgID, userID, tsStr, tsStr, via, tsStr)
	default:
		return MessageReceipt{}, fmt.Errorf("invalid receipt status")
	}
	if err != nil {
		return MessageReceipt{}, err
	}
	return s.GetMessageReceipt(msgID, userID)
}

func (s *Store) GetMessageReceipt(msgID, userID string) (MessageReceipt, error) {
	row := s.db.QueryRow(`
SELECT r.user_id, COALESCE(u.nickname, ''), p.updated_at, r.server_at, r.delivered_at, r.delivered_via, r.seen_at
FROM message_receipts r
LEFT JOIN users u ON u.id = r.user_id
LEFT JOIN user_photos p ON p.user_id = r.user_id
WHERE r.message_id=? AND r.user_id=?`, msgID, userID)
	var rec MessageReceipt
	var photoAt sql.NullString
	var srvAt, delAt, seenAt string
	if err := row.Scan(&rec.UserID, &rec.Nickname, &photoAt, &srvAt, &delAt, &rec.DeliveredVia, &seenAt); err != nil {
		return MessageReceipt{}, err
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		if t := parseTime(photoAt.String); !t.IsZero() {
			rec.HasPhoto = true
			rec.PhotoUpdatedAt = &t
		}
	}
	if t := parseTime(srvAt); !t.IsZero() {
		rec.ServerAt = &t
	}
	if t := parseTime(delAt); !t.IsZero() {
		rec.DeliveredAt = &t
	}
	if t := parseTime(seenAt); !t.IsZero() {
		rec.SeenAt = &t
	}
	return rec, nil
}

func (s *Store) EditMessage(convID, msgID, userID, iv, ciphertext string) (Message, error) {
	if !s.IsConversationMember(convID, userID) {
		return Message{}, ErrForbidden
	}
	var owner, cID string
	var deleted int
	err := s.db.QueryRow(`SELECT sender_id, conversation_id, deleted FROM messages WHERE id=?`, msgID).
		Scan(&owner, &cID, &deleted)
	if err == sql.ErrNoRows || cID != convID {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	if owner != userID {
		return Message{}, fmt.Errorf("%w: only the sender can edit", ErrForbidden)
	}
	if deleted != 0 {
		return Message{}, fmt.Errorf("deleted messages cannot be edited")
	}
	_, err = s.db.Exec(`UPDATE messages SET iv=?, ciphertext=?, edited_at=? WHERE id=?`,
		iv, ciphertext, fmtTime(now()), msgID)
	if err != nil {
		return Message{}, err
	}
	return s.GetMessage(msgID, userID)
}

func (s *Store) DeleteMessage(convID, msgID, userID string) (Message, error) {
	if !s.IsConversationMember(convID, userID) {
		return Message{}, ErrForbidden
	}
	var owner, cID, mediaID string
	err := s.db.QueryRow(`SELECT sender_id, conversation_id, media_id FROM messages WHERE id=?`, msgID).
		Scan(&owner, &cID, &mediaID)
	if err == sql.ErrNoRows || cID != convID {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	if owner != userID {
		return Message{}, fmt.Errorf("%w: only the sender can delete", ErrForbidden)
	}
	_, err = s.db.Exec(`UPDATE messages SET deleted=1, iv='', ciphertext='', media_id='', media_iv='' WHERE id=?`, msgID)
	if err != nil {
		return Message{}, err
	}
	if mediaID != "" {
		s.DeleteMediaBlob(mediaID)
	}
	return s.GetMessage(msgID, userID)
}

func (s *Store) ToggleReaction(convID, msgID, userID, emoji string) (Message, error) {
	if !ValidReactionEmoji(emoji) {
		return Message{}, fmt.Errorf("invalid reaction")
	}
	if !s.IsConversationMember(convID, userID) {
		return Message{}, ErrForbidden
	}
	var cID string
	err := s.db.QueryRow(`SELECT conversation_id FROM messages WHERE id=?`, msgID).Scan(&cID)
	if err == sql.ErrNoRows || cID != convID {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	var exists int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM reactions WHERE message_id=? AND user_id=? AND emoji=?`,
		msgID, userID, emoji).Scan(&exists)
	if exists > 0 {
		_, err = s.db.Exec(`DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?`,
			msgID, userID, emoji)
	} else {
		_, err = s.db.Exec(`INSERT INTO reactions(message_id, user_id, emoji, created_at) VALUES(?,?,?,?)`,
			msgID, userID, emoji, fmtTime(now()))
	}
	if err != nil {
		return Message{}, err
	}
	return s.GetMessage(msgID, userID)
}

func (s *Store) GetMessage(msgID, viewerID string) (Message, error) {
	row := s.db.QueryRow(`
SELECT m.id, m.conversation_id, m.sender_id, COALESCE(u.nickname, ''), m.e2ee, m.iv, m.ciphertext,
       m.kind, m.media_id, m.media_iv, m.media_mime, m.media_size, m.reply_to, m.edited_at, m.deleted, m.created_at
FROM messages m
LEFT JOIN users u ON u.id = m.sender_id
WHERE m.id=?`, msgID)
	m, err := scanMessage(row)
	if err == sql.ErrNoRows {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	list, err := s.attachReactions([]Message{m}, viewerID)
	if err != nil {
		return Message{}, err
	}
	list, err = s.attachReceipts(list)
	if err != nil {
		return Message{}, err
	}
	return list[0], nil
}

func (s *Store) ListMessages(convID, viewerID string, limit int) ([]Message, error) {
	if !s.IsConversationMember(convID, viewerID) {
		return nil, ErrForbidden
	}
	if limit <= 0 || limit > 300 {
		limit = 200
	}
	rows, err := s.db.Query(`
SELECT m.id, m.conversation_id, m.sender_id, COALESCE(u.nickname, ''), m.e2ee, m.iv, m.ciphertext,
       m.kind, m.media_id, m.media_iv, m.media_mime, m.media_size, m.reply_to, m.edited_at, m.deleted, m.created_at
FROM messages m
LEFT JOIN users u ON u.id = m.sender_id
WHERE m.conversation_id=?
ORDER BY m.created_at DESC
LIMIT ?`, convID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	rev := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		rev = append(rev, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Message, 0, len(rev))
	for i := len(rev) - 1; i >= 0; i-- {
		out = append(out, rev[i])
	}
	out, err = s.attachReactions(out, viewerID)
	if err != nil {
		return nil, err
	}
	return s.attachReceipts(out)
}

func (s *Store) lastMessage(convID, viewerID string) (Message, error) {
	row := s.db.QueryRow(`
SELECT m.id, m.conversation_id, m.sender_id, COALESCE(u.nickname, ''), m.e2ee, m.iv, m.ciphertext,
       m.kind, m.media_id, m.media_iv, m.media_mime, m.media_size, m.reply_to, m.edited_at, m.deleted, m.created_at
FROM messages m
LEFT JOIN users u ON u.id = m.sender_id
WHERE m.conversation_id=?
ORDER BY m.created_at DESC
LIMIT 1`, convID)
	m, err := scanMessage(row)
	if err != nil {
		return Message{}, err
	}
	return m, nil
}

func scanMessage(rs rowScanner) (Message, error) {
	var m Message
	var e2ee, deleted int
	var edited, created string
	if err := rs.Scan(
		&m.ID, &m.ConversationID, &m.SenderID, &m.SenderName, &e2ee, &m.IV, &m.Ciphertext,
		&m.Kind, &m.MediaID, &m.MediaIV, &m.MediaMIME, &m.MediaSize, &m.ReplyTo, &edited, &deleted, &created,
	); err != nil {
		return Message{}, err
	}
	m.E2EE = e2ee != 0
	m.Deleted = deleted != 0
	m.Transport = "relay"
	m.CreatedAt = parseTime(created)
	if edited != "" {
		t := parseTime(edited)
		if !t.IsZero() {
			m.EditedAt = &t
		}
	}
	m.Reactions = []Reaction{}
	return m, nil
}

func (s *Store) attachReactions(msgs []Message, viewerID string) ([]Message, error) {
	if len(msgs) == 0 {
		return msgs, nil
	}
	placeholders := strings.Repeat("?,", len(msgs))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, len(msgs))
	for i, m := range msgs {
		args[i] = m.ID
	}
	rows, err := s.db.Query(`
SELECT message_id, user_id, emoji FROM reactions
WHERE message_id IN (`+placeholders+`)
ORDER BY created_at`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type key struct{ msgID, emoji string }
	counts := map[key]int{}
	mine := map[key]bool{}
	order := []key{}
	seen := map[key]bool{}
	for rows.Next() {
		var msgID, uid, emoji string
		if err := rows.Scan(&msgID, &uid, &emoji); err != nil {
			return nil, err
		}
		k := key{msgID, emoji}
		if !seen[k] {
			order = append(order, k)
			seen[k] = true
		}
		counts[k]++
		if uid == viewerID {
			mine[k] = true
		}
	}
	byID := map[string][]Reaction{}
	for _, k := range order {
		byID[k.msgID] = append(byID[k.msgID], Reaction{
			Emoji: k.emoji,
			Count: counts[k],
			Mine:  mine[k],
		})
	}
	for i := range msgs {
		if list := byID[msgs[i].ID]; list != nil {
			msgs[i].Reactions = list
		}
	}
	return msgs, rows.Err()
}

func (s *Store) attachReceipts(msgs []Message) ([]Message, error) {
	if len(msgs) == 0 {
		return msgs, nil
	}
	placeholders := strings.Repeat("?,", len(msgs))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, len(msgs))
	for i, m := range msgs {
		args[i] = m.ID
	}
	rows, err := s.db.Query(`
SELECT r.message_id, r.user_id, COALESCE(u.nickname, ''), p.updated_at,
       r.server_at, r.delivered_at, r.delivered_via, r.seen_at
FROM message_receipts r
LEFT JOIN users u ON u.id = r.user_id
LEFT JOIN user_photos p ON p.user_id = r.user_id
WHERE r.message_id IN (`+placeholders+`)
ORDER BY u.nickname COLLATE NOCASE ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := map[string][]MessageReceipt{}
	for rows.Next() {
		var msgID string
		var rec MessageReceipt
		var photoAt sql.NullString
		var srvAt, delAt, seenAt string
		if err := rows.Scan(&msgID, &rec.UserID, &rec.Nickname, &photoAt, &srvAt, &delAt, &rec.DeliveredVia, &seenAt); err != nil {
			return nil, err
		}
		if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
			if t := parseTime(photoAt.String); !t.IsZero() {
				rec.HasPhoto = true
				rec.PhotoUpdatedAt = &t
			}
		}
		if t := parseTime(srvAt); !t.IsZero() {
			rec.ServerAt = &t
		}
		if t := parseTime(delAt); !t.IsZero() {
			rec.DeliveredAt = &t
		}
		if t := parseTime(seenAt); !t.IsZero() {
			rec.SeenAt = &t
		}
		byID[msgID] = append(byID[msgID], rec)
	}
	for i := range msgs {
		if list := byID[msgs[i].ID]; list != nil {
			msgs[i].Receipts = list
		}
	}
	return msgs, rows.Err()
}
