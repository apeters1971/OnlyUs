package api

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func registerTestUser(t *testing.T, baseURL, nick, email string) *http.Client {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	_, pub, err := demo.GenerateKeyPair()
	if err != nil {
		t.Fatalf("keypair: %v", err)
	}
	body, _ := json.Marshal(map[string]any{
		"nickname":     nick,
		"email":        email,
		"password":     "pass1234",
		"publicKeyJwk": pub,
	})
	res, err := client.Post(baseURL+"/api/register", "application/json", bytes.NewReader(body))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("register %s failed: err=%v status=%v", nick, err, res)
	}
	res.Body.Close()
	return client
}

func TestEmailAccountsCRUDAndIsolation(t *testing.T) {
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

	alice := registerTestUser(t, ts.URL, "Alice", "alice@test.local")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@test.local")

	// Alice adds Gmail, Outlook, and Native SMTP named channels
	payloads := []map[string]any{
		{
			"name":          "Work Gmail",
			"provider":      "gmail",
			"emailAddress":  "alice@gmail.com",
			"oauthClientId": "12345.apps.googleusercontent.com",
		},
		{
			"name":          "Office 365",
			"provider":      "outlook",
			"emailAddress":  "alice@outlook.com",
			"oauthClientId": "ms-client-id-123",
		},
		{
			"name":         "Private Mail",
			"provider":     "smtp",
			"emailAddress": "alice@example.org",
			"imapHost":     "imap.example.org",
			"imapPort":     993,
			"smtpHost":     "smtp.example.org",
			"smtpPort":     587,
			"username":     "alice@example.org",
			"password":     "super-secret-pass",
			"useTls":       true,
		},
	}

	var createdIDs []string
	for _, p := range payloads {
		b, _ := json.Marshal(p)
		res, err := alice.Post(ts.URL+"/api/email/accounts", "application/json", bytes.NewReader(b))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("create email account %v failed: err=%v status=%v", p["provider"], err, res)
		}
		var out struct {
			Account store.EmailAccount `json:"account"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		if out.Account.ID == "" || out.Account.Name != p["name"] {
			t.Fatalf("unexpected account: %+v", out.Account)
		}
		createdIDs = append(createdIDs, out.Account.ID)
	}

	// List Alice's accounts and verify password is never leaked in JSON
	res, err := alice.Get(ts.URL + "/api/email/accounts")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("list email accounts failed: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if strings.Contains(string(raw), "super-secret-pass") {
		t.Fatalf("password leaked in email account list JSON")
	}
	var listOut struct {
		Accounts []store.EmailAccount `json:"accounts"`
	}
	_ = json.Unmarshal(raw, &listOut)
	if len(listOut.Accounts) != 3 {
		t.Fatalf("expected 3 accounts, got %d", len(listOut.Accounts))
	}

	// Bob must not see or delete Alice's account
	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/email/accounts/"+createdIDs[0], nil)
	delRes, err := bob.Do(req)
	if err != nil || delRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 deleting another user's email account, got %v %v", err, delRes)
	}
	delRes.Body.Close()

	// Alice deletes one channel
	req2, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/email/accounts/"+createdIDs[0], nil)
	delRes2, err := alice.Do(req2)
	if err != nil || delRes2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting own email account, got %v %v", err, delRes2)
	}
	delRes2.Body.Close()
}

func TestSocialPagesPostsMediaReactionsAndComments(t *testing.T) {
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

	alice := registerTestUser(t, ts.URL, "Alice", "alice@social.local")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@social.local")

	// 1. Alice creates her Personal Page (calling twice should be idempotent)
	createPage := func(c *http.Client, kind, name, bio string) store.SocialPage {
		b, _ := json.Marshal(map[string]any{"kind": kind, "name": name, "bio": bio})
		res, err := c.Post(ts.URL+"/api/social/pages", "application/json", bytes.NewReader(b))
		if err != nil || res.StatusCode != http.StatusCreated {
			t.Fatalf("create page failed: %v %v", err, res)
		}
		defer res.Body.Close()
		var out struct {
			Page store.SocialPage `json:"page"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		return out.Page
	}

	p1 := createPage(alice, "personal", "Alice's Journal", "Personal thoughts")
	p1Again := createPage(alice, "personal", "Ignored Duplicate", "Ignored")
	if p1.ID != p1Again.ID {
		t.Fatalf("personal page should be idempotent per user: %s != %s", p1.ID, p1Again.ID)
	}
	named := createPage(alice, "named", "Alpine Photography", "Mountain photos & field notes")
	if named.Kind != "named" || named.ID == p1.ID {
		t.Fatalf("unexpected named page: %+v", named)
	}

	// 2. Alice publishes an article post on her named page
	artBody, _ := json.Marshal(map[string]any{
		"kind":  "article",
		"title": "Dawn at Zugspitze",
		"body":  "Golden hour hit the ridge right at 06:12.",
	})
	res, err := alice.Post(ts.URL+"/api/social/pages/"+named.ID+"/posts", "application/json", bytes.NewReader(artBody))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create article failed: %v %v", err, res)
	}
	var artOut struct {
		Post store.SocialPost `json:"post"`
	}
	_ = json.NewDecoder(res.Body).Decode(&artOut)
	res.Body.Close()
	if artOut.Post.Title != "Dawn at Zugspitze" {
		t.Fatalf("unexpected article post: %+v", artOut.Post)
	}

	// 3. Alice uploads a photo post on her named page (minimal valid PNG header)
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	_ = mw.WriteField("kind", "image")
	_ = mw.WriteField("body", "Ridge view!")
	fw, _ := mw.CreateFormFile("file", "ridge.png")
	pngBytes := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	_, _ = fw.Write(pngBytes)
	mw.Close()
	res, err = alice.Post(ts.URL+"/api/social/pages/"+named.ID+"/posts", mw.FormDataContentType(), &mpBuf)
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create image post failed: %v %v", err, res)
	}
	var imgOut struct {
		Post store.SocialPost `json:"post"`
	}
	_ = json.NewDecoder(res.Body).Decode(&imgOut)
	res.Body.Close()
	if imgOut.Post.MediaURL == "" || imgOut.Post.Kind != "image" {
		t.Fatalf("expected image post with media: %+v", imgOut.Post)
	}

	// Bob fetches the photo media
	mRes, err := bob.Get(ts.URL + "/api/social/posts/" + imgOut.Post.ID + "/media")
	if err != nil || mRes.StatusCode != http.StatusOK {
		t.Fatalf("get social media failed: %v %v", err, mRes)
	}
	gotBytes, _ := io.ReadAll(mRes.Body)
	mRes.Body.Close()
	if !bytes.Equal(gotBytes, pngBytes) {
		t.Fatalf("media bytes mismatch")
	}

	// 4. Bob cannot post to Alice's page (403 Forbidden)
	forbidRes, err := bob.Post(ts.URL+"/api/social/pages/"+named.ID+"/posts", "application/json", bytes.NewReader(artBody))
	if err != nil || forbidRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when non-owner posts to page, got %v %v", err, forbidRes)
	}
	forbidRes.Body.Close()

	// 5. Bob reacts ❤️ to Alice's article and adds a comment!
	reactBody, _ := json.Marshal(map[string]any{"emoji": "❤️"})
	rRes, err := bob.Post(ts.URL+"/api/social/posts/"+artOut.Post.ID+"/react", "application/json", bytes.NewReader(reactBody))
	if err != nil || rRes.StatusCode != http.StatusOK {
		t.Fatalf("react failed: %v %v", err, rRes)
	}
	var reactOut struct {
		Post store.SocialPost `json:"post"`
	}
	_ = json.NewDecoder(rRes.Body).Decode(&reactOut)
	rRes.Body.Close()
	if len(reactOut.Post.Reactions) != 1 || reactOut.Post.Reactions[0].Emoji != "❤️" || reactOut.Post.Reactions[0].Count != 1 || !reactOut.Post.Reactions[0].Mine {
		t.Fatalf("expected 1 heart reaction from Bob: %+v", reactOut.Post)
	}

	cmtBody, _ := json.Marshal(map[string]any{"body": "Incredible capture!"})
	cRes, err := bob.Post(ts.URL+"/api/social/posts/"+artOut.Post.ID+"/comments", "application/json", bytes.NewReader(cmtBody))
	if err != nil || cRes.StatusCode != http.StatusCreated {
		t.Fatalf("comment failed: %v %v", err, cRes)
	}
	var cmtOut struct {
		Post store.SocialPost `json:"post"`
	}
	_ = json.NewDecoder(cRes.Body).Decode(&cmtOut)
	cRes.Body.Close()
	if len(cmtOut.Post.Comments) != 1 || cmtOut.Post.Comments[0].Body != "Incredible capture!" {
		t.Fatalf("expected Bob's comment: %+v", cmtOut.Post.Comments)
	}

	// Verify global feed contains both posts with reactions + comments
	fRes, err := bob.Get(ts.URL + "/api/social/feed")
	if err != nil || fRes.StatusCode != http.StatusOK {
		t.Fatalf("feed failed: %v %v", err, fRes)
	}
	var feedOut struct {
		Posts []store.SocialPost `json:"posts"`
	}
	_ = json.NewDecoder(fRes.Body).Decode(&feedOut)
	fRes.Body.Close()
	if len(feedOut.Posts) != 2 {
		t.Fatalf("expected 2 posts in feed, got %d", len(feedOut.Posts))
	}
}
