package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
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
