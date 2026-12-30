package api

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/textproto"
	"path/filepath"
	"testing"
	"time"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func TestStatusFeatureTextImageVideoLimitViewsAndExpiry(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "status-test.db"))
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
			t.Fatalf("register %s failed: err=%v status=%v", nick, err, res)
		}
		res.Body.Close()
		return c
	}

	alice := registerUser("Alice", "alice@status.test")
	bob := registerUser("Bob", "bob@status.test")
	_ = registerUser("Charlie", "charlie@status.test") // has NO status — must NOT appear in groups!

	// 1. Alice posts a text status
	txtBody, _ := json.Marshal(map[string]any{
		"kind": "text",
		"text": "Hello 24h status!",
		"bg":   "ocean",
	})
	res, err := alice.Post(ts.URL+"/api/statuses", "application/json", bytes.NewReader(txtBody))
	if err != nil || res.StatusCode != http.StatusCreated {
		t.Fatalf("create text status: err=%v status=%v", err, res)
	}
	var createdText struct {
		Status store.StatusItem `json:"status"`
	}
	_ = json.NewDecoder(res.Body).Decode(&createdText)
	res.Body.Close()
	if createdText.Status.Kind != "text" || createdText.Status.Text != "Hello 24h status!" {
		t.Fatalf("unexpected text status: %+v", createdText.Status)
	}
	if ttl := createdText.Status.ExpiresAt.Sub(createdText.Status.CreatedAt); ttl < 23*time.Hour || ttl > 25*time.Hour {
		t.Fatalf("expected ~24h TTL, got %v", ttl)
	}

	// 2. Alice posts a picture status (PNG)
	var pngBuf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, color.RGBA{16, 185, 129, 255})
		}
	}
	_ = png.Encode(&pngBuf, img)

	uploadStatusMedia := func(c *http.Client, kind, caption, fname, mime string, data []byte) (*http.Response, store.StatusItem) {
		var mp bytes.Buffer
		w := multipart.NewWriter(&mp)
		_ = w.WriteField("kind", kind)
		_ = w.WriteField("text", caption)
		hdr := make(textproto.MIMEHeader)
		hdr.Set("Content-Disposition", `form-data; name="file"; filename="`+fname+`"`)
		hdr.Set("Content-Type", mime)
		pw, _ := w.CreatePart(hdr)
		_, _ = pw.Write(data)
		_ = w.Close()
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/statuses", &mp)
		req.Header.Set("Content-Type", w.FormDataContentType())
		resp, err := c.Do(req)
		if err != nil {
			t.Fatalf("upload %s status: %v", kind, err)
		}
		var out struct {
			Status store.StatusItem `json:"status"`
		}
		if resp.StatusCode == http.StatusCreated {
			_ = json.NewDecoder(resp.Body).Decode(&out)
		}
		return resp, out.Status
	}

	imgResp, imgStatus := uploadStatusMedia(alice, "image", "Sunset pic", "pic.png", "image/png", pngBuf.Bytes())
	imgResp.Body.Close()
	if imgResp.StatusCode != http.StatusCreated || imgStatus.MediaURL == "" {
		t.Fatalf("expected created image status, got %d %+v", imgResp.StatusCode, imgStatus)
	}

	// Verify media serving works for Bob (authenticated)
	mediaRes, err := bob.Get(ts.URL + imgStatus.MediaURL)
	if err != nil || mediaRes.StatusCode != http.StatusOK {
		t.Fatalf("fetch status image: err=%v status=%v", err, mediaRes)
	}
	mediaBytes, _ := io.ReadAll(mediaRes.Body)
	mediaRes.Body.Close()
	if len(mediaBytes) != pngBuf.Len() {
		t.Fatalf("expected %d image bytes, got %d", pngBuf.Len(), len(mediaBytes))
	}

	// 3. Alice posts a movie/video status (MP4)
	fakeMP4 := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2', 0, 0, 0, 0, 'm', 'p', '4', '2', 'i', 's', 'o', 'm'}
	vidResp, vidStatus := uploadStatusMedia(alice, "video", "Quick clip", "clip.mp4", "video/mp4", fakeMP4)
	vidResp.Body.Close()
	if vidResp.StatusCode != http.StatusCreated || vidStatus.Kind != "video" || vidStatus.MediaURL == "" {
		t.Fatalf("expected created video status, got %d %+v", vidResp.StatusCode, vidStatus)
	}

	// 4. Bob lists statuses -> should see ONLY Alice (3 statuses, unviewed), NOT Charlie!
	listRes, err := bob.Get(ts.URL + "/api/statuses")
	if err != nil || listRes.StatusCode != http.StatusOK {
		t.Fatalf("bob list statuses: err=%v status=%v", err, listRes)
	}
	var bobList struct {
		MyStatuses []store.StatusItem `json:"myStatuses"`
		Groups     []statusUserGroup  `json:"groups"`
		MaxPerUser int                `json:"maxPerUser"`
		TTLHours   int                `json:"ttlHours"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&bobList)
	listRes.Body.Close()
	if bobList.MaxPerUser != 10 || bobList.TTLHours != 24 {
		t.Fatalf("unexpected limits: max=%d ttl=%d", bobList.MaxPerUser, bobList.TTLHours)
	}
	if len(bobList.Groups) != 1 || bobList.Groups[0].User.Nickname != "Alice" || len(bobList.Groups[0].Statuses) != 3 || !bobList.Groups[0].HasUnviewed {
		t.Fatalf("expected only Alice with 3 unviewed statuses, got %+v", bobList.Groups)
	}

	// 5. Bob views Alice's text status -> Alice's viewCount becomes 1
	vRes, err := bob.Post(ts.URL+"/api/statuses/"+createdText.Status.ID+"/view", "application/json", nil)
	if err != nil || vRes.StatusCode != http.StatusOK {
		t.Fatalf("view status failed: err=%v status=%v", err, vRes)
	}
	vRes.Body.Close()

	aListRes, _ := alice.Get(ts.URL + "/api/statuses")
	var aliceList struct {
		MyStatuses []store.StatusItem `json:"myStatuses"`
	}
	_ = json.NewDecoder(aListRes.Body).Decode(&aliceList)
	aListRes.Body.Close()
	if len(aliceList.MyStatuses) != 3 || aliceList.MyStatuses[0].ViewCount != 1 {
		t.Fatalf("expected 3 own statuses with viewCount=1 on first, got %+v", aliceList.MyStatuses)
	}

	// 6. Enforce max 10 active statuses per user (Alice has 3 -> add 7 more -> 11th must fail!)
	for i := 4; i <= 10; i++ {
		b, _ := json.Marshal(map[string]any{"kind": "text", "text": "Status #" + string(rune('0'+i%10))})
		r, err := alice.Post(ts.URL+"/api/statuses", "application/json", bytes.NewReader(b))
		if err != nil || r.StatusCode != http.StatusCreated {
			t.Fatalf("expected status #%d to succeed, got %v %v", i, err, r)
		}
		r.Body.Close()
	}
	b11, _ := json.Marshal(map[string]any{"kind": "text", "text": "Status #11 should fail"})
	r11, err := alice.Post(ts.URL+"/api/statuses", "application/json", bytes.NewReader(b11))
	if err != nil {
		t.Fatalf("status #11 request err: %v", err)
	}
	r11.Body.Close()
	if r11.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on 11th active status, got %d", r11.StatusCode)
	}

	// 7. Bob cannot delete Alice's status (403), Alice CAN delete it and then post again!
	delReqBob, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/statuses/"+vidStatus.ID, nil)
	delResBob, _ := bob.Do(delReqBob)
	delResBob.Body.Close()
	if delResBob.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when Bob deletes Alice's status, got %d", delResBob.StatusCode)
	}

	delReqAlice, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/statuses/"+vidStatus.ID, nil)
	delResAlice, _ := alice.Do(delReqAlice)
	delResAlice.Body.Close()
	if delResAlice.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when Alice deletes own status, got %d", delResAlice.StatusCode)
	}

	// Slot freed -> Alice can now post 10th status again
	r10Again, _ := alice.Post(ts.URL+"/api/statuses", "application/json", bytes.NewReader(b11))
	r10Again.Body.Close()
	if r10Again.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 after deleting one status, got %d", r10Again.StatusCode)
	}
}
