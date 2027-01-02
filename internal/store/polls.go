package store

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

const MaxPollOptions = 12

type ClosePollInput struct {
	FinalOptions []int
	Comment      string
	CommentCT    string
	CommentIV    string
}

type PollVoter struct {
	UserID   string `json:"userId"`
	Nickname string `json:"nickname"`
}

type PollVoteSummary struct {
	OptionIdx int         `json:"optionIdx"`
	Count     int         `json:"count"`
	Mine      bool        `json:"mine"`
	Voters    []PollVoter `json:"voters,omitempty"`
}

// VotePoll toggles or updates a member's vote on a poll message.
// If allowMultiple is false, any previous vote by this user on another option is replaced;
// clicking the already-selected option removes the vote.
func (s *Store) VotePoll(convID, msgID, userID string, optionIdx int, allowMultiple bool) (Message, error) {
	if optionIdx < 0 || optionIdx >= MaxPollOptions {
		return Message{}, fmt.Errorf("invalid poll option")
	}
	if !s.IsConversationMember(convID, userID) {
		return Message{}, ErrForbidden
	}

	var cID, kind string
	var deleted int
	err := s.db.QueryRow(`SELECT conversation_id, kind, deleted FROM messages WHERE id=?`, msgID).Scan(&cID, &kind, &deleted)
	if err == sql.ErrNoRows || cID != convID {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	if deleted == 1 || kind != "poll" {
		return Message{}, fmt.Errorf("message is not an active poll")
	}

	var closed int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM poll_closures WHERE message_id=?`, msgID).Scan(&closed)
	if closed > 0 {
		return Message{}, fmt.Errorf("poll is closed")
	}

	var alreadyVoted int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM poll_votes WHERE message_id=? AND user_id=? AND option_idx=?`,
		msgID, userID, optionIdx).Scan(&alreadyVoted)

	tx, err := s.db.Begin()
	if err != nil {
		return Message{}, err
	}
	defer tx.Rollback()

	if alreadyVoted > 0 {
		if _, err := tx.Exec(`DELETE FROM poll_votes WHERE message_id=? AND user_id=? AND option_idx=?`,
			msgID, userID, optionIdx); err != nil {
			return Message{}, err
		}
	} else {
		if !allowMultiple {
			if _, err := tx.Exec(`DELETE FROM poll_votes WHERE message_id=? AND user_id=?`, msgID, userID); err != nil {
				return Message{}, err
			}
		}
		if _, err := tx.Exec(`INSERT INTO poll_votes(message_id, user_id, option_idx, created_at) VALUES(?,?,?,?)`,
			msgID, userID, optionIdx, fmtTime(now())); err != nil {
			return Message{}, err
		}
	}

	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	return s.GetMessage(msgID, userID)
}

// ClosePoll locks a poll so no further votes can be cast.
// Allowed for the poll's creator or any group admin.
func (s *Store) ClosePoll(convID, msgID, userID string) (Message, error) {
	return s.ClosePollWithResult(convID, msgID, userID, ClosePollInput{})
}

// ClosePollWithResult locks a poll and optionally records one or more final winning options
// plus an optional closing comment (plaintext or E2EE ciphertext).
// Allowed for the poll's creator or any group admin.
func (s *Store) ClosePollWithResult(convID, msgID, userID string, in ClosePollInput) (Message, error) {
	if !s.IsConversationMember(convID, userID) {
		return Message{}, ErrForbidden
	}
	var cID, senderID, kind string
	var deleted int
	err := s.db.QueryRow(`SELECT conversation_id, sender_id, kind, deleted FROM messages WHERE id=?`, msgID).
		Scan(&cID, &senderID, &kind, &deleted)
	if err == sql.ErrNoRows || cID != convID {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	if deleted == 1 || kind != "poll" {
		return Message{}, fmt.Errorf("message is not an active poll")
	}

	if senderID != userID {
		var role string
		_ = s.db.QueryRow(`SELECT role FROM conversation_members WHERE conversation_id=? AND user_id=?`, convID, userID).Scan(&role)
		if role != "admin" {
			return Message{}, ErrForbidden
		}
	}

	// Sanitize, deduplicate & sort final result option indices
	seen := make(map[int]bool, len(in.FinalOptions))
	cleanFinal := make([]int, 0, len(in.FinalOptions))
	for _, idx := range in.FinalOptions {
		if idx < 0 || idx >= MaxPollOptions {
			return Message{}, fmt.Errorf("invalid final poll option index")
		}
		if !seen[idx] {
			seen[idx] = true
			cleanFinal = append(cleanFinal, idx)
		}
	}
	sort.Ints(cleanFinal)
	finalJSONBytes, _ := json.Marshal(cleanFinal)

	comment := strings.TrimSpace(in.Comment)
	if len(comment) > 1000 {
		comment = comment[:1000]
	}
	commentCT := strings.TrimSpace(in.CommentCT)
	commentIV := strings.TrimSpace(in.CommentIV)
	if len(commentCT) > 8192 {
		return Message{}, fmt.Errorf("encrypted closing comment is too large")
	}

	_, err = s.db.Exec(`
INSERT INTO poll_closures(message_id, closed_by, closed_at, final_options_json, close_comment, close_comment_ct, close_comment_iv)
VALUES(?,?,?,?,?,?,?)
ON CONFLICT(message_id) DO NOTHING`,
		msgID, userID, fmtTime(now()), string(finalJSONBytes), comment, commentCT, commentIV)
	if err != nil {
		return Message{}, err
	}
	return s.GetMessage(msgID, userID)
}

func (s *Store) attachPolls(list []Message, viewerID string) ([]Message, error) {
	if len(list) == 0 {
		return list, nil
	}
	pollIDs := make([]any, 0)
	indexByID := make(map[string]int)
	for i := range list {
		if list[i].Kind == "poll" && !list[i].Deleted {
			pollIDs = append(pollIDs, list[i].ID)
			indexByID[list[i].ID] = i
		}
	}
	if len(pollIDs) == 0 {
		return list, nil
	}

	ph := strings.Repeat("?,", len(pollIDs))
	ph = ph[:len(ph)-1]

	// 1. Load closures (including final options + optional closing comment)
	cRows, err := s.db.Query(`
SELECT message_id, closed_by, COALESCE(final_options_json, '[]'), COALESCE(close_comment, ''), COALESCE(close_comment_ct, ''), COALESCE(close_comment_iv, '')
FROM poll_closures WHERE message_id IN (`+ph+`)`, pollIDs...)
	if err != nil {
		return nil, err
	}
	for cRows.Next() {
		var mid, closedBy, finalJSON, comment, commentCT, commentIV string
		if err := cRows.Scan(&mid, &closedBy, &finalJSON, &comment, &commentCT, &commentIV); err == nil {
			if idx, ok := indexByID[mid]; ok {
				list[idx].PollClosed = true
				list[idx].PollClosedBy = closedBy
				list[idx].PollCloseComment = comment
				list[idx].PollCloseCommentCT = commentCT
				list[idx].PollCloseCommentIV = commentIV
				var finals []int
				if err := json.Unmarshal([]byte(finalJSON), &finals); err == nil && len(finals) > 0 {
					list[idx].PollFinalOptions = finals
				}
			}
		}
	}
	cRows.Close()

	// 2. Load votes grouped per message & option index
	vRows, err := s.db.Query(`
SELECT pv.message_id, pv.option_idx, pv.user_id, COALESCE(u.nickname, '')
FROM poll_votes pv
LEFT JOIN users u ON u.id = pv.user_id
WHERE pv.message_id IN (`+ph+`)
ORDER BY pv.option_idx ASC, pv.created_at ASC`, pollIDs...)
	if err != nil {
		return nil, err
	}
	defer vRows.Close()

	byMsgOpt := make(map[string]map[int]*PollVoteSummary)
	for vRows.Next() {
		var mid, uid, nick string
		var optIdx int
		if err := vRows.Scan(&mid, &optIdx, &uid, &nick); err != nil {
			return nil, err
		}
		mMap := byMsgOpt[mid]
		if mMap == nil {
			mMap = make(map[int]*PollVoteSummary)
			byMsgOpt[mid] = mMap
		}
		sum := mMap[optIdx]
		if sum == nil {
			sum = &PollVoteSummary{OptionIdx: optIdx}
			mMap[optIdx] = sum
		}
		sum.Count++
		if uid == viewerID {
			sum.Mine = true
		}
		sum.Voters = append(sum.Voters, PollVoter{UserID: uid, Nickname: nick})
	}

	for mid, mMap := range byMsgOpt {
		idx, ok := indexByID[mid]
		if !ok {
			continue
		}
		out := make([]PollVoteSummary, 0, len(mMap))
		for opt := 0; opt < MaxPollOptions; opt++ {
			if sum, exists := mMap[opt]; exists {
				out = append(out, *sum)
			}
		}
		list[idx].PollVotes = out
	}

	return list, nil
}

// ListConversationPolls returns all non-deleted poll messages in a conversation (newest first),
// regardless of how many regular chat messages have scrolled past the 200-message window.
func (s *Store) ListConversationPolls(convID, viewerID string) ([]Message, error) {
	if !s.IsConversationMember(convID, viewerID) {
		return nil, ErrForbidden
	}
	rows, err := s.db.Query(`
SELECT m.id, m.conversation_id, m.sender_id, COALESCE(u.nickname, ''), m.e2ee, m.iv, m.ciphertext,
       m.kind, m.media_id, m.media_iv, m.media_mime, m.media_size,
       m.media_max_views, m.media_views_used, m.media_ttl, m.media_expires_at, m.media_gone,
       m.reply_to, m.edited_at, m.deleted, m.created_at
FROM messages m
LEFT JOIN users u ON u.id = m.sender_id
WHERE m.conversation_id=? AND m.kind='poll' AND m.deleted=0
ORDER BY m.created_at DESC
LIMIT 200`, convID)
	if err != nil {
		return nil, err
	}
	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	return s.attachPolls(out, viewerID)
}
