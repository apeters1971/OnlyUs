package hub

import (
	"encoding/json"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type Envelope struct {
	Type string `json:"type"`
	Data any    `json:"data,omitempty"`
}

type Conn struct {
	conn      *websocket.Conn
	userID    string
	send      chan []byte
	closeOnce sync.Once
}

func (c *Conn) closeSend() {
	c.closeOnce.Do(func() { close(c.send) })
}

type Hub struct {
	mu          sync.RWMutex
	users       map[string]map[*Conn]struct{}
	controllers map[*Conn]struct{}
}

func New() *Hub {
	return &Hub{
		users:       map[string]map[*Conn]struct{}{},
		controllers: map[*Conn]struct{}{},
	}
}

func (h *Hub) RegisterUser(conn *websocket.Conn, userID string) (*Conn, bool) {
	c := &Conn{conn: conn, userID: userID, send: make(chan []byte, 256)}
	h.mu.Lock()
	wasOnline := len(h.users[userID]) > 0
	if h.users[userID] == nil {
		h.users[userID] = map[*Conn]struct{}{}
	}
	h.users[userID][c] = struct{}{}
	h.mu.Unlock()
	go h.writer(c)
	return c, !wasOnline
}

func (h *Hub) UnregisterUser(c *Conn) bool {
	h.mu.Lock()
	nowOffline := false
	if set, ok := h.users[c.userID]; ok {
		delete(set, c)
		if len(set) == 0 {
			delete(h.users, c.userID)
			nowOffline = true
		}
	}
	h.mu.Unlock()
	c.closeSend()
	return nowOffline
}

func (h *Hub) RegisterController(conn *websocket.Conn) *Conn {
	c := &Conn{conn: conn, send: make(chan []byte, 256)}
	h.mu.Lock()
	h.controllers[c] = struct{}{}
	h.mu.Unlock()
	go h.writer(c)
	return c
}

func (h *Hub) UnregisterController(c *Conn) {
	h.mu.Lock()
	delete(h.controllers, c)
	h.mu.Unlock()
	c.closeSend()
}

func (h *Hub) OnlineMap() map[string]bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make(map[string]bool, len(h.users))
	for id := range h.users {
		out[id] = true
	}
	return out
}

func (h *Hub) OnlineCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.users)
}

func (h *Hub) IsOnline(userID string) bool {
	if userID == "" {
		return false
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.users[userID]) > 0
}

func (h *Hub) SendToUser(userID string, env Envelope) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.users[userID] {
		select {
		case c.send <- raw:
		default:
		}
	}
}

func (h *Hub) SendToUsers(userIDs []string, env Envelope) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, uid := range userIDs {
		for c := range h.users[uid] {
			select {
			case c.send <- raw:
			default:
			}
		}
	}
}

func (h *Hub) BroadcastControllers(env Envelope) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.controllers {
		select {
		case c.send <- raw:
		default:
		}
	}
}

func (h *Hub) BroadcastAll(env Envelope) {
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, set := range h.users {
		for c := range set {
			select {
			case c.send <- raw:
			default:
			}
		}
	}
	for c := range h.controllers {
		select {
		case c.send <- raw:
		default:
		}
	}
}

func (h *Hub) writer(c *Conn) {
	if c.conn == nil {
		return
	}
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case msg, ok := <-c.send:
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				_ = c.conn.Close()
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				_ = c.conn.Close()
				return
			}
		}
	}
}
