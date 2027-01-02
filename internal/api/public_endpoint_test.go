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

	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

func newTestClient() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar}
}

func doJSONReq(t *testing.T, client *http.Client, method, urlStr string, body any, headers map[string]string) (*http.Response, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode json: %v", err)
		}
	}
	req, err := http.NewRequest(method, urlStr, &buf)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, urlStr, err)
	}
	defer resp.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp, out
}

func TestPublicEndpointEmailVerificationContactsAndQRVerify(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "pub.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	h := hub.New()
	bot, err := demo.Ensure(st, h)
	if err != nil {
		t.Fatalf("ensure demo: %v", err)
	}
	srv := New(st, h, bot, Options{ControllerSecret: "ctrl-secret"}, nil, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctrl := newTestClient()
	anon := newTestClient()

	// 1. Default mode must be Closed Endpoint (publicEndpoint == false).
	resp, cfg := doJSONReq(t, anon, "GET", ts.URL+"/api/config", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("GET /api/config status %d", resp.StatusCode)
	}
	if pub, _ := cfg["publicEndpoint"].(bool); pub {
		t.Fatalf("expected default publicEndpoint=false, got true")
	}

	// 2. Log into controller & enable Public Endpoint mode (also disable demo bot so contact lists are strictly human contacts).
	resp, _ = doJSONReq(t, ctrl, "POST", ts.URL+"/api/controller/login", map[string]any{"secret": "ctrl-secret"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("controller login status %d", resp.StatusCode)
	}
	resp, _ = doJSONReq(t, ctrl, "PATCH", ts.URL+"/api/controller/settings", map[string]any{
		"allowRegistration": true,
		"publicEndpoint":    true,
		"demoBotEnabled":    false,
		"publicBaseUrl":     ts.URL,
	}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PATCH controller settings status %d", resp.StatusCode)
	}

	resp, cfg = doJSONReq(t, anon, "GET", ts.URL+"/api/config", nil, nil)
	if pub, _ := cfg["publicEndpoint"].(bool); !pub {
		t.Fatalf("expected publicEndpoint=true after controller update")
	}

	// Helper to register & verify a user on a public endpoint.
	registerPublic := func(nickname, email, pw string) (*http.Client, string) {
		cl := newTestClient()
		_, pubJWK, err := demo.GenerateKeyPair()
		if err != nil {
			t.Fatalf("keygen: %v", err)
		}
		r, body := doJSONReq(t, cl, "POST", ts.URL+"/api/register", map[string]any{
			"nickname":     nickname,
			"email":        email,
			"password":     pw,
			"publicKeyJwk": pubJWK,
		}, nil)
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("register %s status %d: %v", nickname, r.StatusCode, body)
		}
		if reqVer, _ := body["verificationRequired"].(bool); !reqVer {
			t.Fatalf("expected verificationRequired=true for %s", nickname)
		}
		uMap, _ := body["user"].(map[string]any)
		uid, _ := uMap["id"].(string)
		if uid == "" {
			t.Fatalf("missing user id for %s", nickname)
		}

		// Must NOT be able to log in before confirming email.
		rLogin, loginBody := doJSONReq(t, cl, "POST", ts.URL+"/api/login", map[string]any{
			"identifier": email,
			"password":   pw,
		}, nil)
		if rLogin.StatusCode != http.StatusForbidden || loginBody["code"] != "email_unverified" {
			t.Fatalf("expected 403 email_unverified before confirmation, got %d %v", rLogin.StatusCode, loginBody)
		}

		// Issue fresh verification token (same mechanism the email link uses) and hit GET /api/auth/verify-email?token=...
		tok, err := st.CreateEmailVerificationToken(uid)
		if err != nil {
			t.Fatalf("create verification token: %v", err)
		}
		verifyResp, err := cl.Get(ts.URL + "/api/auth/verify-email?token=" + tok)
		if err != nil {
			t.Fatalf("verify email request: %v", err)
		}
		verifyResp.Body.Close()
		if verifyResp.StatusCode != http.StatusOK {
			t.Fatalf("verify email status %d", verifyResp.StatusCode)
		}

		// Now login must succeed!
		rLogin, loginBody = doJSONReq(t, cl, "POST", ts.URL+"/api/login", map[string]any{
			"identifier": email,
			"password":   pw,
		}, nil)
		if rLogin.StatusCode != http.StatusOK {
			t.Fatalf("login after verify failed %d: %v", rLogin.StatusCode, loginBody)
		}
		return cl, uid
	}

	alice, aliceID := registerPublic("Alice", "alice@pub.test", "secret123")
	bob, bobID := registerPublic("Bob", "bob@pub.test", "secret123")
	carol, carolID := registerPublic("Carol", "carol@pub.test", "secret123")

	// 3. On a public endpoint, users must NOT see other registered users by default.
	rContacts, cBody := doJSONReq(t, alice, "GET", ts.URL+"/api/contacts", nil, nil)
	if rContacts.StatusCode != 200 {
		t.Fatalf("alice GET /api/contacts status %d", rContacts.StatusCode)
	}
	if list, _ := cBody["contacts"].([]any); len(list) != 0 {
		t.Fatalf("expected 0 default visible contacts on public endpoint, got %d: %v", len(list), list)
	}

	// Strangers cannot open DMs or add each other to groups directly.
	rDM, _ := doJSONReq(t, alice, "POST", ts.URL+"/api/conversations/dm", map[string]any{"peerId": bobID}, nil)
	if rDM.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 opening DM to non-contact on public endpoint, got %d", rDM.StatusCode)
	}
	rGrp, _ := doJSONReq(t, alice, "POST", ts.URL+"/api/conversations/group", map[string]any{
		"title":   "Secret Club",
		"members": []map[string]any{{"userId": bobID}},
	}, nil)
	if rGrp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 creating group with non-contact on public endpoint, got %d", rGrp.StatusCode)
	}

	// 4. Alice discovers/requests Bob using Bob's registration email.
	rReq, reqBody := doJSONReq(t, alice, "POST", ts.URL+"/api/contacts/request-by-email", map[string]any{
		"email": "BOB@pub.test",
	}, nil)
	if rReq.StatusCode != http.StatusCreated {
		t.Fatalf("request-by-email unexpected: %d %v", rReq.StatusCode, reqBody)
	}
	reqObj, _ := reqBody["request"].(map[string]any)
	if reqObj["status"] != "pending" {
		t.Fatalf("expected pending request, got %v", reqObj)
	}

	// Bob sees Alice's incoming contact request.
	rList, listBody := doJSONReq(t, bob, "GET", ts.URL+"/api/contacts/requests", nil, nil)
	if rList.StatusCode != 200 {
		t.Fatalf("bob list requests status %d", rList.StatusCode)
	}
	incoming, _ := listBody["incoming"].([]any)
	if len(incoming) != 1 {
		t.Fatalf("expected 1 incoming request for Bob, got %d", len(incoming))
	}
	req1ID := incoming[0].(map[string]any)["id"].(string)

	// Bob chooses to IGNORE the request first.
	rIgn, _ := doJSONReq(t, bob, "POST", ts.URL+"/api/contacts/requests/"+req1ID+"/respond", map[string]any{"accept": false}, nil)
	if rIgn.StatusCode != 200 {
		t.Fatalf("ignore request status %d", rIgn.StatusCode)
	}
	// Still cannot DM after ignore.
	rDM, _ = doJSONReq(t, alice, "POST", ts.URL+"/api/conversations/dm", map[string]any{"peerId": bobID}, nil)
	if rDM.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 after ignored request, got %d", rDM.StatusCode)
	}

	// Alice requests again; Bob ACCEPTS.
	rReq, _ = doJSONReq(t, alice, "POST", ts.URL+"/api/contacts/request-by-email", map[string]any{"email": "bob@pub.test"}, nil)
	if rReq.StatusCode != http.StatusCreated {
		t.Fatalf("second request-by-email status %d", rReq.StatusCode)
	}
	_, listBody = doJSONReq(t, bob, "GET", ts.URL+"/api/contacts/requests", nil, nil)
	req2ID := listBody["incoming"].([]any)[0].(map[string]any)["id"].(string)
	rAcc, accBody := doJSONReq(t, bob, "POST", ts.URL+"/api/contacts/requests/"+req2ID+"/respond", map[string]any{"accept": true}, nil)
	if rAcc.StatusCode != 200 || accBody["accepted"] != true {
		t.Fatalf("accept request unexpected: %d %v", rAcc.StatusCode, accBody)
	}

	// Now Alice sees Bob in contacts (with verified == false before QR scan) and can open DM.
	_, cBody = doJSONReq(t, alice, "GET", ts.URL+"/api/contacts", nil, nil)
	aliceContacts := cBody["contacts"].([]any)
	if len(aliceContacts) != 1 {
		t.Fatalf("expected 1 contact for Alice after acceptance, got %d", len(aliceContacts))
	}
	bobEntry := aliceContacts[0].(map[string]any)
	if bobEntry["id"] != bobID {
		t.Fatalf("expected Bob in Alice contacts, got %v", bobEntry)
	}
	if v, _ := bobEntry["verified"].(bool); v {
		t.Fatalf("expected Bob verified=false before in-person QR scan")
	}

	// 5. In-person QR verification of an EXISTING chat partner (Alice scans Bob's QR).
	rQR, bobQR := doJSONReq(t, bob, "GET", ts.URL+"/api/contacts/my-qr", nil, nil)
	if rQR.StatusCode != 200 {
		t.Fatalf("bob my-qr status %d", rQR.StatusCode)
	}
	bobPayload, _ := bobQR["qrText"].(string)
	if !strings.HasPrefix(bobPayload, "onlyus://contact?") {
		t.Fatalf("unexpected QR payload: %q", bobPayload)
	}

	// Tampered fingerprint must be rejected!
	parsedQR, err := url.Parse(bobPayload)
	if err != nil {
		t.Fatalf("parse bob QR: %v", err)
	}
	qTampered := parsedQR.Query()
	qTampered.Set("fp", "0000000000000000")
	parsedQR.RawQuery = qTampered.Encode()
	rBadQR, _ := doJSONReq(t, alice, "POST", ts.URL+"/api/contacts/qr-scan", map[string]any{"qrText": parsedQR.String()}, nil)
	if rBadQR.StatusCode < 400 {
		t.Fatalf("expected error for mismatched QR key fingerprint, got %d", rBadQR.StatusCode)
	}

	// Valid QR scan verifies Bob for Alice!
	rScan, scanBody := doJSONReq(t, alice, "POST", ts.URL+"/api/contacts/qr-scan", map[string]any{"qrText": bobPayload}, nil)
	if rScan.StatusCode != 200 || scanBody["verified"] != true {
		t.Fatalf("alice scan bob QR status %d: %v", rScan.StatusCode, scanBody)
	}

	// Alice now sees verified=true (shield!) for Bob in contacts & conversations; Bob still sees verified=false for Alice until Bob scans Alice's QR.
	_, cBody = doJSONReq(t, alice, "GET", ts.URL+"/api/contacts", nil, nil)
	if !cBody["contacts"].([]any)[0].(map[string]any)["verified"].(bool) {
		t.Fatalf("expected Alice to see Bob verified=true after scanning Bob's QR")
	}
	_, convsBody := doJSONReq(t, alice, "GET", ts.URL+"/api/conversations", nil, nil)
	aliceConvs := convsBody["conversations"].([]any)
	if len(aliceConvs) != 1 || aliceConvs[0].(map[string]any)["peer"].(map[string]any)["verified"] != true {
		t.Fatalf("expected Alice DM conversation peer.verified=true, got %v", aliceConvs)
	}
	_, bobContactsBody := doJSONReq(t, bob, "GET", ts.URL+"/api/contacts", nil, nil)
	if v, _ := bobContactsBody["contacts"].([]any)[0].(map[string]any)["verified"].(bool); v {
		t.Fatalf("expected Bob to still see Alice verified=false until Bob scans Alice's QR")
	}
	_ = aliceID

	// 6. Brand-new contact on Public Endpoint via in-person QR scan (Alice scans Carol's QR directly!).
	_, carolQR := doJSONReq(t, carol, "GET", ts.URL+"/api/contacts/my-qr", nil, nil)
	carolPayload := carolQR["qrText"].(string)
	rScanCarol, scanCarolBody := doJSONReq(t, alice, "POST", ts.URL+"/api/contacts/qr-scan", map[string]any{"qrText": carolPayload}, nil)
	if rScanCarol.StatusCode != 200 || scanCarolBody["verified"] != true {
		t.Fatalf("alice scan carol QR status %d: %v", rScanCarol.StatusCode, scanCarolBody)
	}
	if scanCarolBody["conversation"] == nil {
		t.Fatalf("expected DM conversation returned after scanning Carol's QR")
	}

	// Verify Alice now has 2 contacts (Bob and Carol), both with verified=true!
	_, cBody = doJSONReq(t, alice, "GET", ts.URL+"/api/contacts", nil, nil)
	aliceContacts = cBody["contacts"].([]any)
	if len(aliceContacts) != 2 {
		t.Fatalf("expected 2 contacts for Alice, got %d", len(aliceContacts))
	}
	foundCarolVerified := false
	for _, item := range aliceContacts {
		m := item.(map[string]any)
		if m["id"] == carolID && m["verified"] == true {
			foundCarolVerified = true
		}
	}
	if !foundCarolVerified {
		t.Fatalf("expected Carol to be present and verified=true in Alice's contacts")
	}
}
