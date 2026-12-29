package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/gorilla/websocket"
)

func (s *Server) handleClientWS(w http.ResponseWriter, r *http.Request) {
	user, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	c, becameOnline := s.Hub.RegisterUser(conn, user.ID)
	_ = s.Store.TouchLastSeen(user.ID)
	if becameOnline {
		s.broadcastPresence(user.ID, true)
	}
	defer func() {
		nowOffline := s.Hub.UnregisterUser(c)
		if nowOffline {
			_ = s.Store.TouchLastSeen(user.ID)
			if peer := s.clearCall(user.ID); peer != "" {
				s.Hub.SendToUser(peer, hub.Envelope{
					Type: "callHangup",
					Data: map[string]any{"from": user.ID, "nickname": user.Nickname},
				})
			}
			s.broadcastPresence(user.ID, false)
		}
	}()
	s.readClientLoop(conn, user)
}

func (s *Server) handleControllerWS(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	c := s.Hub.RegisterController(conn)
	defer func() {
		s.Hub.UnregisterController(c)
		_ = conn.Close()
	}()
	conn.SetReadLimit(1 << 16)
	_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		return nil
	})
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			return
		}
	}
}

func (s *Server) broadcastPresence(userID string, online bool) {
	ts := time.Now().UTC()
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "presence",
		Data: map[string]any{
			"userId":      userID,
			"online":      online,
			"lastSeenAt":  ts,
			"onlineCount": s.Hub.OnlineCount(),
		},
	})
}

func (s *Server) readClientLoop(conn *websocket.Conn, user store.User) {
	defer conn.Close()
	conn.SetReadLimit(1 << 18) // 256 KiB for SDP/ICE signaling
	_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		return nil
	})
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			return
		}
		s.handleClientSignal(user, raw)
	}
}

func (s *Server) handleClientSignal(user store.User, raw []byte) {
	var msg struct {
		Type string `json:"type"`
		Data struct {
			To             string          `json:"to"`
			ConversationID string          `json:"conversationId"`
			Kind           string          `json:"kind"`
			Active         bool            `json:"active"`
			SDP            json.RawMessage `json:"sdp"`
			Candidate      json.RawMessage `json:"candidate"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil || msg.Type == "" {
		return
	}

	// 1. WebRTC Direct P2P DataChannel signaling (bypasses controller once established!)
	switch msg.Type {
	case "p2pOffer", "p2pAnswer", "p2pIce", "p2pPing":
		to := strings.TrimSpace(msg.Data.To)
		if to == "" || to == user.ID || !s.Hub.IsOnline(to) {
			return
		}
		payload := map[string]any{
			"from":           user.ID,
			"conversationId": msg.Data.ConversationID,
		}
		if len(msg.Data.SDP) > 0 {
			payload["sdp"] = json.RawMessage(msg.Data.SDP)
		}
		if len(msg.Data.Candidate) > 0 {
			payload["candidate"] = json.RawMessage(msg.Data.Candidate)
		}
		s.Hub.SendToUser(to, hub.Envelope{Type: msg.Type, Data: payload})
		return

	// 2. Typing indicator fallback when P2P DataChannel isn't open
	case "typing":
		convID := strings.TrimSpace(msg.Data.ConversationID)
		if convID == "" || !s.Store.IsConversationMember(convID, user.ID) {
			return
		}
		members, err := s.Store.ConversationMemberIDs(convID)
		if err != nil {
			return
		}
		for _, mid := range members {
			if mid == user.ID {
				continue
			}
			s.Hub.SendToUser(mid, hub.Envelope{
				Type: "typing",
				Data: map[string]any{
					"conversationId": convID,
					"userId":         user.ID,
					"active":         msg.Data.Active,
				},
			})
		}
		return
	}

	// 3. WebRTC 1:1 Audio / Video Call signaling
	if strings.HasPrefix(msg.Type, "call") {
		s.handleCallSignal(user, msg.Type, msg.Data.To, msg.Data.Kind, msg.Data.SDP, msg.Data.Candidate)
	}
}

func callKind(kind string) string {
	if kind == "video" {
		return "video"
	}
	return "audio"
}

func isCallSignal(typ string) bool {
	switch typ {
	case "callInvite", "callAnswer", "callIce", "callDecline", "callHangup", "callBusy", "callCancel":
		return true
	default:
		return false
	}
}

func (s *Server) setCall(a, b string) {
	if a == "" || b == "" || a == b {
		return
	}
	s.callMu.Lock()
	defer s.callMu.Unlock()
	s.calls[a] = b
	s.calls[b] = a
}

func (s *Server) callPeer(id string) string {
	s.callMu.Lock()
	defer s.callMu.Unlock()
	return s.calls[id]
}

func (s *Server) clearCall(id string) string {
	s.callMu.Lock()
	defer s.callMu.Unlock()
	peer := s.calls[id]
	delete(s.calls, id)
	delete(s.calls, peer)
	return peer
}

func (s *Server) handleCallSignal(user store.User, typ, to, kind string, sdp, cand json.RawMessage) {
	if !isCallSignal(typ) || to == "" || to == user.ID {
		return
	}
	if typ == "callInvite" {
		if !s.Hub.IsOnline(to) {
			s.Hub.SendToUser(user.ID, hub.Envelope{Type: "callBusy", Data: map[string]any{"from": to, "reason": "offline"}})
			return
		}
		if other := s.callPeer(to); other != "" && other != user.ID {
			s.Hub.SendToUser(user.ID, hub.Envelope{Type: "callBusy", Data: map[string]any{"from": to, "reason": "busy"}})
			return
		}
		s.setCall(user.ID, to)
	}
	if typ == "callHangup" || typ == "callDecline" || typ == "callBusy" || typ == "callCancel" {
		s.clearCall(user.ID)
	}
	payload := map[string]any{
		"from":     user.ID,
		"nickname": user.Nickname,
		"kind":     callKind(kind),
	}
	if len(sdp) > 0 {
		payload["sdp"] = json.RawMessage(sdp)
	}
	if len(cand) > 0 {
		payload["candidate"] = json.RawMessage(cand)
	}
	s.Hub.SendToUser(to, hub.Envelope{Type: typ, Data: payload})
}
