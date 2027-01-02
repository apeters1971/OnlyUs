package api

import (
	"net/http"
	"strings"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func (s *Server) handleCreateGroup(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		ID      string                 `json:"id"`
		Title   string                 `json:"title"`
		P2POnly bool                   `json:"p2pOnly"`
		Members []store.MemberKeyInput `json:"members"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if s.Store.Settings().PublicEndpoint {
		for _, m := range in.Members {
			if m.UserID == "" || m.UserID == u.ID {
				continue
			}
			if !s.Store.AreContactsOrShared(u.ID, m.UserID) {
				writeError(w, http.StatusForbidden, "all group members must be accepted contacts on a public endpoint")
				return
			}
		}
	}
	online := s.Hub.OnlineMap()
	conv, err := s.Store.CreateGroup(in.ID, u.ID, in.Title, in.P2POnly, in.Members, online)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	// Notify every group member with their own wrapped group key view!
	members, _ := s.Store.ConversationMemberIDs(conv.ID)
	for _, mid := range members {
		if mid == u.ID {
			continue
		}
		if view, err := s.Store.GetConversationForUser(conv.ID, mid, online); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "conversationUpdated", Data: view})
		}
	}
	s.notifyControllerStats()
	writeJSON(w, http.StatusCreated, map[string]any{"conversation": conv})
}

func (s *Server) handleUpdateConversation(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	var in struct {
		Title   *string `json:"title"`
		P2POnly *bool   `json:"p2pOnly"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	online := s.Hub.OnlineMap()
	conv, err := s.Store.UpdateConversationSettings(convID, u.ID, in.Title, in.P2POnly, online)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if view, err := s.Store.GetConversationForUser(convID, mid, online); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "conversationUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv})
}

func (s *Server) handleAddGroupMembers(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	var in struct {
		Members []store.MemberKeyInput `json:"members"`
	}
	if err := readJSON(r, &in); err != nil || len(in.Members) == 0 {
		writeError(w, http.StatusBadRequest, "members are required")
		return
	}
	if s.Store.Settings().PublicEndpoint {
		for _, m := range in.Members {
			if m.UserID == "" || m.UserID == u.ID {
				continue
			}
			if !s.Store.AreContactsOrShared(u.ID, m.UserID) {
				writeError(w, http.StatusForbidden, "added members must be accepted contacts on a public endpoint")
				return
			}
		}
	}
	online := s.Hub.OnlineMap()
	conv, _, err := s.Store.AddGroupMembers(convID, u.ID, in.Members, online)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if view, err := s.Store.GetConversationForUser(convID, mid, online); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "conversationUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv})
}

func (s *Server) handleRemoveGroupMember(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	targetID := r.PathValue("userId")
	prevMembers, _ := s.Store.ConversationMemberIDs(convID)
	if err := s.Store.RemoveGroupMember(convID, u.ID, targetID); err != nil {
		writeStoreError(w, err)
		return
	}
	online := s.Hub.OnlineMap()
	for _, mid := range prevMembers {
		if mid == targetID {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "conversationRemoved", Data: map[string]string{"conversationId": convID}})
			continue
		}
		if view, err := s.Store.GetConversationForUser(convID, mid, online); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "conversationUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMessageReceipt(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var in struct {
		Status string `json:"status"` // "delivered" | "seen"
		Via    string `json:"via"`    // "p2p" | "relay"
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = "delivered"
	}
	rec, err := s.Store.UpdateMessageReceipt(convID, msgID, u.ID, status, in.Via)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if rec.UserID != "" {
		s.broadcastReceipt(convID, msgID, rec)
	}
	writeJSON(w, http.StatusOK, map[string]any{"receipt": rec})
}

func (s *Server) broadcastReceipt(convID, msgID string, rec store.MessageReceipt) {
	members, _ := s.Store.ConversationMemberIDs(convID)
	env := hub.Envelope{
		Type: "messageReceipt",
		Data: map[string]any{
			"conversationId": convID,
			"messageId":      msgID,
			"receipt":        rec,
		},
	}
	for _, mid := range members {
		s.Hub.SendToUser(mid, env)
	}
}
