package store

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

type GroupMember struct {
	Contact
	Role string `json:"role"`
}

type WrappedGroupKey struct {
	EncryptedKey       string `json:"encryptedKey"`
	IV                 string `json:"iv"`
	SenderID           string `json:"senderId"`
	SenderPublicKeyJWK string `json:"senderPublicKeyJwk,omitempty"`
}

type MemberKeyInput struct {
	UserID       string `json:"userId"`
	EncryptedKey string `json:"encryptedKey"`
	IV           string `json:"iv"`
}

type Conversation struct {
	ID          string           `json:"id"`
	Kind        string           `json:"kind"` // "dm" | "group"
	Title       string           `json:"title,omitempty"`
	P2POnly     bool             `json:"p2pOnly"`
	Peer        *Contact         `json:"peer,omitempty"`
	Members     []GroupMember    `json:"members,omitempty"`
	MyGroupKey  *WrappedGroupKey `json:"myGroupKey,omitempty"`
	UnreadCount int              `json:"unreadCount"`
	LastMessage *Message         `json:"lastMessage,omitempty"`
	CreatedAt   time.Time        `json:"createdAt"`
	UpdatedAt   time.Time        `json:"updatedAt"`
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
INSERT OR IGNORE INTO conversation_members(conversation_id, user_id, joined_at, last_read_at, role)
VALUES(?, ?, ?, '', 'member')`, convID, uid, ts)
		if err != nil {
			return Conversation{}, err
		}
	}
	return s.GetConversationForUser(convID, userA, nil)
}

func (s *Store) CreateGroup(convID, creatorID, title string, p2pOnly bool, members []MemberKeyInput, online map[string]bool) (Conversation, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return Conversation{}, fmt.Errorf("group name is required")
	}
	if len([]rune(title)) > 80 {
		title = string([]rune(title)[:80])
	}
	if _, err := s.UserByID(creatorID); err != nil {
		return Conversation{}, err
	}
	id := strings.TrimSpace(convID)
	if id == "" || !strings.HasPrefix(id, "grp:") {
		id = "grp:" + newID()
	}
	ts := fmtTime(now())
	p2pInt := 0
	if p2pOnly {
		p2pInt = 1
	}
	if _, err := s.db.Exec(`
INSERT INTO conversations(id, kind, title, p2p_only, created_at, updated_at)
VALUES(?, 'group', ?, ?, ?, ?)`, id, title, p2pInt, ts, ts); err != nil {
		return Conversation{}, err
	}

	seen := map[string]bool{}
	hasCreator := false
	for _, m := range members {
		uid := strings.TrimSpace(m.UserID)
		if uid == "" || seen[uid] {
			continue
		}
		if _, err := s.UserByID(uid); err != nil {
			continue
		}
		seen[uid] = true
		role := "member"
		if uid == creatorID {
			role = "admin"
			hasCreator = true
		}
		if _, err := s.db.Exec(`
INSERT INTO conversation_members(conversation_id, user_id, joined_at, last_read_at, role, encrypted_group_key, group_key_iv, group_key_sender)
VALUES(?, ?, ?, '', ?, ?, ?, ?)`,
			id, uid, ts, role, strings.TrimSpace(m.EncryptedKey), strings.TrimSpace(m.IV), creatorID,
		); err != nil {
			return Conversation{}, err
		}
	}
	if !hasCreator {
		if _, err := s.db.Exec(`
INSERT OR IGNORE INTO conversation_members(conversation_id, user_id, joined_at, last_read_at, role)
VALUES(?, ?, ?, '', 'admin')`, id, creatorID, ts); err != nil {
			return Conversation{}, err
		}
	}
	return s.GetConversationForUser(id, creatorID, online)
}

func (s *Store) AddGroupMembers(convID, actorID string, additions []MemberKeyInput, online map[string]bool) (Conversation, []string, error) {
	if !s.IsConversationMember(convID, actorID) {
		return Conversation{}, nil, ErrForbidden
	}
	var kind string
	if err := s.db.QueryRow(`SELECT kind FROM conversations WHERE id=?`, convID).Scan(&kind); err != nil {
		return Conversation{}, nil, ErrNotFound
	}
	if kind != "group" {
		return Conversation{}, nil, fmt.Errorf("cannot add members to a direct chat")
	}
	ts := fmtTime(now())
	added := []string{}
	for _, m := range additions {
		uid := strings.TrimSpace(m.UserID)
		if uid == "" {
			continue
		}
		if _, err := s.UserByID(uid); err != nil {
			continue
		}
		if s.IsConversationMember(convID, uid) {
			// Update wrapped key if previously missing
			if strings.TrimSpace(m.EncryptedKey) != "" {
				_, _ = s.db.Exec(`
UPDATE conversation_members SET encrypted_group_key=?, group_key_iv=?, group_key_sender=?
WHERE conversation_id=? AND user_id=? AND encrypted_group_key=''`,
					strings.TrimSpace(m.EncryptedKey), strings.TrimSpace(m.IV), actorID, convID, uid)
			}
			continue
		}
		_, err := s.db.Exec(`
INSERT INTO conversation_members(conversation_id, user_id, joined_at, last_read_at, role, encrypted_group_key, group_key_iv, group_key_sender)
VALUES(?, ?, ?, '', 'member', ?, ?, ?)`,
			convID, uid, ts, strings.TrimSpace(m.EncryptedKey), strings.TrimSpace(m.IV), actorID,
		)
		if err != nil {
			return Conversation{}, nil, err
		}
		added = append(added, uid)
	}
	_, _ = s.db.Exec(`UPDATE conversations SET updated_at=? WHERE id=?`, ts, convID)
	conv, err := s.GetConversationForUser(convID, actorID, online)
	return conv, added, err
}

func (s *Store) RemoveGroupMember(convID, actorID, targetID string) error {
	if !s.IsConversationMember(convID, actorID) {
		return ErrForbidden
	}
	var kind string
	if err := s.db.QueryRow(`SELECT kind FROM conversations WHERE id=?`, convID).Scan(&kind); err != nil || kind != "group" {
		return ErrNotFound
	}
	if actorID != targetID {
		var role string
		_ = s.db.QueryRow(`SELECT role FROM conversation_members WHERE conversation_id=? AND user_id=?`, convID, actorID).Scan(&role)
		if role != "admin" {
			return fmt.Errorf("%w: only group admins can remove other members", ErrForbidden)
		}
	}
	_, err := s.db.Exec(`DELETE FROM conversation_members WHERE conversation_id=? AND user_id=?`, convID, targetID)
	if err != nil {
		return err
	}
	var remaining int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?`, convID).Scan(&remaining)
	if remaining == 0 {
		_, _ = s.db.Exec(`DELETE FROM conversations WHERE id=?`, convID)
	}
	return nil
}

func (s *Store) UpdateConversationSettings(convID, actorID string, title *string, p2pOnly *bool, online map[string]bool) (Conversation, error) {
	if !s.IsConversationMember(convID, actorID) {
		return Conversation{}, ErrForbidden
	}
	var kind, curTitle string
	var curP2P int
	if err := s.db.QueryRow(`SELECT kind, title, p2p_only FROM conversations WHERE id=?`, convID).Scan(&kind, &curTitle, &curP2P); err != nil {
		return Conversation{}, ErrNotFound
	}
	nextTitle := curTitle
	if title != nil && kind == "group" {
		t := strings.TrimSpace(*title)
		if t == "" {
			return Conversation{}, fmt.Errorf("group name is required")
		}
		if len([]rune(t)) > 80 {
			t = string([]rune(t)[:80])
		}
		nextTitle = t
	}
	nextP2P := curP2P
	if p2pOnly != nil {
		if *p2pOnly {
			nextP2P = 1
		} else {
			nextP2P = 0
		}
	}
	if _, err := s.db.Exec(`UPDATE conversations SET title=?, p2p_only=? WHERE id=?`, nextTitle, nextP2P, convID); err != nil {
		return Conversation{}, err
	}
	return s.GetConversationForUser(convID, actorID, online)
}

func (s *Store) IsConversationP2POnly(convID string) bool {
	var v int
	_ = s.db.QueryRow(`SELECT p2p_only FROM conversations WHERE id=?`, convID).Scan(&v)
	return v != 0
}

func (s *Store) ConversationKind(convID string) string {
	var kind string
	_ = s.db.QueryRow(`SELECT kind FROM conversations WHERE id=?`, convID).Scan(&kind)
	return kind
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

func (s *Store) WrappedGroupKeyFor(convID, userID string) (*WrappedGroupKey, error) {
	var encKey, iv, senderID string
	var senderPub sql.NullString
	err := s.db.QueryRow(`
SELECT m.encrypted_group_key, m.group_key_iv, m.group_key_sender, u.public_key_jwk
FROM conversation_members m
LEFT JOIN users u ON u.id = m.group_key_sender
WHERE m.conversation_id=? AND m.user_id=?`, convID, userID).
		Scan(&encKey, &iv, &senderID, &senderPub)
	if err != nil || strings.TrimSpace(encKey) == "" {
		return nil, ErrNotFound
	}
	return &WrappedGroupKey{
		EncryptedKey:       encKey,
		IV:                 iv,
		SenderID:           senderID,
		SenderPublicKeyJWK: senderPub.String,
	}, nil
}

func (s *Store) groupMembers(convID string, online map[string]bool) ([]GroupMember, error) {
	rows, err := s.db.Query(`
SELECT u.id, u.handle, u.nickname, u.bio, u.is_demo, u.public_key_jwk, u.last_seen_at, p.updated_at, m.role
FROM conversation_members m
JOIN users u ON u.id = m.user_id
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE m.conversation_id = ?
ORDER BY (CASE WHEN m.role='admin' THEN 0 ELSE 1 END), u.nickname COLLATE NOCASE ASC`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GroupMember{}
	for rows.Next() {
		var gm GroupMember
		var isDemo int
		var lastSeen string
		var photoAt sql.NullString
		if err := rows.Scan(
			&gm.ID, &gm.Handle, &gm.Nickname, &gm.Bio, &isDemo, &gm.PublicKeyJWK,
			&lastSeen, &photoAt, &gm.Role,
		); err != nil {
			return nil, err
		}
		gm.IsDemo = isDemo != 0
		if gm.IsDemo {
			gm.Online = true
		} else if online != nil {
			gm.Online = online[gm.ID]
		}
		if lastSeen != "" {
			if t := parseTime(lastSeen); !t.IsZero() {
				gm.LastSeenAt = &t
			}
		}
		if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
			if t := parseTime(photoAt.String); !t.IsZero() {
				gm.HasPhoto = true
				gm.PhotoUpdatedAt = &t
			}
		}
		out = append(out, gm)
	}
	return out, rows.Err()
}

func (s *Store) MarkConversationRead(convID, userID string) (time.Time, []string, error) {
	if !s.IsConversationMember(convID, userID) {
		return time.Time{}, nil, ErrForbidden
	}
	ts := now()
	tsStr := fmtTime(ts)
	if _, err := s.db.Exec(
		`UPDATE conversation_members SET last_read_at=? WHERE conversation_id=? AND user_id=?`,
		tsStr, convID, userID,
	); err != nil {
		return time.Time{}, nil, err
	}

	// Mark all unseen messages in this conversation as delivered + seen for this user.
	rows, err := s.db.Query(`
SELECT m.id FROM messages m
LEFT JOIN message_receipts r ON r.message_id = m.id AND r.user_id = ?
WHERE m.conversation_id = ? AND m.sender_id != ? AND m.deleted = 0
  AND (r.seen_at IS NULL OR r.seen_at = '')`, userID, convID, userID)
	updatedIDs := []string{}
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var mid string
			if rows.Scan(&mid) == nil {
				updatedIDs = append(updatedIDs, mid)
			}
		}
	}
	for _, mid := range updatedIDs {
		_, _ = s.db.Exec(`
INSERT INTO message_receipts(message_id, user_id, server_at, delivered_at, delivered_via, seen_at)
VALUES(?, ?, ?, ?, 'relay', ?)
ON CONFLICT(message_id, user_id) DO UPDATE SET
  delivered_at = CASE WHEN message_receipts.delivered_at = '' THEN excluded.delivered_at ELSE message_receipts.delivered_at END,
  delivered_via = CASE WHEN message_receipts.delivered_via = '' THEN excluded.delivered_via ELSE message_receipts.delivered_via END,
  seen_at = CASE WHEN message_receipts.seen_at = '' THEN excluded.seen_at ELSE message_receipts.seen_at END`,
			mid, userID, tsStr, tsStr, tsStr)
	}
	return ts, updatedIDs, nil
}

func (s *Store) GetConversationForUser(convID, userID string, online map[string]bool) (Conversation, error) {
	if !s.IsConversationMember(convID, userID) {
		return Conversation{}, ErrForbidden
	}
	var c Conversation
	var p2pInt int
	var created, updated, lastRead string
	err := s.db.QueryRow(`
SELECT c.id, c.kind, c.title, c.p2p_only, c.created_at, c.updated_at, m.last_read_at
FROM conversations c
JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = ?
WHERE c.id = ?`, userID, convID).Scan(&c.ID, &c.Kind, &c.Title, &p2pInt, &created, &updated, &lastRead)
	if err == sql.ErrNoRows {
		return Conversation{}, ErrNotFound
	}
	if err != nil {
		return Conversation{}, err
	}
	c.P2POnly = p2pInt != 0
	c.CreatedAt = parseTime(created)
	c.UpdatedAt = parseTime(updated)
	verifiedSet := s.VerifiedUserIDSet(userID)
	if c.Kind == "dm" {
		if peer, err := s.dmPeerContact(convID, userID, online); err == nil {
			peer.Verified = verifiedSet[peer.ID]
			c.Peer = &peer
		}
	} else if c.Kind == "group" {
		if members, err := s.groupMembers(convID, online); err == nil {
			for i := range members {
				members[i].Verified = verifiedSet[members[i].ID]
			}
			c.Members = members
		}
		if gk, err := s.WrappedGroupKeyFor(convID, userID); err == nil {
			c.MyGroupKey = gk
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
SELECT c.id, c.kind, c.title, c.p2p_only, c.created_at, c.updated_at, m.last_read_at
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
		var p2pInt int
		var created, updated string
		if err := rows.Scan(&it.c.ID, &it.c.Kind, &it.c.Title, &p2pInt, &created, &updated, &it.lastRead); err != nil {
			return nil, err
		}
		it.c.P2POnly = p2pInt != 0
		it.c.CreatedAt = parseTime(created)
		it.c.UpdatedAt = parseTime(updated)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	verifiedSet := s.VerifiedUserIDSet(userID)
	out := make([]Conversation, 0, len(items))
	for _, it := range items {
		c := it.c
		if c.Kind == "dm" {
			peer, err := s.dmPeerContact(c.ID, userID, online)
			if err != nil {
				continue
			}
			peer.Verified = verifiedSet[peer.ID]
			c.Peer = &peer
		} else if c.Kind == "group" {
			if members, err := s.groupMembers(c.ID, online); err == nil {
				for i := range members {
					members[i].Verified = verifiedSet[members[i].ID]
				}
				c.Members = members
			}
			if gk, err := s.WrappedGroupKeyFor(c.ID, userID); err == nil {
				c.MyGroupKey = gk
			}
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
	isPublic := s.Settings().PublicEndpoint
	verifiedSet := s.VerifiedUserIDSet(excludeUserID)
	var rows *sql.Rows
	var err error
	if isPublic {
		q := `
SELECT u.id, u.handle, u.nickname, u.bio, u.is_demo, u.public_key_jwk, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.id != ? AND u.email_verified = 1
  AND (
    u.id IN (SELECT contact_id FROM user_contacts WHERE user_id = ?)
    OR u.id IN (
      SELECT m2.user_id FROM conversation_members m1
      JOIN conversation_members m2 ON m1.conversation_id = m2.conversation_id
      WHERE m1.user_id = ? AND m2.user_id != ?
    )`
		if includeDemo {
			q += ` OR u.is_demo = 1`
		}
		q += `
  )`
		if !includeDemo {
			q += ` AND u.is_demo = 0`
		}
		q += ` ORDER BY u.is_demo DESC, u.nickname COLLATE NOCASE ASC`
		rows, err = s.db.Query(q, excludeUserID, excludeUserID, excludeUserID, excludeUserID)
	} else {
		q := `
SELECT u.id, u.handle, u.nickname, u.bio, u.is_demo, u.public_key_jwk, u.last_seen_at, p.updated_at
FROM users u
LEFT JOIN user_photos p ON p.user_id = u.id
WHERE u.id != ?`
		if !includeDemo {
			q += ` AND u.is_demo = 0`
		}
		q += ` ORDER BY u.is_demo DESC, u.nickname COLLATE NOCASE ASC`
		rows, err = s.db.Query(q, excludeUserID)
	}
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
		c.Verified = verifiedSet[c.ID]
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
