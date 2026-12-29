package api

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func TestRegisterAndDemoE2EEConversation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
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

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}

	// Generate Alice's real ECDH P-256 identity keypair
	alicePriv, alicePub, err := demo.GenerateKeyPair()
	if err != nil {
		t.Fatalf("keypair: %v", err)
	}

	// Register Alice through the app API
	regBody, _ := json.Marshal(map[string]any{
		"nickname":     "Alice",
		"email":        "alice@mapp.test",
		"password":     "pass1234",
		"publicKeyJwk": alicePub,
	})
	res, err := client.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(regBody))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: err=%v status=%v", err, res)
	}
	res.Body.Close()

	// Fetch /api/me and verify Nova's E2EE welcome message arrived!
	meRes, err := client.Get(ts.URL + "/api/me")
	if err != nil || meRes.StatusCode != http.StatusOK {
		t.Fatalf("/api/me failed: %v", err)
	}
	var meData struct {
		User          store.User           `json:"user"`
		Conversations []store.Conversation `json:"conversations"`
	}
	_ = json.NewDecoder(meRes.Body).Decode(&meData)
	meRes.Body.Close()

	if len(meData.Conversations) != 1 || meData.Conversations[0].Peer == nil || !meData.Conversations[0].Peer.IsDemo {
		t.Fatalf("expected 1 demo conversation, got %+v", meData.Conversations)
	}
	conv := meData.Conversations[0]
	if conv.LastMessage == nil || !conv.LastMessage.E2EE {
		t.Fatalf("expected E2EE welcome message from demo bot")
	}

	// Decrypt Nova's welcome message with Alice's private key!
	convKey, err := demo.DeriveConversationKey(alicePriv, conv.Peer.PublicKeyJWK, conv.ID)
	if err != nil {
		t.Fatalf("derive conv key: %v", err)
	}
	var welcome demo.Payload
	if err := demo.DecryptJSON(convKey, conv.ID, conv.LastMessage.IV, conv.LastMessage.Ciphertext, &welcome); err != nil {
		t.Fatalf("decrypt welcome: %v", err)
	}
	if welcome.Kind != "text" || welcome.Text == "" {
		t.Fatalf("unexpected welcome payload: %+v", welcome)
	}

	// Send "/photo" encrypted from Alice to Nova and wait for Nova's E2EE generated photo reply!
	iv, ct, err := demo.EncryptJSON(convKey, conv.ID, demo.Payload{Kind: "text", Text: "/photo"})
	if err != nil {
		t.Fatalf("encrypt /photo: %v", err)
	}
	postBody, _ := json.Marshal(map[string]any{
		"e2ee":       true,
		"iv":         iv,
		"ciphertext": ct,
		"kind":       "text",
	})
	postRes, err := client.Post(ts.URL+"/api/conversations/"+conv.ID+"/messages", "application/json", bytes.NewReader(postBody))
	if err != nil || postRes.StatusCode != http.StatusCreated {
		t.Fatalf("post message failed: err=%v", err)
	}
	postRes.Body.Close()

	// Poll briefly for async bot reply
	deadline := time.Now().Add(3 * time.Second)
	var foundPhoto *store.Message
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(conv.ID, meData.User.ID, 20)
		for i := range msgs {
			if msgs[i].Kind == "image" && msgs[i].SenderID == bot.UserID() {
				foundPhoto = &msgs[i]
				break
			}
		}
		if foundPhoto != nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if foundPhoto == nil || foundPhoto.MediaID == "" {
		t.Fatalf("expected Nova to reply with an E2EE photo")
	}

	// Download & decrypt the photo media blob!
	mRes, err := client.Get(ts.URL + "/api/conversations/" + conv.ID + "/media/" + foundPhoto.MediaID)
	if err != nil || mRes.StatusCode != http.StatusOK {
		t.Fatalf("download media failed: %v", err)
	}
	var encBuf bytes.Buffer
	_, _ = encBuf.ReadFrom(mRes.Body)
	mRes.Body.Close()

	plainPNG, err := demo.DecryptBytes(convKey, foundPhoto.MediaIV, encBuf.Bytes(), []byte(conv.ID+":media"))
	if err != nil || len(plainPNG) < 500 || string(plainPNG[1:4]) != "PNG" {
		t.Fatalf("decrypted demo photo invalid: err=%v len=%d", err, len(plainPNG))
	}

	// Verify Controller login & user creation
	ctrlJar, _ := cookiejar.New(nil)
	ctrlClient := &http.Client{Jar: ctrlJar}
	loginBody, _ := json.Marshal(map[string]string{"secret": "top-secret"})
	cRes, err := ctrlClient.Post(ts.URL+"/api/controller/login", "application/json", bytes.NewReader(loginBody))
	if err != nil || cRes.StatusCode != http.StatusOK {
		t.Fatalf("controller login failed: %v", err)
	}
	cRes.Body.Close()

	newUserBody, _ := json.Marshal(map[string]any{
		"nickname":           "Bob",
		"email":              "bob@mapp.test",
		"password":           "temp1234",
		"mustChangePassword": true,
	})
	uRes, err := ctrlClient.Post(ts.URL+"/api/controller/users", "application/json", bytes.NewReader(newUserBody))
	if err != nil || uRes.StatusCode != http.StatusCreated {
		t.Fatalf("controller create user failed: %v", err)
	}
	uRes.Body.Close()
}

func TestPocketAIAssistEndpoints(t *testing.T) {
	// Mock PocketAI OpenAI-compatible server serving Ministral 3 3B
	mockPocket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{{"id": "Ministral-3-3B-Instruct-2512"}},
			})
		case "/v1/chat/completions":
			var req struct {
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			reply := "TL;DR: Discussed dinner at 7pm.\nKey Points:\n- Meet at 7pm\nAction Items:\n- Book table"
			if len(req.Messages) > 0 && bytes.Contains([]byte(req.Messages[0].Content), []byte("JSON array")) {
				reply = `["See you at 7!","Sounds great 👍","Want me to book the table?"]`
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]string{"content": reply}}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockPocket.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "ai.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()
	cur := st.Settings()
	cur.AIEnabled = true
	cur.AIBaseURL = mockPocket.URL + "/v1"
	cur.AIModel = "Ministral-3-3B-Instruct-2512"
	if _, err := st.UpdateSettings(cur); err != nil {
		t.Fatalf("update settings: %v", err)
	}

	h := hub.New()
	bot, _ := demo.Ensure(st, h)
	srv := New(st, h, bot, Options{ControllerSecret: "sec"}, nil, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	_, pub, _ := demo.GenerateKeyPair()
	reg, _ := json.Marshal(map[string]any{
		"nickname": "Sam", "email": "sam@mapp.test", "password": "password1", "publicKeyJwk": pub,
	})
	r, err := client.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(reg))
	if err != nil || r.StatusCode != http.StatusCreated {
		t.Fatalf("register: %v", err)
	}
	r.Body.Close()

	// Suggest replies
	sugReq, _ := json.Marshal(map[string]any{
		"mode": "suggest", "lang": "en", "selfName": "Sam", "peerName": "Alex",
		"messages": []map[string]string{{"sender": "Alex", "text": "Dinner at 7pm?"}},
	})
	sRes, err := client.Post(ts.URL+"/api/ai/assist", "application/json", bytes.NewReader(sugReq))
	if err != nil || sRes.StatusCode != http.StatusOK {
		t.Fatalf("suggest failed: %v", err)
	}
	var sugData struct {
		Suggestions []string `json:"suggestions"`
		Model       string   `json:"model"`
	}
	_ = json.NewDecoder(sRes.Body).Decode(&sugData)
	sRes.Body.Close()
	if len(sugData.Suggestions) != 3 || sugData.Model != "Ministral-3-3B-Instruct-2512" {
		t.Fatalf("unexpected suggestions: %+v", sugData)
	}

	// Summarize chat
	sumReq, _ := json.Marshal(map[string]any{
		"mode": "summarize", "lang": "en", "selfName": "Sam", "peerName": "Alex",
		"messages": []map[string]string{{"sender": "Alex", "text": "Dinner at 7pm?"}, {"sender": "Sam", "text": "Yes!"}},
	})
	mRes, err := client.Post(ts.URL+"/api/ai/assist", "application/json", bytes.NewReader(sumReq))
	if err != nil || mRes.StatusCode != http.StatusOK {
		t.Fatalf("summarize failed: %v", err)
	}
	var sumData struct {
		Text string `json:"text"`
	}
	_ = json.NewDecoder(mRes.Body).Decode(&sumData)
	mRes.Body.Close()
	if sumData.Text == "" {
		t.Fatalf("expected non-empty summary")
	}
}

func TestGroupE2EEReceiptsAndP2POnlyMode(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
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

	// Register Alice & Bob
	newClient := func(nick, email string) (*http.Client, store.User, string, any) {
		jar, _ := cookiejar.New(nil)
		c := &http.Client{Jar: jar}
		priv, pub, _ := demo.GenerateKeyPair()
		body, _ := json.Marshal(map[string]any{
			"nickname": nick, "email": email, "password": "password123", "publicKeyJwk": pub,
		})
		res, err := c.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(body))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("register %s failed: %v", nick, err)
		}
		var out struct {
			User store.User `json:"user"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		return c, out.User, pub, priv
	}

	aliceClient, alice, alicePub, alicePrivAny := newClient("Alice", "alice@direct.test")
	bobClient, bob, bobPub, _ := newClient("Bob", "bob@direct.test")
	alicePriv, _ := alicePrivAny.(*demo.Bot)
	_ = alicePriv

	// Actually generate Alice's typed ECDH key properly using demo.GenerateKeyPair directly for wrapping
	aliceECDH, alicePub2, _ := demo.GenerateKeyPair()
	keyPut, _ := json.Marshal(map[string]string{"publicKeyJwk": alicePub2})
	reqKey, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/me/keys", bytes.NewReader(keyPut))
	reqKey.Header.Set("Content-Type", "application/json")
	resKey, err := aliceClient.Do(reqKey)
	if err != nil || resKey.StatusCode != http.StatusOK {
		t.Fatalf("update alice key: %v", err)
	}
	resKey.Body.Close()
	_ = alicePub

	// Generate 32-byte AES-256-GCM group key and wrap it for Alice, Bob, and @nova!
	groupID := "grp:testdirectapp01"
	groupKey := make([]byte, 32)
	_, _ = rand.Read(groupKey)

	wrapFor := func(targetPub string) (string, string) {
		info := "grpkey:" + groupID
		pairKey, err := demo.DeriveConversationKey(aliceECDH, targetPub, info)
		if err != nil {
			t.Fatalf("derive wrap key: %v", err)
		}
		iv, ct, err := demo.EncryptBytes(pairKey, groupKey, []byte(info))
		if err != nil {
			t.Fatalf("wrap group key: %v", err)
		}
		return base64.StdEncoding.EncodeToString(ct), iv
	}

	novaUser, err := st.DemoUser()
	if err != nil {
		t.Fatalf("find demo user: %v", err)
	}
	aliceCT, aliceIV := wrapFor(alicePub2)
	novaCT, novaIV := wrapFor(novaUser.PublicKeyJWK)
	bobCT, bobIV := wrapFor(bobPub)

	// Create Group with Alice + Nova first
	createBody, _ := json.Marshal(map[string]any{
		"id":      groupID,
		"title":   "Direct Crew",
		"p2pOnly": false,
		"members": []map[string]string{
			{"userId": alice.ID, "encryptedKey": aliceCT, "iv": aliceIV},
			{"userId": novaUser.ID, "encryptedKey": novaCT, "iv": novaIV},
		},
	})
	gRes, err := aliceClient.Post(ts.URL+"/api/conversations/group", "application/json", bytes.NewReader(createBody))
	if err != nil || gRes.StatusCode != http.StatusCreated {
		t.Fatalf("create group failed: %v status=%d", err, gRes.StatusCode)
	}
	gRes.Body.Close()

	// Add Bob to the existing group!
	addBody, _ := json.Marshal(map[string]any{
		"members": []map[string]string{
			{"userId": bob.ID, "encryptedKey": bobCT, "iv": bobIV},
		},
	})
	aRes, err := aliceClient.Post(ts.URL+"/api/conversations/"+groupID+"/members", "application/json", bytes.NewReader(addBody))
	if err != nil || aRes.StatusCode != http.StatusOK {
		t.Fatalf("add member failed: %v status=%d", err, aRes.StatusCode)
	}
	aRes.Body.Close()

	// Alice posts an E2EE group message encrypted with groupKey
	iv, ct, err := demo.EncryptJSON(groupKey, groupID, map[string]any{"kind": "text", "text": "Hello encrypted group!"})
	if err != nil {
		t.Fatalf("encrypt group msg: %v", err)
	}
	msgBody, _ := json.Marshal(map[string]any{"e2ee": true, "iv": iv, "ciphertext": ct, "kind": "text"})
	mRes, err := aliceClient.Post(ts.URL+"/api/conversations/"+groupID+"/messages", "application/json", bytes.NewReader(msgBody))
	if err != nil || mRes.StatusCode != http.StatusCreated {
		t.Fatalf("post group msg failed: %v status=%d", err, mRes.StatusCode)
	}
	var posted struct {
		Message store.Message `json:"message"`
	}
	_ = json.NewDecoder(mRes.Body).Decode(&posted)
	mRes.Body.Close()

	// Verify initial Server receipts exist for both Bob & Nova
	if len(posted.Message.Receipts) != 2 {
		t.Fatalf("expected 2 initial member receipts, got %d", len(posted.Message.Receipts))
	}

	// Bob reports delivered (via relay), then marks conversation seen!
	recBody, _ := json.Marshal(map[string]string{"status": "delivered", "via": "relay"})
	rRes, err := bobClient.Post(ts.URL+"/api/conversations/"+groupID+"/messages/"+posted.Message.ID+"/receipt", "application/json", bytes.NewReader(recBody))
	if err != nil || rRes.StatusCode != http.StatusOK {
		t.Fatalf("bob delivered receipt failed: %v", err)
	}
	rRes.Body.Close()

	readRes, err := bobClient.Post(ts.URL+"/api/conversations/"+groupID+"/read", "application/json", nil)
	if err != nil || readRes.StatusCode != http.StatusOK {
		t.Fatalf("bob read failed: %v", err)
	}
	readRes.Body.Close()

	// Wait briefly for @nova to unwrap the group key, mark delivered->seen, and post a group reply!
	deadline := time.Now().Add(3 * time.Second)
	var msgs []store.Message
	for time.Now().Before(deadline) {
		lRes, _ := aliceClient.Get(ts.URL + "/api/conversations/" + groupID + "/messages")
		var out struct {
			Messages []store.Message `json:"messages"`
		}
		_ = json.NewDecoder(lRes.Body).Decode(&out)
		lRes.Body.Close()
		msgs = out.Messages
		if len(msgs) >= 2 {
			break
		}
		time.Sleep(60 * time.Millisecond)
	}
	if len(msgs) < 2 {
		t.Fatalf("expected @nova to unwrap group key and reply, got %d messages", len(msgs))
	}
	// Verify Alice's message now has Server + Device + Seen timestamps for BOTH Bob and Nova!
	var bobSeen, novaSeen bool
	for _, rc := range msgs[0].Receipts {
		if rc.UserID == bob.ID && rc.ServerAt != nil && rc.DeliveredAt != nil && rc.SeenAt != nil {
			bobSeen = true
		}
		if rc.UserID == novaUser.ID && rc.ServerAt != nil && rc.DeliveredAt != nil && rc.SeenAt != nil {
			novaSeen = true
		}
	}
	if !bobSeen || !novaSeen {
		t.Fatalf("expected full 3-stage receipts for Bob & Nova, got: %+v", msgs[0].Receipts)
	}

	// Decrypt @nova's group reply using the shared AES-256-GCM groupKey!
	var novaReply map[string]any
	if err := demo.DecryptJSON(groupKey, groupID, msgs[1].IV, msgs[1].Ciphertext, &novaReply); err != nil {
		t.Fatalf("failed to decrypt @nova group reply with groupKey: %v", err)
	}
	if novaReply["text"] == "" {
		t.Fatalf("expected non-empty decrypted reply from @nova")
	}

	// --- Test Per-Chat Disable Server Relay (p2pOnly: true) ---
	patchBody, _ := json.Marshal(map[string]any{"p2pOnly": true})
	pReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/conversations/"+groupID, bytes.NewReader(patchBody))
	pReq.Header.Set("Content-Type", "application/json")
	pRes, err := aliceClient.Do(pReq)
	if err != nil || pRes.StatusCode != http.StatusOK {
		t.Fatalf("enable p2pOnly failed: %v", err)
	}
	pRes.Body.Close()

	// Attempting to post a message via server relay MUST be rejected with 403 Forbidden!
	blockedMsg, _ := aliceClient.Post(ts.URL+"/api/conversations/"+groupID+"/messages", "application/json", bytes.NewReader(msgBody))
	if blockedMsg.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden when server relay is disabled, got %d", blockedMsg.StatusCode)
	}
	blockedMsg.Body.Close()

	// Attempting to upload media via server relay MUST also be rejected with 403 Forbidden!
	blockedMedia, _ := aliceClient.Post(ts.URL+"/api/conversations/"+groupID+"/media", "application/octet-stream", bytes.NewReader([]byte("secret-bytes")))
	if blockedMedia.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden for media upload when server relay is disabled, got %d", blockedMedia.StatusCode)
	}
	blockedMedia.Body.Close()

	// Re-enabling server relay restores 201 Created!
	patchOff, _ := json.Marshal(map[string]any{"p2pOnly": false})
	pReq2, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/conversations/"+groupID, bytes.NewReader(patchOff))
	pReq2.Header.Set("Content-Type", "application/json")
	pRes2, _ := aliceClient.Do(pReq2)
	pRes2.Body.Close()

	okAgain, _ := aliceClient.Post(ts.URL+"/api/conversations/"+groupID+"/messages", "application/json", bytes.NewReader(msgBody))
	if okAgain.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 Created after re-enabling server relay, got %d", okAgain.StatusCode)
	}
	okAgain.Body.Close()
}

func TestLinkPreviewEndpointAndSSRFProtection(t *testing.T) {
	// 1. Verify SSRF IP filter blocks loopback, LAN, link-local, metadata IPs
	for _, blocked := range []string{"127.0.0.1", "10.0.0.1", "172.16.0.5", "192.168.1.10", "169.254.169.254", "::1", "fe80::1"} {
		if isPublicIP(net.ParseIP(blocked)) {
			t.Fatalf("expected %s to be blocked by SSRF filter", blocked)
		}
	}
	if !isPublicIP(net.ParseIP("93.184.216.34")) {
		t.Fatalf("expected public IP to be allowed")
	}

	// 2. Verify YouTube URL parsing across formats
	ytCases := map[string]string{
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s": "dQw4w9WgXcQ",
		"https://youtu.be/dQw4w9WgXcQ":                      "dQw4w9WgXcQ",
		"https://m.youtube.com/shorts/dQw4w9WgXcQ":          "dQw4w9WgXcQ",
		"https://www.youtube.com/live/dQw4w9WgXcQ":          "dQw4w9WgXcQ",
		"https://example.com/watch?v=dQw4w9WgXcQ":           "",
	}
	for raw, want := range ytCases {
		u, _ := url.Parse(raw)
		if got := extractYouTubeID(u); got != want {
			t.Fatalf("extractYouTubeID(%q) = %q, want %q", raw, got, want)
		}
	}

	// 3. End-to-end OpenGraph + thumbnail downscale test via /api/link-preview
	pngBytes := demo.GenerateDemoPhotoPNG()
	mockPage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/thumb.png" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><html><head>
			<meta property="og:title" content="DirectApp &amp; Private P2P" />
			<meta property="og:description" content="Encrypted direct messaging without middlemen." />
			<meta property="og:site_name" content="DirectBlog" />
			<meta property="og:image" content="/thumb.png" />
		</head><body>ok</body></html>`))
	}))
	defer mockPage.Close()

	prevOverride := linkPreviewClientOverride
	linkPreviewClientOverride = mockPage.Client()
	defer func() { linkPreviewClientOverride = prevOverride }()

	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	h := hub.New()
	bot, _ := demo.Ensure(st, h)
	srv := New(st, h, bot, Options{ControllerSecret: "top-secret"}, nil, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	_, pub, _ := demo.GenerateKeyPair()
	reg, _ := json.Marshal(map[string]any{
		"nickname": "LinkUser", "email": "link@direct.test", "password": "password123", "publicKeyJwk": pub,
	})
	r, _ := client.Post(ts.URL+"/api/register", "application/json", bytes.NewReader(reg))
	r.Body.Close()

	res, err := client.Get(ts.URL + "/api/link-preview?url=" + url.QueryEscape(mockPage.URL+"/article"))
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("link-preview failed: %v status=%d", err, res.StatusCode)
	}
	var out struct {
		Preview LinkPreview `json:"preview"`
	}
	_ = json.NewDecoder(res.Body).Decode(&out)
	res.Body.Close()

	if out.Preview.Title != "DirectApp & Private P2P" {
		t.Fatalf("unexpected title: %q", out.Preview.Title)
	}
	if out.Preview.SiteName != "DirectBlog" {
		t.Fatalf("unexpected siteName: %q", out.Preview.SiteName)
	}
	if len(out.Preview.ImageData) < 100 || out.Preview.ImageData[:23] != "data:image/jpeg;base64," {
		t.Fatalf("expected compact inline JPEG data URI thumbnail, got prefix %q", out.Preview.ImageData)
	}
}
