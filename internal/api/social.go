package api

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func (s *Server) handleListSocialPages(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	pages, err := s.Store.ListSocialPages(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pages": pages})
}

func (s *Server) handleCreateSocialPage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Kind    string `json:"kind"` // "personal" | "named"
		Name    string `json:"name"`
		Bio     string `json:"bio"`
		CoverBG string `json:"coverBg"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	pg, err := s.Store.CreateSocialPage(store.CreateSocialPageInput{
		OwnerID: u.ID,
		Kind:    in.Kind,
		Name:    in.Name,
		Bio:     in.Bio,
		CoverBG: in.CoverBG,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "page", "pageId": pg.ID}})
	writeJSON(w, http.StatusCreated, map[string]any{"page": pg})
}

func (s *Server) handleDeleteSocialPage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	pageID := r.PathValue("id")
	if err := s.Store.DeleteSocialPage(pageID, u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "pageDeleted", "pageId": pageID}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListSocialFeed(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	pageID := strings.TrimSpace(r.URL.Query().Get("pageId"))
	posts, err := s.Store.ListSocialFeed(pageID, u.ID, 60)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"posts": posts})
}

func (s *Server) handleCreateSocialPost(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	pageID := r.PathValue("id")
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxSocialMediaBytes+256<<10)

	var kind, title, body, mediaMIME string
	var mediaReader io.Reader
	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart form")
			return
		}
		kind = strings.TrimSpace(r.FormValue("kind"))
		title = strings.TrimSpace(r.FormValue("title"))
		body = strings.TrimSpace(r.FormValue("body"))
		file, hdr, ferr := r.FormFile("file")
		if ferr == nil {
			defer file.Close()
			head := make([]byte, 512)
			n, _ := io.ReadFull(file, head)
			head = head[:n]
			mediaMIME = inferStatusMime(hdr.Header.Get("Content-Type"), hdr.Filename, head)
			if kind == "" {
				if strings.HasPrefix(mediaMIME, "video/") {
					kind = "video"
				} else if strings.HasPrefix(mediaMIME, "image/") {
					kind = "image"
				}
			}
			mediaReader = io.MultiReader(bytes.NewReader(head), file)
		}
		if kind == "" {
			kind = "article"
		}
	} else {
		var in struct {
			Kind  string `json:"kind"`
			Title string `json:"title"`
			Body  string `json:"body"`
		}
		if err := readJSON(r, &in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request")
			return
		}
		kind = in.Kind
		if kind == "" {
			kind = "article"
		}
		title = in.Title
		body = in.Body
	}

	post, err := s.Store.CreateSocialPost(pageID, u.ID, kind, title, body, mediaMIME, mediaReader)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "post", "pageId": pageID, "postId": post.ID}})
	writeJSON(w, http.StatusCreated, map[string]any{"post": post})
}

func (s *Server) handleGetSocialPostMedia(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	fullPath, mime, err := s.Store.SocialPostMediaPath(r.PathValue("id"))
	if err != nil {
		writeStoreError(w, err)
		return
	}
	f, err := os.Open(fullPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if mime != "" {
		w.Header().Set("Content-Type", mime)
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	// Wrap *os.File in plainReadSeeker so http.ServeContent supports full HTTP Range streaming
	// without hitting macOS Seatbelt sendfile(2) truncation.
	http.ServeContent(w, r, st.Name(), st.ModTime(), plainReadSeeker{f})
}

func (s *Server) handleDeleteSocialPost(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	postID := r.PathValue("id")
	if err := s.Store.DeleteSocialPost(postID, u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "postDeleted", "postId": postID}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleReactSocialPost(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Emoji string `json:"emoji"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	post, err := s.Store.ToggleSocialReaction(r.PathValue("id"), u.ID, in.Emoji)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "reaction", "postId": post.ID}})
	writeJSON(w, http.StatusOK, map[string]any{"post": post})
}

func (s *Server) handleAddSocialComment(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Body string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	post, err := s.Store.AddSocialComment(r.PathValue("id"), u.ID, in.Body)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "comment", "postId": post.ID}})
	writeJSON(w, http.StatusCreated, map[string]any{"post": post})
}

func (s *Server) handleDeleteSocialComment(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	post, err := s.Store.DeleteSocialComment(r.PathValue("id"), r.PathValue("commentId"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{Type: "socialUpdated", Data: map[string]any{"kind": "commentDeleted", "postId": post.ID}})
	writeJSON(w, http.StatusOK, map[string]any{"post": post})
}
