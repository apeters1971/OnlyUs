package store

import (
	"database/sql"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const MaxSocialMediaBytes = 48 << 20 // 48 MiB max for social photos/videos

var AllowedSocialReactions = []string{"❤️", "👍", "🔥", "😂", "😮", "👏"}

func ValidSocialReaction(emoji string) bool {
	for _, a := range AllowedSocialReactions {
		if a == emoji {
			return true
		}
	}
	return false
}

type SocialPage struct {
	ID            string     `json:"id"`
	OwnerID       string     `json:"ownerId"`
	OwnerName     string     `json:"ownerName"`
	OwnerHandle   string     `json:"ownerHandle"`
	OwnerHasPhoto bool       `json:"ownerHasPhoto"`
	OwnerPhotoAt  *time.Time `json:"ownerPhotoAt,omitempty"`
	Kind          string     `json:"kind"` // "personal" | "named"
	Name          string     `json:"name"`
	Handle        string     `json:"handle"`
	Bio           string     `json:"bio,omitempty"`
	CoverBG       string     `json:"coverBg"`
	PostCount     int        `json:"postCount"`
	IsMine        bool       `json:"isMine"`
	CreatedAt     time.Time  `json:"createdAt"`
}

type SocialComment struct {
	ID             string     `json:"id"`
	PostID         string     `json:"postId"`
	AuthorID       string     `json:"authorId"`
	AuthorName     string     `json:"authorName"`
	AuthorHandle   string     `json:"authorHandle"`
	AuthorHasPhoto bool       `json:"authorHasPhoto"`
	AuthorPhotoAt  *time.Time `json:"authorPhotoAt,omitempty"`
	Body           string     `json:"body"`
	IsMine         bool       `json:"isMine"`
	CreatedAt      time.Time  `json:"createdAt"`
}

type SocialPost struct {
	ID             string          `json:"id"`
	PageID         string          `json:"pageId"`
	PageName       string          `json:"pageName"`
	PageKind       string          `json:"pageKind"`
	PageCoverBG    string          `json:"pageCoverBg"`
	AuthorID       string          `json:"authorId"`
	AuthorName     string          `json:"authorName"`
	AuthorHandle   string          `json:"authorHandle"`
	AuthorHasPhoto bool            `json:"authorHasPhoto"`
	AuthorPhotoAt  *time.Time      `json:"authorPhotoAt,omitempty"`
	Kind           string          `json:"kind"` // "article" | "image" | "video"
	Title          string          `json:"title,omitempty"`
	Body           string          `json:"body,omitempty"`
	MediaURL       string          `json:"mediaUrl,omitempty"`
	MediaMIME      string          `json:"mediaMime,omitempty"`
	MediaSize      int64           `json:"mediaSize,omitempty"`
	Reactions      []Reaction      `json:"reactions"`
	Comments       []SocialComment `json:"comments"`
	IsMine         bool            `json:"isMine"`
	CreatedAt      time.Time       `json:"createdAt"`
}

type CreateSocialPageInput struct {
	OwnerID string
	Kind    string // "personal" | "named"
	Name    string
	Bio     string
	CoverBG string
}

func (s *Store) CreateSocialPage(in CreateSocialPageInput) (SocialPage, error) {
	owner, err := s.UserByID(in.OwnerID)
	if err != nil {
		return SocialPage{}, err
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind != "named" {
		kind = "personal"
	}
	// Each user gets one personal page (idempotent if already exists)
	if kind == "personal" {
		var existingID string
		if err := s.db.QueryRow(`SELECT id FROM social_pages WHERE owner_id=? AND kind='personal' LIMIT 1`, in.OwnerID).Scan(&existingID); err == nil && existingID != "" {
			return s.GetSocialPage(existingID, in.OwnerID)
		}
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		if kind == "personal" {
			name = owner.Nickname
		} else {
			return SocialPage{}, fmt.Errorf("page name is required")
		}
	}
	if len(name) > 80 {
		name = name[:80]
	}
	bio := strings.TrimSpace(in.Bio)
	if len(bio) > 400 {
		bio = bio[:400]
	}
	bg := strings.ToLower(strings.TrimSpace(in.CoverBG))
	switch bg {
	case "ocean", "sunset", "emerald", "midnight", "rose", "gold":
	default:
		bg = "ocean"
	}
	handle := owner.Handle
	if kind == "named" {
		handle = slugifyPageHandle(name)
	}
	id := newID()
	_, err = s.db.Exec(`
INSERT INTO social_pages(id, owner_id, kind, name, handle, bio, cover_bg, created_at)
VALUES(?,?,?,?,?,?,?,?)`,
		id, in.OwnerID, kind, name, handle, bio, bg, fmtTime(now()),
	)
	if err != nil {
		return SocialPage{}, err
	}
	return s.GetSocialPage(id, in.OwnerID)
}

func slugifyPageHandle(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if r == ' ' || r == '-' || r == '_' {
			if b.Len() > 0 {
				b.WriteByte('-')
			}
		}
		if b.Len() >= 28 {
			break
		}
	}
	s := strings.Trim(b.String(), "-")
	if s == "" {
		return "page"
	}
	return s
}

func (s *Store) GetSocialPage(id, viewerID string) (SocialPage, error) {
	row := s.db.QueryRow(`
SELECT sp.id, sp.owner_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), p.updated_at,
       sp.kind, sp.name, sp.handle, sp.bio, sp.cover_bg,
       (SELECT COUNT(1) FROM social_posts WHERE page_id = sp.id),
       sp.created_at
FROM social_pages sp
LEFT JOIN users u ON u.id = sp.owner_id
LEFT JOIN user_photos p ON p.user_id = sp.owner_id
WHERE sp.id=?`, id)
	pg, err := scanSocialPage(row, viewerID)
	if err == sql.ErrNoRows {
		return SocialPage{}, ErrNotFound
	}
	return pg, err
}

func (s *Store) ListSocialPages(viewerID string) ([]SocialPage, error) {
	rows, err := s.db.Query(`
SELECT sp.id, sp.owner_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), p.updated_at,
       sp.kind, sp.name, sp.handle, sp.bio, sp.cover_bg,
       (SELECT COUNT(1) FROM social_posts WHERE page_id = sp.id),
       sp.created_at
FROM social_pages sp
LEFT JOIN users u ON u.id = sp.owner_id
LEFT JOIN user_photos p ON p.user_id = sp.owner_id
ORDER BY
  CASE WHEN sp.owner_id = ? THEN 0 ELSE 1 END ASC,
  CASE WHEN sp.kind = 'personal' THEN 0 ELSE 1 END ASC,
  sp.created_at DESC
LIMIT 100`, viewerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SocialPage{}
	for rows.Next() {
		pg, err := scanSocialPage(rows, viewerID)
		if err != nil {
			return nil, err
		}
		out = append(out, pg)
	}
	return out, rows.Err()
}

func (s *Store) DeleteSocialPage(pageID, userID string) error {
	var ownerID string
	err := s.db.QueryRow(`SELECT owner_id FROM social_pages WHERE id=?`, pageID).Scan(&ownerID)
	if err == sql.ErrNoRows {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if ownerID != userID {
		return ErrForbidden
	}
	// Clean up any post media files before cascading delete
	rows, _ := s.db.Query(`SELECT media_file FROM social_posts WHERE page_id=? AND media_file != ''`, pageID)
	if rows != nil {
		for rows.Next() {
			var mf string
			if rows.Scan(&mf) == nil && mf != "" {
				_ = os.Remove(filepath.Join(s.mediaDir, mf))
			}
		}
		rows.Close()
	}
	_, err = s.db.Exec(`DELETE FROM social_pages WHERE id=?`, pageID)
	return err
}

func (s *Store) CreateSocialPost(pageID, authorID, kind, title, body, mediaMIME string, mediaReader io.Reader) (SocialPost, error) {
	var ownerID string
	err := s.db.QueryRow(`SELECT owner_id FROM social_pages WHERE id=?`, pageID).Scan(&ownerID)
	if err == sql.ErrNoRows {
		return SocialPost{}, ErrNotFound
	}
	if err != nil {
		return SocialPost{}, err
	}
	if ownerID != authorID {
		return SocialPost{}, fmt.Errorf("%w: only the page owner can post to this page", ErrForbidden)
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	switch kind {
	case "article", "image", "video":
	default:
		kind = "article"
	}
	title = strings.TrimSpace(title)
	if len(title) > 160 {
		title = title[:160]
	}
	body = strings.TrimSpace(body)
	if len(body) > 5000 {
		body = body[:5000]
	}

	var mediaFile string
	var mediaSize int64
	if kind == "image" || kind == "video" {
		if mediaReader == nil {
			return SocialPost{}, fmt.Errorf("media file is required for %s posts", kind)
		}
		mediaFile = "social-" + newID()
		fullPath := filepath.Join(s.mediaDir, mediaFile)
		f, err := os.Create(fullPath)
		if err != nil {
			return SocialPost{}, err
		}
		n, copyErr := io.Copy(f, io.LimitReader(mediaReader, MaxSocialMediaBytes+1))
		closeErr := f.Close()
		if copyErr != nil {
			_ = os.Remove(fullPath)
			return SocialPost{}, copyErr
		}
		if closeErr != nil {
			_ = os.Remove(fullPath)
			return SocialPost{}, closeErr
		}
		if n == 0 || n > MaxSocialMediaBytes {
			_ = os.Remove(fullPath)
			return SocialPost{}, fmt.Errorf("media file size must be between 1 byte and 48 MiB")
		}
		mediaSize = n
	} else if title == "" && body == "" {
		return SocialPost{}, fmt.Errorf("article title or text is required")
	}

	id := newID()
	_, err = s.db.Exec(`
INSERT INTO social_posts(id, page_id, author_id, kind, title, body, media_file, media_mime, media_size, created_at)
VALUES(?,?,?,?,?,?,?,?,?,?)`,
		id, pageID, authorID, kind, title, body, mediaFile, strings.TrimSpace(mediaMIME), mediaSize, fmtTime(now()),
	)
	if err != nil {
		if mediaFile != "" {
			_ = os.Remove(filepath.Join(s.mediaDir, mediaFile))
		}
		return SocialPost{}, err
	}
	return s.GetSocialPost(id, authorID)
}

func (s *Store) GetSocialPost(postID, viewerID string) (SocialPost, error) {
	row := s.db.QueryRow(`
SELECT po.id, po.page_id, COALESCE(pg.name, ''), COALESCE(pg.kind, 'personal'), COALESCE(pg.cover_bg, 'ocean'),
       po.author_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), ph.updated_at,
       po.kind, po.title, po.body, po.media_file, po.media_mime, po.media_size, po.created_at
FROM social_posts po
LEFT JOIN social_pages pg ON pg.id = po.page_id
LEFT JOIN users u ON u.id = po.author_id
LEFT JOIN user_photos ph ON ph.user_id = po.author_id
WHERE po.id=?`, postID)
	post, err := scanSocialPost(row, viewerID)
	if err == sql.ErrNoRows {
		return SocialPost{}, ErrNotFound
	}
	if err != nil {
		return SocialPost{}, err
	}
	list, err := s.hydrateSocialPosts([]SocialPost{post}, viewerID)
	if err != nil {
		return SocialPost{}, err
	}
	return list[0], nil
}

func (s *Store) ListSocialFeed(pageID, viewerID string, limit int) ([]SocialPost, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if strings.TrimSpace(pageID) != "" {
		rows, err = s.db.Query(`
SELECT po.id, po.page_id, COALESCE(pg.name, ''), COALESCE(pg.kind, 'personal'), COALESCE(pg.cover_bg, 'ocean'),
       po.author_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), ph.updated_at,
       po.kind, po.title, po.body, po.media_file, po.media_mime, po.media_size, po.created_at
FROM social_posts po
LEFT JOIN social_pages pg ON pg.id = po.page_id
LEFT JOIN users u ON u.id = po.author_id
LEFT JOIN user_photos ph ON ph.user_id = po.author_id
WHERE po.page_id=?
ORDER BY po.created_at DESC
LIMIT ?`, pageID, limit)
	} else {
		rows, err = s.db.Query(`
SELECT po.id, po.page_id, COALESCE(pg.name, ''), COALESCE(pg.kind, 'personal'), COALESCE(pg.cover_bg, 'ocean'),
       po.author_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), ph.updated_at,
       po.kind, po.title, po.body, po.media_file, po.media_mime, po.media_size, po.created_at
FROM social_posts po
LEFT JOIN social_pages pg ON pg.id = po.page_id
LEFT JOIN users u ON u.id = po.author_id
LEFT JOIN user_photos ph ON ph.user_id = po.author_id
ORDER BY po.created_at DESC
LIMIT ?`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SocialPost{}
	for rows.Next() {
		post, err := scanSocialPost(rows, viewerID)
		if err != nil {
			return nil, err
		}
		out = append(out, post)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return s.hydrateSocialPosts(out, viewerID)
}

func (s *Store) SocialPostMediaPath(postID string) (string, string, error) {
	var mf, mime string
	err := s.db.QueryRow(`SELECT media_file, media_mime FROM social_posts WHERE id=?`, postID).Scan(&mf, &mime)
	if err == sql.ErrNoRows || mf == "" {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	if strings.ContainsAny(mf, `/\..`) {
		return "", "", ErrNotFound
	}
	full := filepath.Join(s.mediaDir, mf)
	if _, err := os.Stat(full); err != nil {
		return "", "", ErrNotFound
	}
	return full, mime, nil
}

func (s *Store) DeleteSocialPost(postID, userID string) error {
	var authorID, mediaFile string
	err := s.db.QueryRow(`SELECT author_id, media_file FROM social_posts WHERE id=?`, postID).Scan(&authorID, &mediaFile)
	if err == sql.ErrNoRows {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if authorID != userID {
		return ErrForbidden
	}
	if _, err := s.db.Exec(`DELETE FROM social_posts WHERE id=?`, postID); err != nil {
		return err
	}
	if mediaFile != "" {
		_ = os.Remove(filepath.Join(s.mediaDir, mediaFile))
	}
	return nil
}

func (s *Store) ToggleSocialReaction(postID, userID, emoji string) (SocialPost, error) {
	if !ValidSocialReaction(emoji) {
		return SocialPost{}, fmt.Errorf("invalid reaction")
	}
	var exists int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM social_posts WHERE id=?`, postID).Scan(&exists); err != nil || exists == 0 {
		return SocialPost{}, ErrNotFound
	}
	var reacted int
	_ = s.db.QueryRow(`SELECT COUNT(1) FROM social_reactions WHERE post_id=? AND user_id=? AND emoji=?`, postID, userID, emoji).Scan(&reacted)
	if reacted > 0 {
		_, _ = s.db.Exec(`DELETE FROM social_reactions WHERE post_id=? AND user_id=? AND emoji=?`, postID, userID, emoji)
	} else {
		_, _ = s.db.Exec(`INSERT INTO social_reactions(post_id, user_id, emoji, created_at) VALUES(?,?,?,?)`, postID, userID, emoji, fmtTime(now()))
	}
	return s.GetSocialPost(postID, userID)
}

func (s *Store) AddSocialComment(postID, authorID, body string) (SocialPost, error) {
	body = strings.TrimSpace(body)
	if body == "" {
		return SocialPost{}, fmt.Errorf("comment cannot be empty")
	}
	if len(body) > 1000 {
		body = body[:1000]
	}
	var exists int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM social_posts WHERE id=?`, postID).Scan(&exists); err != nil || exists == 0 {
		return SocialPost{}, ErrNotFound
	}
	_, err := s.db.Exec(`INSERT INTO social_comments(id, post_id, author_id, body, created_at) VALUES(?,?,?,?,?)`,
		newID(), postID, authorID, body, fmtTime(now()))
	if err != nil {
		return SocialPost{}, err
	}
	return s.GetSocialPost(postID, authorID)
}

func (s *Store) DeleteSocialComment(postID, commentID, userID string) (SocialPost, error) {
	var cAuthor, pAuthor string
	err := s.db.QueryRow(`
SELECT c.author_id, p.author_id
FROM social_comments c
JOIN social_posts p ON p.id = c.post_id
WHERE c.id=? AND c.post_id=?`, commentID, postID).Scan(&cAuthor, &pAuthor)
	if err == sql.ErrNoRows {
		return SocialPost{}, ErrNotFound
	}
	if err != nil {
		return SocialPost{}, err
	}
	if userID != cAuthor && userID != pAuthor {
		return SocialPost{}, ErrForbidden
	}
	_, _ = s.db.Exec(`DELETE FROM social_comments WHERE id=?`, commentID)
	return s.GetSocialPost(postID, userID)
}

func (s *Store) hydrateSocialPosts(posts []SocialPost, viewerID string) ([]SocialPost, error) {
	if len(posts) == 0 {
		return posts, nil
	}
	ph := strings.Repeat("?,", len(posts))
	ph = ph[:len(ph)-1]
	args := make([]any, len(posts))
	for i, p := range posts {
		args[i] = p.ID
	}

	// Reactions
	rRows, err := s.db.Query(`SELECT post_id, user_id, emoji FROM social_reactions WHERE post_id IN (`+ph+`) ORDER BY created_at`, args...)
	if err != nil {
		return nil, err
	}
	type rk struct{ postID, emoji string }
	counts := map[rk]int{}
	mine := map[rk]bool{}
	order := []rk{}
	seen := map[rk]bool{}
	for rRows.Next() {
		var pid, uid, emoji string
		if rRows.Scan(&pid, &uid, &emoji) == nil {
			k := rk{pid, emoji}
			if !seen[k] {
				seen[k] = true
				order = append(order, k)
			}
			counts[k]++
			if uid == viewerID {
				mine[k] = true
			}
		}
	}
	rRows.Close()
	rByPost := map[string][]Reaction{}
	for _, k := range order {
		rByPost[k.postID] = append(rByPost[k.postID], Reaction{Emoji: k.emoji, Count: counts[k], Mine: mine[k]})
	}

	// Comments
	cRows, err := s.db.Query(`
SELECT c.id, c.post_id, c.author_id, COALESCE(u.nickname, ''), COALESCE(u.handle, ''), p.updated_at, c.body, c.created_at
FROM social_comments c
LEFT JOIN users u ON u.id = c.author_id
LEFT JOIN user_photos p ON p.user_id = c.author_id
WHERE c.post_id IN (`+ph+`)
ORDER BY c.created_at ASC`, args...)
	if err != nil {
		return nil, err
	}
	cByPost := map[string][]SocialComment{}
	for cRows.Next() {
		var cm SocialComment
		var photoAt sql.NullString
		var created string
		if cRows.Scan(&cm.ID, &cm.PostID, &cm.AuthorID, &cm.AuthorName, &cm.AuthorHandle, &photoAt, &cm.Body, &created) == nil {
			if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
				if t := parseTime(photoAt.String); !t.IsZero() {
					cm.AuthorHasPhoto = true
					cm.AuthorPhotoAt = &t
				}
			}
			cm.CreatedAt = parseTime(created)
			cm.IsMine = viewerID != "" && cm.AuthorID == viewerID
			cByPost[cm.PostID] = append(cByPost[cm.PostID], cm)
		}
	}
	cRows.Close()

	for i := range posts {
		if rs := rByPost[posts[i].ID]; rs != nil {
			posts[i].Reactions = rs
		} else {
			posts[i].Reactions = []Reaction{}
		}
		if cs := cByPost[posts[i].ID]; cs != nil {
			posts[i].Comments = cs
		} else {
			posts[i].Comments = []SocialComment{}
		}
	}
	return posts, nil
}

func scanSocialPage(rs rowScanner, viewerID string) (SocialPage, error) {
	var pg SocialPage
	var photoAt sql.NullString
	var created string
	if err := rs.Scan(
		&pg.ID, &pg.OwnerID, &pg.OwnerName, &pg.OwnerHandle, &photoAt,
		&pg.Kind, &pg.Name, &pg.Handle, &pg.Bio, &pg.CoverBG, &pg.PostCount, &created,
	); err != nil {
		return SocialPage{}, err
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		if t := parseTime(photoAt.String); !t.IsZero() {
			pg.OwnerHasPhoto = true
			pg.OwnerPhotoAt = &t
		}
	}
	pg.CreatedAt = parseTime(created)
	pg.IsMine = viewerID != "" && pg.OwnerID == viewerID
	return pg, nil
}

func scanSocialPost(rs rowScanner, viewerID string) (SocialPost, error) {
	var po SocialPost
	var photoAt sql.NullString
	var mediaFile, created string
	if err := rs.Scan(
		&po.ID, &po.PageID, &po.PageName, &po.PageKind, &po.PageCoverBG,
		&po.AuthorID, &po.AuthorName, &po.AuthorHandle, &photoAt,
		&po.Kind, &po.Title, &po.Body, &mediaFile, &po.MediaMIME, &po.MediaSize, &created,
	); err != nil {
		return SocialPost{}, err
	}
	if photoAt.Valid && strings.TrimSpace(photoAt.String) != "" {
		if t := parseTime(photoAt.String); !t.IsZero() {
			po.AuthorHasPhoto = true
			po.AuthorPhotoAt = &t
		}
	}
	if mediaFile != "" {
		po.MediaURL = "/api/social/posts/" + po.ID + "/media"
	}
	po.CreatedAt = parseTime(created)
	po.IsMine = viewerID != "" && po.AuthorID == viewerID
	po.Reactions = []Reaction{}
	po.Comments = []SocialComment{}
	return po, nil
}
