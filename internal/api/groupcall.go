package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/gorilla/websocket"
)

const maxGroupCallFrameBytes = 512 << 10 // 512 KiB max per video/audio frame

type groupCallParticipant struct {
	UserID   string `json:"userId"`
	Nickname string `json:"nickname"`
	Handle   string `json:"handle"`
	HasPhoto bool   `json:"hasPhoto"`
	Muted    bool   `json:"muted"`
	CamOff   bool   `json:"camOff"`
}

type activeGroupCallInfo struct {
	ConversationID string                 `json:"conversationId"`
	Kind           string                 `json:"kind"` // "audio" | "video"
	Mode           string                 `json:"mode"` // "controller"
	StartedAt      time.Time              `json:"startedAt"`
	ActiveCount    int                    `json:"activeCount"`
	Participants   []groupCallParticipant `json:"participants"`
}

type gcOutbound struct {
	msgType int
	data    []byte
}

type groupCallPeer struct {
	user      store.User
	muted     bool
	camOff    bool
	conn      *websocket.Conn
	send      chan gcOutbound
	closeOnce sync.Once
}

func (p *groupCallPeer) closeSend() {
	p.closeOnce.Do(func() { close(p.send) })
}

func (p *groupCallPeer) trySend(msgType int, data []byte) {
	select {
	case p.send <- gcOutbound{msgType: msgType, data: data}:
	default:
		// Drop frame for slow receiver rather than stalling the room.
	}
}

type groupCallRoom struct {
	convID    string
	kind      string
	startedBy string
	startedAt time.Time
	peers     map[*groupCallPeer]struct{}
}

type GroupCallHub struct {
	mu    sync.RWMutex
	rooms map[string]*groupCallRoom
}

func NewGroupCallHub() *GroupCallHub {
	return &GroupCallHub{rooms: map[string]*groupCallRoom{}}
}

func (g *GroupCallHub) snapshotRoomLocked(r *groupCallRoom) activeGroupCallInfo {
	seen := make(map[string]bool, len(r.peers))
	parts := make([]groupCallParticipant, 0, len(r.peers))
	for p := range r.peers {
		if seen[p.user.ID] {
			continue
		}
		seen[p.user.ID] = true
		parts = append(parts, groupCallParticipant{
			UserID:   p.user.ID,
			Nickname: p.user.Nickname,
			Handle:   p.user.Handle,
			HasPhoto: p.user.HasPhoto,
			Muted:    p.muted,
			CamOff:   p.camOff,
		})
	}
	return activeGroupCallInfo{
		ConversationID: r.convID,
		Kind:           r.kind,
		Mode:           "controller",
		StartedAt:      r.startedAt,
		ActiveCount:    len(parts),
		Participants:   parts,
	}
}

func (g *GroupCallHub) Join(convID, kind string, user store.User, conn *websocket.Conn) (*groupCallPeer, activeGroupCallInfo) {
	if kind != "video" {
		kind = "audio"
	}
	peer := &groupCallPeer{
		user:   user,
		camOff: kind != "video",
		conn:   conn,
		send:   make(chan gcOutbound, 64),
	}

	g.mu.Lock()
	room := g.rooms[convID]
	if room == nil {
		room = &groupCallRoom{
			convID:    convID,
			kind:      kind,
			startedBy: user.ID,
			startedAt: time.Now().UTC(),
			peers:     map[*groupCallPeer]struct{}{},
		}
		g.rooms[convID] = room
	} else if kind == "video" && room.kind == "audio" {
		// Upgrade audio room to video if someone joins with video
		room.kind = "video"
	}
	room.peers[peer] = struct{}{}
	info := g.snapshotRoomLocked(room)
	targets := make([]*groupCallPeer, 0, len(room.peers))
	for p := range room.peers {
		targets = append(targets, p)
	}
	g.mu.Unlock()

	go peer.writeLoop()
	broadcastRoomJSON(targets, "roomState", info)
	return peer, info
}

func (g *GroupCallHub) Leave(convID string, peer *groupCallPeer) (info activeGroupCallInfo, ended bool, startedBy, kind string, durationSec int) {
	g.mu.Lock()
	room := g.rooms[convID]
	if room == nil {
		g.mu.Unlock()
		peer.closeSend()
		return activeGroupCallInfo{ConversationID: convID, Mode: "controller", Participants: []groupCallParticipant{}}, false, "", "audio", 0
	}
	delete(room.peers, peer)
	startedBy = room.startedBy
	kind = room.kind
	if len(room.peers) == 0 {
		durationSec = int(time.Since(room.startedAt).Seconds())
		delete(g.rooms, convID)
		ended = true
		info = activeGroupCallInfo{
			ConversationID: convID,
			Kind:           kind,
			Mode:           "controller",
			ActiveCount:    0,
			Participants:   []groupCallParticipant{},
		}
		g.mu.Unlock()
		peer.closeSend()
		return info, true, startedBy, kind, durationSec
	}
	info = g.snapshotRoomLocked(room)
	targets := make([]*groupCallPeer, 0, len(room.peers))
	for p := range room.peers {
		targets = append(targets, p)
	}
	g.mu.Unlock()

	peer.closeSend()
	broadcastRoomJSON(targets, "roomState", info)
	return info, false, startedBy, kind, 0
}

func (g *GroupCallHub) UpdatePeerState(convID string, peer *groupCallPeer, muted, camOff bool) (activeGroupCallInfo, bool) {
	g.mu.Lock()
	room := g.rooms[convID]
	if room == nil {
		g.mu.Unlock()
		return activeGroupCallInfo{}, false
	}
	peer.muted = muted
	peer.camOff = camOff
	if !camOff && room.kind == "audio" {
		room.kind = "video"
	}
	info := g.snapshotRoomLocked(room)
	targets := make([]*groupCallPeer, 0, len(room.peers))
	for p := range room.peers {
		targets = append(targets, p)
	}
	g.mu.Unlock()

	broadcastRoomJSON(targets, "roomState", info)
	return info, true
}

// RelayMedia stamps the authenticated sender ID onto an incoming binary media frame
// and routes it through the Go controller to every other participant in the room.
//
// Incoming wire format:  [1B mediaKind (1=audio, 2=video)] [payload...]
// Outgoing wire format:  [1B mediaKind] [1B senderIDLen] [senderID bytes] [payload...]
func (g *GroupCallHub) RelayMedia(convID string, sender *groupCallPeer, raw []byte) {
	if len(raw) < 2 || len(raw) > maxGroupCallFrameBytes {
		return
	}
	mediaKind := raw[0]
	if mediaKind != 1 && mediaKind != 2 {
		return
	}
	uid := sender.user.ID
	if len(uid) == 0 || len(uid) > 255 {
		return
	}

	framed := make([]byte, 2+len(uid)+len(raw)-1)
	framed[0] = mediaKind
	framed[1] = byte(len(uid))
	copy(framed[2:], uid)
	copy(framed[2+len(uid):], raw[1:])

	g.mu.RLock()
	room := g.rooms[convID]
	if room == nil {
		g.mu.RUnlock()
		return
	}
	for p := range room.peers {
		if p == sender {
			continue
		}
		p.trySend(websocket.BinaryMessage, framed)
	}
	g.mu.RUnlock()
}

func (g *GroupCallHub) ActiveForConversations(convIDs []string) []activeGroupCallInfo {
	set := make(map[string]bool, len(convIDs))
	for _, id := range convIDs {
		set[id] = true
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	out := make([]activeGroupCallInfo, 0)
	for id, room := range g.rooms {
		if set[id] && len(room.peers) > 0 {
			out = append(out, g.snapshotRoomLocked(room))
		}
	}
	return out
}

func broadcastRoomJSON(peers []*groupCallPeer, typ string, data any) {
	raw, err := json.Marshal(hub.Envelope{Type: typ, Data: data})
	if err != nil {
		return
	}
	for _, p := range peers {
		p.trySend(websocket.TextMessage, raw)
	}
}

func (p *groupCallPeer) writeLoop() {
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case msg, ok := <-p.send:
			if !ok {
				_ = p.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			_ = p.conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
			if err := p.conn.WriteMessage(msg.msgType, msg.data); err != nil {
				_ = p.conn.Close()
				return
			}
		case <-ticker.C:
			_ = p.conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
			if err := p.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				_ = p.conn.Close()
				return
			}
		}
	}
}

func (s *Server) notifyGroupCallState(convID string, info activeGroupCallInfo) {
	members, err := s.Store.ConversationMemberIDs(convID)
	if err != nil {
		return
	}
	s.Hub.SendToUsers(members, hub.Envelope{
		Type: "groupCallState",
		Data: info,
	})
}

func (s *Server) handleGroupCallWS(w http.ResponseWriter, r *http.Request) {
	user, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := strings.TrimSpace(r.PathValue("id"))
	if convID == "" || !s.Store.IsConversationMember(convID, user.ID) {
		writeError(w, http.StatusForbidden, "forbidden")
		return
	}
	kind := callKind(r.URL.Query().Get("kind"))

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	conn.SetReadLimit(maxGroupCallFrameBytes + 1024)
	_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		return nil
	})

	peer, info := s.GroupCalls.Join(convID, kind, user, conn)
	s.notifyGroupCallState(convID, info)

	defer func() {
		leaveInfo, ended, startedBy, roomKind, dur := s.GroupCalls.Leave(convID, peer)
		s.notifyGroupCallState(convID, leaveInfo)
		if ended && startedBy != "" {
			_, _ = s.Store.RecordCallLog(convID, startedBy, "", roomKind, "controller", "completed", dur)
		}
	}()

	for {
		msgType, raw, err := conn.ReadMessage()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		switch msgType {
		case websocket.BinaryMessage:
			s.GroupCalls.RelayMedia(convID, peer, raw)
		case websocket.TextMessage:
			var ctrl struct {
				Type string `json:"type"`
				Data struct {
					Muted  bool `json:"muted"`
					CamOff bool `json:"camOff"`
				} `json:"data"`
			}
			if err := json.Unmarshal(raw, &ctrl); err == nil && ctrl.Type == "state" {
				if upd, ok := s.GroupCalls.UpdatePeerState(convID, peer, ctrl.Data.Muted, ctrl.Data.CamOff); ok {
					s.notifyGroupCallState(convID, upd)
				}
			}
		}
	}
}

func (s *Server) handleListCalls(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	kindFilter := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("kind")))
	logs, err := s.Store.ListCallLogs(u.ID, kindFilter, 40)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	convs, _ := s.Store.ListConversationsForUser(u.ID, s.Hub.OnlineMap())
	convIDs := make([]string, 0, len(convs))
	for _, c := range convs {
		convIDs = append(convIDs, c.ID)
	}
	active := s.GroupCalls.ActiveForConversations(convIDs)
	writeJSON(w, http.StatusOK, map[string]any{
		"logs":             logs,
		"activeGroupCalls": active,
	})
}

func (s *Server) handleRecordCall(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		ConversationID string `json:"conversationId"`
		PeerID         string `json:"peerId"`
		Kind           string `json:"kind"`
		Mode           string `json:"mode"`
		Status         string `json:"status"`
		DurationSec    int    `json:"durationSec"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	logEntry, err := s.Store.RecordCallLog(
		strings.TrimSpace(req.ConversationID),
		u.ID,
		strings.TrimSpace(req.PeerID),
		req.Kind,
		req.Mode,
		req.Status,
		req.DurationSec,
	)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"log": logEntry})
}
