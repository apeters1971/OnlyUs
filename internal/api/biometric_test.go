package api

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func buildTestAuthData(rpID string, flags byte, signCount uint32) []byte {
	rpHash := sha256.Sum256([]byte(rpID))
	out := make([]byte, 37)
	copy(out[:32], rpHash[:])
	out[32] = flags
	binary.BigEndian.PutUint32(out[33:37], signCount)
	return out
}

func TestBiometricWebAuthnRegisterVerifyAndPasswordCheck(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "bio-test.db"))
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

	uParsed, _ := url.Parse(ts.URL)
	rpID := uParsed.Hostname()

	alice := registerTestUser(t, ts.URL, "Alice", "alice@bio.test")

	// 1. Account password verification endpoint
	badPw, _ := json.Marshal(map[string]any{"password": "wrong"})
	rBad, _ := alice.Post(ts.URL+"/api/auth/verify-password", "application/json", bytes.NewReader(badPw))
	if rBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong password, got %d", rBad.StatusCode)
	}
	rBad.Body.Close()

	goodPw, _ := json.Marshal(map[string]any{"password": "pass1234"})
	rGood, _ := alice.Post(ts.URL+"/api/auth/verify-password", "application/json", bytes.NewReader(goodPw))
	if rGood.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid password, got %d", rGood.StatusCode)
	}
	rGood.Body.Close()

	// 2. Begin WebAuthn platform authenticator registration
	regBeginRes, err := alice.Post(ts.URL+"/api/biometric/register/begin", "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil || regBeginRes.StatusCode != http.StatusOK {
		t.Fatalf("register/begin failed: %v %v", err, regBeginRes)
	}
	var regBegin struct {
		Challenge string `json:"challenge"`
		RPID      string `json:"rpId"`
	}
	_ = json.NewDecoder(regBeginRes.Body).Decode(&regBegin)
	regBeginRes.Body.Close()

	// Generate real ECDSA P-256 platform authenticator keypair
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("gen ecdsa: %v", err)
	}
	spkiBytes, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("marshal spki: %v", err)
	}
	credID := "touchid-cred-1"
	cdCreate, _ := json.Marshal(map[string]any{
		"type":      "webauthn.create",
		"challenge": regBegin.Challenge,
		"origin":    ts.URL,
	})
	authCreate := buildTestAuthData(rpID, 0x05, 0) // UP | UV

	regFinishBody, _ := json.Marshal(map[string]any{
		"id":                credID,
		"label":             "MacBook Touch ID",
		"clientDataJSON":    base64.RawURLEncoding.EncodeToString(cdCreate),
		"authenticatorData": base64.RawURLEncoding.EncodeToString(authCreate),
		"spkiDer":           base64.StdEncoding.EncodeToString(spkiBytes),
		"alg":               -7,
	})
	regFinRes, err := alice.Post(ts.URL+"/api/biometric/register/finish", "application/json", bytes.NewReader(regFinishBody))
	if err != nil || regFinRes.StatusCode != http.StatusCreated {
		t.Fatalf("register/finish failed: %v %v", err, regFinRes)
	}
	regFinRes.Body.Close()

	// 3. Begin biometric verification for backup sign-off
	verBeginRes, err := alice.Post(ts.URL+"/api/biometric/verify/begin", "application/json", bytes.NewReader([]byte(`{"purpose":"backup"}`)))
	if err != nil || verBeginRes.StatusCode != http.StatusOK {
		t.Fatalf("verify/begin failed: %v %v", err, verBeginRes)
	}
	var verBegin struct {
		Challenge string `json:"challenge"`
	}
	_ = json.NewDecoder(verBeginRes.Body).Decode(&verBegin)
	verBeginRes.Body.Close()

	// Sign real WebAuthn assertion (authenticatorData || SHA-256(clientDataJSON))
	cdGet, _ := json.Marshal(map[string]any{
		"type":      "webauthn.get",
		"challenge": verBegin.Challenge,
		"origin":    ts.URL,
	})
	authGet := buildTestAuthData(rpID, 0x05, 1) // UP | UV, signCount=1
	cHash := sha256.Sum256(cdGet)
	msg := append(append([]byte{}, authGet...), cHash[:]...)
	digest := sha256.Sum256(msg)
	sig, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	verFinishBody, _ := json.Marshal(map[string]any{
		"id":                credID,
		"purpose":           "backup",
		"clientDataJSON":    base64.RawURLEncoding.EncodeToString(cdGet),
		"authenticatorData": base64.RawURLEncoding.EncodeToString(authGet),
		"signature":         base64.RawURLEncoding.EncodeToString(sig),
	})
	verFinRes, err := alice.Post(ts.URL+"/api/biometric/verify/finish", "application/json", bytes.NewReader(verFinishBody))
	if err != nil || verFinRes.StatusCode != http.StatusOK {
		t.Fatalf("verify/finish failed: %v %v", err, verFinRes)
	}
	var verOut struct {
		Verified    bool   `json:"verified"`
		DeviceLabel string `json:"deviceLabel"`
	}
	_ = json.NewDecoder(verFinRes.Body).Decode(&verOut)
	verFinRes.Body.Close()
	if !verOut.Verified || verOut.DeviceLabel != "MacBook Touch ID" {
		t.Fatalf("unexpected verify output: %+v", verOut)
	}
}

func TestControllerChatBackupsUploadDownloadAndIsolation(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "bkp-test.db"))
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

	alice := registerTestUser(t, ts.URL, "Alice", "alice@bkp.test")
	bob := registerTestUser(t, ts.URL, "Bob", "bob@bkp.test")

	// Reject unencrypted JSON payload
	badRes, _ := alice.Post(ts.URL+"/api/backups", "application/json", bytes.NewReader([]byte(`{"plain":"nope"}`)))
	if badRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-encrypted backup, got %d", badRes.StatusCode)
	}
	badRes.Body.Close()

	// Upload valid client-side encrypted archive
	archive := `{"format":"onlyus-encrypted-backup","version":1,"label":"MacBook Snapshot","stats":{"conversations":3,"messages":42},"biometricSignOff":{"verified":true,"deviceLabel":"Mac Touch ID"},"kdf":{"name":"PBKDF2-SHA256","iterations":310000,"salt":"c2FsdA=="},"cipher":{"name":"AES-256-GCM","iv":"aXY=","ct":"Y2lwaGVydGV4dA=="}}`
	upRes, err := alice.Post(ts.URL+"/api/backups", "application/json", bytes.NewReader([]byte(archive)))
	if err != nil || upRes.StatusCode != http.StatusCreated {
		t.Fatalf("upload backup failed: %v %v", err, upRes)
	}
	var upOut struct {
		Backup store.ChatBackupMeta `json:"backup"`
	}
	_ = json.NewDecoder(upRes.Body).Decode(&upOut)
	upRes.Body.Close()
	if upOut.Backup.ID == "" || upOut.Backup.MsgCount != 42 || !upOut.Backup.BiometricSigned {
		t.Fatalf("unexpected backup meta: %+v", upOut.Backup)
	}

	// List Alice's backups
	listRes, _ := alice.Get(ts.URL + "/api/backups")
	var listOut struct {
		Backups []store.ChatBackupMeta `json:"backups"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()
	if len(listOut.Backups) != 1 || listOut.Backups[0].Label != "MacBook Snapshot" {
		t.Fatalf("unexpected backups list: %+v", listOut.Backups)
	}

	// Bob must not download or delete Alice's backup
	bobGet, _ := bob.Get(ts.URL + "/api/backups/" + upOut.Backup.ID)
	if bobGet.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for Bob downloading Alice's backup, got %d", bobGet.StatusCode)
	}
	bobGet.Body.Close()

	// Alice downloads exact encrypted archive back
	dlRes, err := alice.Get(ts.URL + "/api/backups/" + upOut.Backup.ID)
	if err != nil || dlRes.StatusCode != http.StatusOK {
		t.Fatalf("alice download failed: %v %v", err, dlRes)
	}
	var dlBuf bytes.Buffer
	_, _ = dlBuf.ReadFrom(dlRes.Body)
	dlRes.Body.Close()
	if dlBuf.String() != archive {
		t.Fatalf("downloaded backup mismatch")
	}

	// Alice deletes her backup
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/backups/"+upOut.Backup.ID, nil)
	delRes, _ := alice.Do(delReq)
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting backup, got %d", delRes.StatusCode)
	}
	delRes.Body.Close()
}
