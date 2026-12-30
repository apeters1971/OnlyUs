package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

type statusUserGroup struct {
	User        store.Contact      `json:"user"`
	Statuses    []store.StatusItem `json:"statuses"`
	HasUnviewed bool               `json:"hasUnviewed"`
	LatestAt    time.Time          `json:"latestAt"`
}

func (s *Server) handleListStatuses(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	items, err := s.Store.ListActiveStatuses(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	contacts, _ := s.Store.ListContacts(u.ID, s.Store.Settings().DemoEnabled, s.Hub.OnlineMap())
	contactByID := make(map[string]store.Contact, len(contacts))
	for _, c := range contacts {
		contactByID[c.ID] = c
	}

	myStatuses := make([]store.StatusItem, 0)
	byUser := make(map[string]*statusUserGroup)
	for _, it := range items {
		if it.UserID == u.ID {
			myStatuses = append(myStatuses, it)
			continue
		}
		grp, ok := byUser[it.UserID]
		if !ok {
			author, found := contactByID[it.UserID]
			if !found {
				if usr, uerr := s.Store.UserByID(it.UserID); uerr == nil {
					author = store.Contact{
						ID:             usr.ID,
						Handle:         usr.Handle,
						Nickname:       usr.Nickname,
						Bio:            usr.Bio,
						IsDemo:         usr.IsDemo,
						HasPhoto:       usr.HasPhoto,
						PhotoUpdatedAt: usr.PhotoUpdatedAt,
						Online:         s.Hub.IsOnline(usr.ID),
						LastSeenAt:     usr.LastSeenAt,
					}
				} else {
					continue
				}
			}
			grp = &statusUserGroup{User: author}
			byUser[it.UserID] = grp
		}
		grp.Statuses = append(grp.Statuses, it)
		if !it.Viewed {
			grp.HasUnviewed = true
		}
		if it.CreatedAt.After(grp.LatestAt) {
			grp.LatestAt = it.CreatedAt
		}
	}

	groups := make([]statusUserGroup, 0, len(byUser))
	for _, g := range byUser {
		groups = append(groups, *g)
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].HasUnviewed != groups[j].HasUnviewed {
			return groups[i].HasUnviewed
		}
		return groups[i].LatestAt.After(groups[j].LatestAt)
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"myStatuses": myStatuses,
		"groups":     groups,
		"myCount":    len(myStatuses),
		"maxPerUser": store.MaxActiveStatusesPerUser,
		"ttlHours":   int(store.StatusTTL / time.Hour),
	})
}

func inferStatusMime(declared, filename string, head []byte) string {
	m := strings.ToLower(strings.TrimSpace(strings.Split(declared, ";")[0]))
	if m != "" && m != "application/octet-stream" {
		return m
	}
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".ogv", ".ogg":
		return "video/ogg"
	}
	if len(head) > 0 {
		return http.DetectContentType(head)
	}
	return m
}

func (s *Server) handleCreateStatus(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	ct := strings.ToLower(r.Header.Get("Content-Type"))
	var kind, text, bg, mediaMime string
	var mediaReader io.Reader

	if strings.HasPrefix(ct, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, store.MaxStatusMediaBytes+1<<20)
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid status upload (max 32 MiB)")
			return
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		kind = strings.ToLower(strings.TrimSpace(r.FormValue("kind")))
		text = r.FormValue("text")
		bg = r.FormValue("bg")

		file, hdr, ferr := r.FormFile("file")
		if ferr == nil && file != nil {
			defer file.Close()
			head := make([]byte, 512)
			n, _ := io.ReadFull(file, head)
			head = head[:n]
			mediaMime = inferStatusMime(hdr.Header.Get("Content-Type"), hdr.Filename, head)
			if kind == "" {
				if strings.HasPrefix(mediaMime, "video/") {
					kind = "video"
				} else if strings.HasPrefix(mediaMime, "image/") {
					kind = "image"
				}
			}
			mediaReader = io.MultiReader(bytes.NewReader(head), file)
		} else if kind == "" {
			kind = "text"
		}
	} else {
		var req struct {
			Kind string `json:"kind"`
			Text string `json:"text"`
			BG   string `json:"bg"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return
		}
		kind = strings.ToLower(strings.TrimSpace(req.Kind))
		if kind == "" {
			kind = "text"
		}
		text = req.Text
		bg = req.BG
	}

	item, err := s.Store.CreateStatus(u.ID, kind, text, bg, mediaMime, mediaReader)
	if err != nil {
		if errors.Is(err, store.ErrStatusLimitReached) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.Hub.BroadcastAll(hub.Envelope{
		Type: "statusUpdated",
		Data: map[string]any{"userId": u.ID, "statusId": item.ID},
	})
	writeJSON(w, http.StatusCreated, map[string]any{"status": item})
}

type plainReadSeeker struct {
	io.ReadSeeker
}

func (s *Server) handleGetStatusMedia(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil && !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	filePath, mime, err := s.Store.GetStatusMedia(r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(filePath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if mime != "" {
		w.Header().Set("Content-Type", mime)
	}
	w.Header().Set("Cache-Control", "private, max-age=3600")
	// Wrap in plainReadSeeker so HTTP Range video streaming works cleanly everywhere without sendfile restrictions.
	http.ServeContent(w, r, info.Name(), info.ModTime(), plainReadSeeker{f})
}

func (s *Server) handleViewStatus(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	statusID := r.PathValue("id")
	ownerID, err := s.Store.MarkStatusViewed(statusID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if ownerID != "" && ownerID != u.ID {
		s.Hub.SendToUser(ownerID, hub.Envelope{
			Type: "statusViewed",
			Data: map[string]any{"statusId": statusID, "viewerId": u.ID},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDeleteStatus(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	statusID := r.PathValue("id")
	if err := s.Store.DeleteStatus(statusID, u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "statusUpdated",
		Data: map[string]any{"userId": u.ID, "statusId": statusID, "deleted": true},
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
