package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/gorilla/websocket"
)

const maxStreamFrameBytes = 768 << 10 // 768 KiB max per stream frame

type streamPeer struct {
	userID   string
	nickname string
	role     string // "host" | "viewer"
	conn     *websocket.Conn
	send     chan streamOutbound
	closed   bool
	mu       sync.Mutex
}

type streamOutbound struct {
	msgType int
	payload []byte
}

func (p *streamPeer) enqueue(msgType int, payload []byte) {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	if closed {
		return
	}
	select {
	case p.send <- streamOutbound{msgType: msgType, payload: payload}:
	default:
		// Slow viewer drops a frame rather than blocking the streamer or other viewers.
	}
}

func (p *streamPeer) close() {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		close(p.send)
	}
	p.mu.Unlock()
	_ = p.conn.Close()
}

type streamRoom struct {
	streamID       string
	hostID         string
	status         string // "planned" | "live" | "ended"
	hostMuted      bool
	hostCamOff     bool
	lastVideoFrame []byte
	peers          map[*streamPeer]bool
}

type StreamHub struct {
	mu    sync.RWMutex
	rooms map[string]*streamRoom
}

func NewStreamHub() *StreamHub {
	return &StreamHub{rooms: map[string]*streamRoom{}}
}

func (sh *StreamHub) ViewerCount(streamID string) int {
	sh.mu.RLock()
	defer sh.mu.RUnlock()
	r := sh.rooms[streamID]
	if r == nil {
		return 0
	}
	n := 0
	for p := range r.peers {
		if p.role == "viewer" {
			n++
		}
	}
	return n
}

func (sh *StreamHub) ViewerCounts() map[string]int {
	sh.mu.RLock()
	defer sh.mu.RUnlock()
	out := make(map[string]int, len(sh.rooms))
	for id, r := range sh.rooms {
		n := 0
		for p := range r.peers {
			if p.role == "viewer" {
				n++
			}
		}
		out[id] = n
	}
	return out
}

func (sh *StreamHub) Join(st store.Stream, peer *streamPeer) []byte {
	sh.mu.Lock()
	r := sh.rooms[st.ID]
	if r == nil {
		r = &streamRoom{
			streamID: st.ID,
			hostID:   st.HostID,
			status:   st.Status,
			peers:    map[*streamPeer]bool{},
		}
		sh.rooms[st.ID] = r
	} else {
		r.status = st.Status
	}
	r.peers[peer] = true
	var keyframe []byte
	if peer.role == "viewer" && len(r.lastVideoFrame) > 0 {
		keyframe = make([]byte, len(r.lastVideoFrame))
		copy(keyframe, r.lastVideoFrame)
	}
	sh.mu.Unlock()
	sh.broadcastRoomState(st.ID)
	return keyframe
}

func (sh *StreamHub) Leave(streamID string, peer *streamPeer) {
	sh.mu.Lock()
	r := sh.rooms[streamID]
	if r != nil {
		delete(r.peers, peer)
		if len(r.peers) == 0 {
			delete(sh.rooms, streamID)
		}
	}
	sh.mu.Unlock()
	sh.broadcastRoomState(streamID)
}

func (sh *StreamHub) SetStatus(streamID, status string) {
	sh.mu.Lock()
	r := sh.rooms[streamID]
	if r != nil {
		r.status = status
		if status == "ended" {
			r.lastVideoFrame = nil
		}
	}
	sh.mu.Unlock()
	sh.broadcastRoomState(streamID)
}

func (sh *StreamHub) SetHostMediaState(streamID string, muted, camOff bool) {
	sh.mu.Lock()
	r := sh.rooms[streamID]
	if r != nil {
		r.hostMuted = muted
		r.hostCamOff = camOff
		if camOff {
			r.lastVideoFrame = nil
		}
	}
	sh.mu.Unlock()
	sh.broadcastRoomState(streamID)
}

// RelayFromHost fans out a host binary frame ([1B mediaKind: 1=audio, 2=video][payload...]) to all viewers.
func (sh *StreamHub) RelayFromHost(streamID string, host *streamPeer, raw []byte) {
	if len(raw) < 2 {
		return
	}
	kind := raw[0]
	if kind != 1 && kind != 2 {
		return
	}
	frame := make([]byte, len(raw))
	copy(frame, raw)

	sh.mu.Lock()
	r := sh.rooms[streamID]
	if r == nil {
		sh.mu.Unlock()
		return
	}
	if kind == 2 {
		r.lastVideoFrame = frame
	}
	targets := make([]*streamPeer, 0, len(r.peers))
	for p := range r.peers {
		if p != host {
			targets = append(targets, p)
		}
	}
	sh.mu.Unlock()

	for _, p := range targets {
		p.enqueue(websocket.BinaryMessage, frame)
	}
}

func (sh *StreamHub) BroadcastJSON(streamID string, env map[string]any) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	sh.mu.RLock()
	r := sh.rooms[streamID]
	if r == nil {
		sh.mu.RUnlock()
		return
	}
	targets := make([]*streamPeer, 0, len(r.peers))
	for p := range r.peers {
		targets = append(targets, p)
	}
	sh.mu.RUnlock()
	for _, p := range targets {
		p.enqueue(websocket.TextMessage, raw)
	}
}

func (sh *StreamHub) CloseRoom(streamID string) {
	sh.SetStatus(streamID, "ended")
	sh.mu.Lock()
	r := sh.rooms[streamID]
	var peers []*streamPeer
	if r != nil {
		for p := range r.peers {
			peers = append(peers, p)
		}
		delete(sh.rooms, streamID)
	}
	sh.mu.Unlock()
	go func() {
		time.Sleep(150 * time.Millisecond)
		for _, p := range peers {
			p.close()
		}
	}()
}

func (sh *StreamHub) broadcastRoomState(streamID string) {
	sh.mu.RLock()
	r := sh.rooms[streamID]
	if r == nil {
		sh.mu.RUnlock()
		return
	}
	viewers := 0
	hostOnline := false
	targets := make([]*streamPeer, 0, len(r.peers))
	for p := range r.peers {
		targets = append(targets, p)
		if p.role == "viewer" {
			viewers++
		} else if p.role == "host" {
			hostOnline = true
		}
	}
	env := map[string]any{
		"type": "streamRoomState",
		"data": map[string]any{
			"streamId":    streamID,
			"status":      r.status,
			"viewerCount": viewers,
			"hostOnline":  hostOnline,
			"hostMuted":   r.hostMuted,
			"hostCamOff":  r.hostCamOff,
		},
	}
	sh.mu.RUnlock()

	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	for _, p := range targets {
		p.enqueue(websocket.TextMessage, raw)
	}
}

// --- REST Handlers ---

func (s *Server) handleListStreams(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	list, err := s.Store.ListActiveStreams(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	counts := s.Streams.ViewerCounts()
	for i := range list {
		list[i].ViewerCount = counts[list[i].ID]
	}
	writeJSON(w, http.StatusOK, map[string]any{"streams": list})
}

func (s *Server) handleCreateStream(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Title       string `json:"title"`
		Description string `json:"description"`
		Kind        string `json:"kind"`
		Mode        string `json:"mode"` // "live" | "planned"
		ScheduledAt string `json:"scheduledAt"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	var schedPtr *time.Time
	if strings.TrimSpace(in.ScheduledAt) != "" {
		t, err := time.Parse(time.RFC3339, strings.TrimSpace(in.ScheduledAt))
		if err != nil {
			t, err = time.Parse(time.RFC3339Nano, strings.TrimSpace(in.ScheduledAt))
		}
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid scheduledAt format (expected ISO-8601)")
			return
		}
		schedPtr = &t
	}
	st, err := s.Store.CreateStream(store.CreateStreamInput{
		HostID:      u.ID,
		Title:       in.Title,
		Description: in.Description,
		Kind:        in.Kind,
		Mode:        in.Mode,
		ScheduledAt: schedPtr,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	st.ViewerCount = s.Streams.ViewerCount(st.ID)
	s.broadcastStreamChange(st)
	writeJSON(w, http.StatusCreated, map[string]any{"stream": st})
}

func (s *Server) handleGoLiveStream(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	streamID := r.PathValue("id")
	st, err := s.Store.GoLiveStream(streamID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	st.ViewerCount = s.Streams.ViewerCount(st.ID)
	s.Streams.SetStatus(st.ID, "live")
	s.broadcastStreamChange(st)
	writeJSON(w, http.StatusOK, map[string]any{"stream": st})
}

func (s *Server) handleEndStream(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	streamID := r.PathValue("id")
	st, err := s.Store.EndStream(streamID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.Streams.CloseRoom(st.ID)
	s.broadcastStreamChange(st)
	writeJSON(w, http.StatusOK, map[string]any{"stream": st})
}

func (s *Server) handleDeleteStream(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	streamID := r.PathValue("id")
	if err := s.Store.DeleteStream(streamID, u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	s.Streams.CloseRoom(streamID)
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "streamRemoved",
		Data: map[string]any{"streamId": streamID},
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) broadcastStreamChange(st store.Stream) {
	pub := st
	pub.IsMine = false
	s.Hub.BroadcastAll(hub.Envelope{
		Type: "streamUpdated",
		Data: pub,
	})
}

// --- WebSocket Stream Broadcast Endpoint ---

func (s *Server) handleStreamWS(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	streamID := r.PathValue("id")
	st, err := s.Store.GetStream(streamID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if st.Status == "ended" {
		writeError(w, http.StatusGone, "stream has ended")
		return
	}

	role := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("role")))
	if role == "host" {
		if st.HostID != u.ID {
			writeError(w, http.StatusForbidden, "only the streamer can broadcast as host")
			return
		}
	} else {
		role = "viewer"
	}

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(maxStreamFrameBytes)

	peer := &streamPeer{
		userID:   u.ID,
		nickname: u.Nickname,
		role:     role,
		conn:     conn,
		send:     make(chan streamOutbound, 64),
	}

	keyframe := s.Streams.Join(st, peer)
	if len(keyframe) > 0 {
		peer.enqueue(websocket.BinaryMessage, keyframe)
	}
	// Notify global clients about updated viewer count
	st.ViewerCount = s.Streams.ViewerCount(st.ID)
	s.broadcastStreamChange(st)

	// Dedicated writer goroutine
	go func() {
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case msg, ok := <-peer.send:
				if !ok {
					return
				}
				_ = conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
				if err := conn.WriteMessage(msg.msgType, msg.payload); err != nil {
					return
				}
			case <-ticker.C:
				_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
				if err := conn.WriteMessage(websocket.PingMessage, nil); err != nil {
					return
				}
			}
		}
	}()

	defer func() {
		s.Streams.Leave(st.ID, peer)
		peer.close()
		if cur, err := s.Store.GetStream(st.ID, ""); err == nil && cur.Status != "ended" {
			cur.ViewerCount = s.Streams.ViewerCount(st.ID)
			s.broadcastStreamChange(cur)
		}
	}()

	_ = conn.SetReadDeadline(time.Now().Add(70 * time.Second))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(70 * time.Second))
		return nil
	})

	for {
		mt, raw, err := conn.ReadMessage()
		if err != nil {
			break
		}
		_ = conn.SetReadDeadline(time.Now().Add(70 * time.Second))
		if mt == websocket.BinaryMessage {
			if role == "host" {
				s.Streams.RelayFromHost(st.ID, peer, raw)
			}
			continue
		}
		if mt == websocket.TextMessage {
			var env struct {
				Type string          `json:"type"`
				Data json.RawMessage `json:"data"`
			}
			if err := json.Unmarshal(raw, &env); err != nil {
				continue
			}
			switch env.Type {
			case "hostState":
				if role != "host" {
					continue
				}
				var stIn struct {
					Muted  bool `json:"muted"`
					CamOff bool `json:"camOff"`
				}
				if err := json.Unmarshal(env.Data, &stIn); err == nil {
					s.Streams.SetHostMediaState(st.ID, stIn.Muted, stIn.CamOff)
				}
			case "chat":
				var cIn struct {
					Text string `json:"text"`
				}
				if err := json.Unmarshal(env.Data, &cIn); err == nil {
					txt := strings.TrimSpace(cIn.Text)
					if txt != "" {
						if len(txt) > 300 {
							txt = txt[:300]
						}
						s.Streams.BroadcastJSON(st.ID, map[string]any{
							"type": "streamChat",
							"data": map[string]any{
								"streamId": st.ID,
								"userId":   u.ID,
								"nickname": u.Nickname,
								"text":     txt,
								"isHost":   role == "host",
								"at":       time.Now().UTC().Format(time.RFC3339),
							},
						})
					}
				}
			case "react":
				var rIn struct {
					Emoji string `json:"emoji"`
				}
				if err := json.Unmarshal(env.Data, &rIn); err == nil && rIn.Emoji != "" {
					s.Streams.BroadcastJSON(st.ID, map[string]any{
						"type": "streamReact",
						"data": map[string]any{
							"streamId": st.ID,
							"userId":   u.ID,
							"nickname": u.Nickname,
							"emoji":    rIn.Emoji,
						},
					})
				}
			}
		}
	}
}
