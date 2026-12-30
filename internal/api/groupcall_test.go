package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/gorilla/websocket"
)

func TestGroupCallControllerRelayAndCallLogs(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "groupcall-test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret"}, nil, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	registerUser := func(nick, email string) (*http.Client, store.User) {
		jar, _ := cookiejar.New(nil)
		c := &http.Client{Jar: jar}
		_, pub, _ := demo.GenerateKeyPair()
		body, _ := json.Marshal(map[string]any{
			"nickname":     nick,
			"email":        email,
			"password":     "pass1234",
			"publicKeyJwk": pub,
		})
		res, err := c.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(body))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("register %s failed: err=%v status=%v", nick, err, res)
		}
		var out struct {
			User store.User `json:"user"`
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatalf("decode user: %v", err)
		}
		res.Body.Close()
		return c, out.User
	}

	alice, aliceUser := registerUser("Alice", "alice@call.test")
	bob, bobUser := registerUser("Bob", "bob@call.test")
	mallory, _ := registerUser("Mallory", "mallory@call.test")

	// Alice creates a group with Bob
	grpReq, _ := json.Marshal(map[string]any{
		"title": "Core Team",
		"members": []map[string]any{
			{"userId": bobUser.ID},
		},
	})
	res, err := alice.Post(ts.URL+"/api/conversations/group", "application/json", bytes.NewReader(grpReq))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create group failed: err=%v res=%v", err, res)
	}
	var grpResp struct {
		Conversation struct {
			ID string `json:"id"`
		} `json:"conversation"`
	}
	if err := json.NewDecoder(res.Body).Decode(&grpResp); err != nil {
		t.Fatalf("decode group: %v", err)
	}
	res.Body.Close()
	groupID := grpResp.Conversation.ID

	dialGroupCall := func(client *http.Client, convID, kind string) (*websocket.Conn, *http.Response, error) {
		u, _ := url.Parse(ts.URL)
		wsURL := "ws://" + u.Host + "/ws/group-call/" + convID + "?kind=" + kind
		hdr := http.Header{}
		for _, ck := range client.Jar.Cookies(u) {
			hdr.Add("Cookie", ck.Name+"="+ck.Value)
		}
		return websocket.DefaultDialer.Dial(wsURL, hdr)
	}

	// 1. Non-member Mallory must be rejected with 403 Forbidden
	if conn, resp, err := dialGroupCall(mallory, groupID, "audio"); err == nil {
		conn.Close()
		t.Fatalf("expected non-member to be rejected")
	} else if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-member, got resp=%v err=%v", resp, err)
	}

	// 2. Alice joins controller-routed group audio call
	aliceWS, _, err := dialGroupCall(alice, groupID, "audio")
	if err != nil {
		t.Fatalf("alice dial group call: %v", err)
	}
	defer aliceWS.Close()

	// Read initial roomState for Alice
	aliceWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	mt, raw, err := aliceWS.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		t.Fatalf("expected initial roomState text frame, got mt=%d err=%v", mt, err)
	}
	if !strings.Contains(string(raw), `"type":"roomState"`) || !strings.Contains(string(raw), `"mode":"controller"`) {
		t.Fatalf("unexpected roomState: %s", string(raw))
	}

	// 3. Bob joins the same room — GET /api/calls should report activeGroupCalls with 2 participants
	bobWS, _, err := dialGroupCall(bob, groupID, "video")
	if err != nil {
		t.Fatalf("bob dial group call: %v", err)
	}
	// Drain Bob's initial roomState and Alice's updated roomState
	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, rawBob, err := bobWS.ReadMessage(); err != nil || !strings.Contains(string(rawBob), `"activeCount":2`) {
		t.Fatalf("bob expected activeCount=2 roomState, got %q err=%v", string(rawBob), err)
	}
	aliceWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, rawAlice2, err := aliceWS.ReadMessage(); err != nil || !strings.Contains(string(rawAlice2), `"activeCount":2`) {
		t.Fatalf("alice expected activeCount=2 roomState, got %q err=%v", string(rawAlice2), err)
	}

	// Check GET /api/calls shows active group room
	callsRes, err := alice.Get(ts.URL + "/api/calls")
	if err != nil || callsRes.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/calls failed: %v", err)
	}
	var callsData struct {
		Logs             []store.CallLog      `json:"logs"`
		ActiveGroupCalls []activeGroupCallInfo `json:"activeGroupCalls"`
	}
	json.NewDecoder(callsRes.Body).Decode(&callsData)
	callsRes.Body.Close()
	if len(callsData.ActiveGroupCalls) != 1 || callsData.ActiveGroupCalls[0].ActiveCount != 2 {
		t.Fatalf("expected 1 active group call with 2 members, got %+v", callsData.ActiveGroupCalls)
	}

	// 4. Alice sends a binary E2EE audio frame ([1B kind=1][payload]) -> Controller relays to Bob stamped with Alice's ID
	payload := []byte("0123456789ab_encrypted_pcm_payload")
	frame := append([]byte{1}, payload...)
	if err := aliceWS.WriteMessage(websocket.BinaryMessage, frame); err != nil {
		t.Fatalf("alice write binary frame: %v", err)
	}

	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	mt, relayed, err := bobWS.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage {
		t.Fatalf("bob expected relayed binary frame, got mt=%d err=%v", mt, err)
	}
	if len(relayed) < 3 || relayed[0] != 1 {
		t.Fatalf("invalid relayed header: %v", relayed)
	}
	senderLen := int(relayed[1])
	gotSender := string(relayed[2 : 2+senderLen])
	gotPayload := relayed[2+senderLen:]
	if gotSender != aliceUser.ID {
		t.Fatalf("expected stamped sender %s, got %s", aliceUser.ID, gotSender)
	}
	if !bytes.Equal(gotPayload, payload) {
		t.Fatalf("payload mismatch: got %q want %q", gotPayload, payload)
	}

	// 5. Both leave -> room closes & controller automatically records a group call log!
	bobWS.Close()
	aliceWS.Close()
	time.Sleep(150 * time.Millisecond)

	// 6. Record a 1:1 P2P audio call log via POST /api/calls
	p2pLogReq, _ := json.Marshal(map[string]any{
		"peerId":      bobUser.ID,
		"kind":        "audio",
		"mode":        "p2p",
		"status":      "completed",
		"durationSec": 42,
	})
	postRes, err := alice.Post(ts.URL+"/api/calls", "application/json", bytes.NewReader(p2pLogReq))
	if err != nil || postRes.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/calls failed: err=%v res=%v", err, postRes)
	}
	postRes.Body.Close()

	// Verify GET /api/calls returns both the controller group call log and the 1:1 P2P log
	callsRes2, err := alice.Get(ts.URL + "/api/calls")
	if err != nil {
		t.Fatalf("GET /api/calls after close: %v", err)
	}
	var callsData2 struct {
		Logs             []store.CallLog      `json:"logs"`
		ActiveGroupCalls []activeGroupCallInfo `json:"activeGroupCalls"`
	}
	json.NewDecoder(callsRes2.Body).Decode(&callsData2)
	callsRes2.Body.Close()
	if len(callsData2.ActiveGroupCalls) != 0 {
		t.Fatalf("expected 0 active group calls after close, got %d", len(callsData2.ActiveGroupCalls))
	}
	var sawP2P, sawCtrl bool
	for _, l := range callsData2.Logs {
		if l.Mode == "p2p" && l.DurationSec == 42 {
			sawP2P = true
		}
		if l.Mode == "controller" && l.ConversationID == groupID {
			sawCtrl = true
		}
	}
	if !sawP2P || !sawCtrl {
		t.Fatalf("expected both p2p and controller logs, got %+v", callsData2.Logs)
	}
}
