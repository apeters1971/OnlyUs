package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/apeters/mapp/internal/store"
)

func (s *Server) handleListChatBackups(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	list, err := s.Store.ListChatBackups(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"backups": list})
}

func (s *Server) handleUploadChatBackup(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxChatBackupBytes+64<<10)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read backup archive")
		return
	}

	// Validate encrypted envelope structure so plaintext is never stored on the controller.
	var env struct {
		Format string `json:"format"`
		Label  string `json:"label"`
		Stats  struct {
			Conversations int `json:"conversations"`
			Messages      int `json:"messages"`
		} `json:"stats"`
		BiometricSignOff struct {
			Verified    bool   `json:"verified"`
			DeviceLabel string `json:"deviceLabel"`
		} `json:"biometricSignOff"`
		Cipher struct {
			Name string `json:"name"`
			IV   string `json:"iv"`
			CT   string `json:"ct"`
		} `json:"cipher"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		writeError(w, http.StatusBadRequest, "invalid encrypted backup JSON")
		return
	}
	if env.Format != "onlyus-encrypted-backup" || env.Cipher.CT == "" || env.Cipher.IV == "" {
		writeError(w, http.StatusBadRequest, "only client-side encrypted OnlyUs backup archives are accepted")
		return
	}
	label := strings.TrimSpace(env.Label)
	if label == "" {
		label = strings.TrimSpace(r.Header.Get("X-Backup-Label"))
	}

	meta, err := s.Store.SaveChatBackup(
		u.ID,
		label,
		env.Stats.Conversations,
		env.Stats.Messages,
		env.BiometricSignOff.Verified,
		env.BiometricSignOff.DeviceLabel,
		raw,
	)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"backup": meta})
}

func (s *Server) handleDownloadChatBackup(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	meta, data, err := s.Store.ReadChatBackup(r.PathValue("id"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", `attachment; filename="onlyus-backup-`+meta.ID+`.onlyus-backup"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handleDeleteChatBackup(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.Store.DeleteChatBackup(r.PathValue("id"), u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
