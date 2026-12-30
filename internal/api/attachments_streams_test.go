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

func TestEphemeralAttachmentViewLimitsAndTTLDestruction(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "ephemeral-att.db"))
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
			t.Fatalf("register %s failed: err=%v res=%v", nick, err, res)
		}
		var out struct {
			User store.User `json:"user"`
		}
		json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		return c, out.User
	}

	alice, _ := registerUser("Alice", "alice@ephem.test")
	bob, bobUser := registerUser("Bob", "bob@ephem.test")

	// Open DM between Alice and Bob
	dmReq, _ := json.Marshal(map[string]any{"peerId": bobUser.ID})
	dmRes, err := alice.Post(ts.URL+"/api/conversations/dm", "application/json", bytes.NewReader(dmReq))
	if err != nil || dmRes.StatusCode != http.StatusOK {
		t.Fatalf("open dm: err=%v res=%v", err, dmRes)
	}
	var dmOut struct {
		Conversation struct {
			ID string `json:"id"`
		} `json:"conversation"`
	}
	json.NewDecoder(dmRes.Body).Decode(&dmOut)
	dmRes.Body.Close()
	convID := dmOut.Conversation.ID

	uploadMedia := func(c *http.Client, data []byte) string {
		res, err := c.Post(ts.URL+"/api/conversations/"+convID+"/media", "application/octet-stream", bytes.NewReader(data))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("upload media: err=%v res=%v", err, res)
		}
		var out struct {
			MediaID string `json:"mediaId"`
		}
		json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		return out.MediaID
	}

	postMediaMsg := func(mediaID string, maxViews int, ttl, expiresAt string) store.Message {
		body, _ := json.Marshal(map[string]any{
			"kind":           "image",
			"iv":             "iv-test",
			"ciphertext":     "ct-test",
			"mediaId":        mediaID,
			"mediaIv":        "miv-test",
			"mediaMime":      "image/png",
			"mediaSize":      16,
			"mediaMaxViews":  maxViews,
			"mediaTtl":       ttl,
			"mediaExpiresAt": expiresAt,
		})
		res, err := alice.Post(ts.URL+"/api/conversations/"+convID+"/messages", "application/json", bytes.NewReader(body))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("post msg: err=%v res=%v", err, res)
		}
		var out struct {
			Message store.Message `json:"message"`
		}
		json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		return out.Message
	}

	// 1. Test 1-View Attachment -> destroyed after 1 view by recipient!
	m1MediaID := uploadMedia(alice, []byte("secret-one-view-blob"))
	m1 := postMediaMsg(m1MediaID, 1, "", "")
	if m1.MediaMaxViews != 1 || m1.MediaGone {
		t.Fatalf("unexpected m1 policy: %+v", m1)
	}
	// Blob downloadable before view
	getBefore, _ := bob.Get(ts.URL + "/api/conversations/" + convID + "/media/" + m1MediaID)
	if getBefore.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 before view, got %d", getBefore.StatusCode)
	}
	getBefore.Body.Close()

	// Sender viewing does NOT consume recipient view
	vSelf, _ := alice.Post(ts.URL+"/api/conversations/"+convID+"/messages/"+m1.ID+"/view", "application/json", nil)
	var vSelfOut struct{ Message store.Message }
	json.NewDecoder(vSelf.Body).Decode(&vSelfOut)
	vSelf.Body.Close()
	if vSelfOut.Message.MediaGone || vSelfOut.Message.MediaViewsUsed != 0 {
		t.Fatalf("sender view should not consume view: %+v", vSelfOut.Message)
	}

	// Bob consumes view #1 -> attachment must be permanently destroyed from DB & disk!
	v1, _ := bob.Post(ts.URL+"/api/conversations/"+convID+"/messages/"+m1.ID+"/view", "application/json", nil)
	var v1Out struct{ Message store.Message }
	json.NewDecoder(v1.Body).Decode(&v1Out)
	v1.Body.Close()
	if !v1Out.Message.MediaGone || v1Out.Message.MediaID != "" || v1Out.Message.MediaViewsUsed != 1 {
		t.Fatalf("expected m1 to be gone after 1 view, got %+v", v1Out.Message)
	}
	getAfter, _ := bob.Get(ts.URL + "/api/conversations/" + convID + "/media/" + m1MediaID)
	if getAfter.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after 1-view destruction, got %d", getAfter.StatusCode)
	}
	getAfter.Body.Close()

	// 2. Test 3-View Attachment -> survives 2 views, destroyed on 3rd view!
	m3MediaID := uploadMedia(alice, []byte("secret-three-view-blob"))
	m3 := postMediaMsg(m3MediaID, 3, "1w", "")
	if m3.MediaMaxViews != 3 || m3.MediaTTL != "1w" || m3.MediaExpiresAt == nil {
		t.Fatalf("unexpected m3 policy: %+v", m3)
	}
	for i := 1; i <= 3; i++ {
		vr, _ := bob.Post(ts.URL+"/api/conversations/"+convID+"/messages/"+m3.ID+"/view", "application/json", nil)
		var out struct{ Message store.Message }
		json.NewDecoder(vr.Body).Decode(&out)
		vr.Body.Close()
		wantGone := i == 3
		if out.Message.MediaGone != wantGone || out.Message.MediaViewsUsed != i {
			t.Fatalf("view %d: got gone=%v used=%d want gone=%v", i, out.Message.MediaGone, out.Message.MediaViewsUsed, wantGone)
		}
	}
	getM3After, _ := bob.Get(ts.URL + "/api/conversations/" + convID + "/media/" + m3MediaID)
	if getM3After.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after 3-view destruction, got %d", getM3After.StatusCode)
	}
	getM3After.Body.Close()

	// 3. Test TTL Expiry Destruction -> expired attachment is purged on ListMessages & Media fetch!
	mExpMediaID := uploadMedia(alice, []byte("expiring-blob"))
	past := time.Now().UTC().Add(-2 * time.Minute).Format(time.RFC3339Nano)
	mExp := postMediaMsg(mExpMediaID, 0, "1d", past)

	listRes, _ := bob.Get(ts.URL + "/api/conversations/" + convID + "/messages")
	var listOut struct {
		Messages []store.Message `json:"messages"`
	}
	json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()

	foundExp := false
	for _, m := range listOut.Messages {
		if m.ID == mExp.ID {
			foundExp = true
			if !m.MediaGone || m.MediaID != "" {
				t.Fatalf("expected expired message to be permanently destroyed, got %+v", m)
			}
		}
	}
	if !foundExp {
		t.Fatalf("expired message not found in list")
	}
	getExp, _ := bob.Get(ts.URL + "/api/conversations/" + convID + "/media/" + mExpMediaID)
	if getExp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for expired blob, got %d", getExp.StatusCode)
	}
	getExp.Body.Close()
}

func TestStreamsPlannedGoLiveBroadcastAndJoin(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "streams-test.db"))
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

	registerUser := func(nick, email string) *http.Client {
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
			t.Fatalf("register %s failed: err=%v res=%v", nick, err, res)
		}
		res.Body.Close()
		return c
	}

	alice := registerUser("Alice", "alice@stream.test")
	bob := registerUser("Bob", "bob@stream.test")
	charlie := registerUser("Charlie", "charlie@stream.test")

	// 1. Alice creates a Planned stream
	sched := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	createReq, _ := json.Marshal(map[string]any{
		"title":       "Evening Acoustic Set",
		"description": "Live from the studio",
		"kind":        "video",
		"mode":        "planned",
		"scheduledAt": sched,
	})
	res, err := alice.Post(ts.URL+"/api/streams", "application/json", bytes.NewReader(createReq))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create planned stream: err=%v res=%v", err, res)
	}
	var created struct {
		Stream store.Stream `json:"stream"`
	}
	json.NewDecoder(res.Body).Decode(&created)
	res.Body.Close()
	if created.Stream.Status != "planned" || created.Stream.ScheduledAt == nil {
		t.Fatalf("expected planned stream, got %+v", created.Stream)
	}
	streamID := created.Stream.ID

	// 2. Bob sees the planned stream in GET /api/streams
	listRes, _ := bob.Get(ts.URL + "/api/streams")
	var listOut struct {
		Streams []store.Stream `json:"streams"`
	}
	json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()
	if len(listOut.Streams) != 1 || listOut.Streams[0].ID != streamID || listOut.Streams[0].Status != "planned" {
		t.Fatalf("bob should see planned stream, got %+v", listOut.Streams)
	}

	// 3. Non-host Bob cannot push Go Live (403)
	bobGoLive, _ := bob.Post(ts.URL+"/api/streams/"+streamID+"/go-live", "application/json", nil)
	if bobGoLive.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-host go-live, got %d", bobGoLive.StatusCode)
	}
	bobGoLive.Body.Close()

	dialStream := func(c *http.Client, role string) (*websocket.Conn, error) {
		u, _ := url.Parse(ts.URL)
		wsURL := "ws://" + u.Host + "/ws/streams/" + streamID + "?role=" + role
		hdr := http.Header{}
		for _, ck := range c.Jar.Cookies(u) {
			hdr.Add("Cookie", ck.Name+"="+ck.Value)
		}
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
		return conn, err
	}

	// 4. Bob joins waiting room as viewer, then Alice hits Go Live!
	bobWS, err := dialStream(bob, "viewer")
	if err != nil {
		t.Fatalf("bob dial stream: %v", err)
	}
	defer bobWS.Close()
	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, msg, err := bobWS.ReadMessage(); err != nil || !strings.Contains(string(msg), `"status":"planned"`) {
		t.Fatalf("bob expected planned room state, got %q err=%v", string(msg), err)
	}

	goLiveRes, err := alice.Post(ts.URL+"/api/streams/"+streamID+"/go-live", "application/json", nil)
	if err != nil || goLiveRes.StatusCode != http.StatusOK {
		t.Fatalf("alice go-live failed: err=%v res=%v", err, goLiveRes)
	}
	goLiveRes.Body.Close()

	// Bob gets live status transition
	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, msg, err := bobWS.ReadMessage(); err != nil || !strings.Contains(string(msg), `"status":"live"`) {
		t.Fatalf("bob expected live room state after go-live, got %q err=%v", string(msg), err)
	}

	// 5. Alice connects as host & sends a binary video keyframe -> Bob receives it!
	aliceWS, err := dialStream(alice, "host")
	if err != nil {
		t.Fatalf("alice dial stream host: %v", err)
	}
	defer aliceWS.Close()
	// Drain roomState updates
	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = bobWS.ReadMessage()
	aliceWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, _ = aliceWS.ReadMessage()

	videoFrame := append([]byte{2}, []byte("FAKE_JPEG_KEYFRAME_BYTES")...)
	if err := aliceWS.WriteMessage(websocket.BinaryMessage, videoFrame); err != nil {
		t.Fatalf("alice write video frame: %v", err)
	}
	bobWS.SetReadDeadline(time.Now().Add(2 * time.Second))
	mt, gotFrame, err := bobWS.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || !bytes.Equal(gotFrame, videoFrame) {
		t.Fatalf("bob expected video frame, got mt=%d bytes=%q err=%v", mt, gotFrame, err)
	}

	// 6. Late-joining viewer Charlie immediately receives the cached keyframe!
	charlieWS, err := dialStream(charlie, "viewer")
	if err != nil {
		t.Fatalf("charlie dial stream: %v", err)
	}
	defer charlieWS.Close()
	sawKeyframe := false
	for i := 0; i < 3; i++ {
		charlieWS.SetReadDeadline(time.Now().Add(2 * time.Second))
		mt, data, err := charlieWS.ReadMessage()
		if err != nil {
			break
		}
		if mt == websocket.BinaryMessage && bytes.Equal(data, videoFrame) {
			sawKeyframe = true
			break
		}
	}
	if !sawKeyframe {
		t.Fatalf("late joiner Charlie did not receive cached video keyframe")
	}

	// 7. Alice ends stream -> disappears from active GET /api/streams
	endRes, err := alice.Post(ts.URL+"/api/streams/"+streamID+"/end", "application/json", nil)
	if err != nil || endRes.StatusCode != http.StatusOK {
		t.Fatalf("end stream failed: err=%v res=%v", err, endRes)
	}
	endRes.Body.Close()

	listRes2, _ := bob.Get(ts.URL + "/api/streams")
	var listOut2 struct {
		Streams []store.Stream `json:"streams"`
	}
	json.NewDecoder(listRes2.Body).Decode(&listOut2)
	listRes2.Body.Close()
	if len(listOut2.Streams) != 0 {
		t.Fatalf("expected 0 active streams after end, got %+v", listOut2.Streams)
	}
}
