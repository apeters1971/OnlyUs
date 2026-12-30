package api

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type webauthnChallengeEntry struct {
	UserID    string
	Challenge string // base64url (raw, no padding)
	Purpose   string // "register" | "backup" | "unlock"
	RPID      string
	ExpiresAt time.Time
}

func requestRPID(r *http.Request) string {
	host := r.Host
	if o := strings.TrimSpace(r.Header.Get("Origin")); o != "" {
		if u, err := url.Parse(o); err == nil && u.Hostname() != "" {
			return strings.ToLower(u.Hostname())
		}
	}
	if h, _, err := net.SplitHostPort(host); err == nil && h != "" {
		return strings.ToLower(h)
	}
	return strings.ToLower(strings.TrimSpace(host))
}

func newWebAuthnChallenge() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func decodeBase64Any(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.URLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.StdEncoding.DecodeString(s)
}

func (s *Server) storeWebAuthnChallenge(userID, purpose, rpID string) (string, error) {
	ch, err := newWebAuthnChallenge()
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	s.bioMu.Lock()
	defer s.bioMu.Unlock()
	if s.bioChallenges == nil {
		s.bioChallenges = make(map[string]webauthnChallengeEntry)
	}
	// Prune expired challenges
	for k, v := range s.bioChallenges {
		if now.After(v.ExpiresAt) {
			delete(s.bioChallenges, k)
		}
	}
	s.bioChallenges[ch] = webauthnChallengeEntry{
		UserID:    userID,
		Challenge: ch,
		Purpose:   purpose,
		RPID:      rpID,
		ExpiresAt: now.Add(3 * time.Minute),
	}
	return ch, nil
}

func (s *Server) consumeWebAuthnChallenge(ch, userID, purpose string) (webauthnChallengeEntry, bool) {
	s.bioMu.Lock()
	defer s.bioMu.Unlock()
	entry, ok := s.bioChallenges[ch]
	if !ok {
		return webauthnChallengeEntry{}, false
	}
	delete(s.bioChallenges, ch)
	if entry.UserID != userID || entry.Purpose != purpose || time.Now().UTC().After(entry.ExpiresAt) {
		return webauthnChallengeEntry{}, false
	}
	return entry, true
}

func (s *Server) handleVerifyPassword(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &in); err != nil || in.Password == "" {
		writeError(w, http.StatusBadRequest, "password is required")
		return
	}
	if err := s.Store.VerifyUserPassword(u.ID, in.Password); err != nil {
		writeError(w, http.StatusUnauthorized, "incorrect account password")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListBiometricCredentials(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	creds, err := s.Store.ListWebAuthnCredentials(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"credentials": creds})
}

func (s *Server) handleDeleteBiometricCredential(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.Store.DeleteWebAuthnCredential(r.PathValue("id"), u.ID); err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBiometricRegisterBegin(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	rpID := requestRPID(r)
	ch, err := s.storeWebAuthnChallenge(u.ID, "register", rpID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate challenge")
		return
	}
	creds, _ := s.Store.ListWebAuthnCredentials(u.ID)
	exclude := make([]string, 0, len(creds))
	for _, c := range creds {
		exclude = append(exclude, c.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"challenge":          ch,
		"rpId":               rpID,
		"rpName":             "OnlyUs",
		"userId":             base64.RawURLEncoding.EncodeToString([]byte(u.ID)),
		"userName":           u.Email,
		"userDisplayName":    u.Nickname,
		"excludeCredentials": exclude,
	})
}

func (s *Server) handleBiometricRegisterFinish(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		ID             string `json:"id"`
		Label          string `json:"label"`
		ClientDataJSON string `json:"clientDataJSON"`
		AuthData       string `json:"authenticatorData"`
		SPKIDer        string `json:"spkiDer"`
		Alg            int    `json:"alg"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	cdBytes, err := decodeBase64Any(in.ClientDataJSON)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid clientDataJSON")
		return
	}
	var cd struct {
		Type      string `json:"type"`
		Challenge string `json:"challenge"`
		Origin    string `json:"origin"`
	}
	if err := json.Unmarshal(cdBytes, &cd); err != nil || cd.Type != "webauthn.create" {
		writeError(w, http.StatusBadRequest, "invalid WebAuthn ceremony type")
		return
	}
	entry, ok := s.consumeWebAuthnChallenge(cd.Challenge, u.ID, "register")
	if !ok {
		writeError(w, http.StatusBadRequest, "challenge expired or invalid")
		return
	}
	if in.AuthData != "" {
		authBytes, err := decodeBase64Any(in.AuthData)
		if err != nil || len(authBytes) < 37 {
			writeError(w, http.StatusBadRequest, "invalid authenticatorData")
			return
		}
		if err := verifyRPIDHashAndFlags(authBytes, entry.RPID, cd.Origin); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	spkiBytes, err := decodeBase64Any(in.SPKIDer)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid public key encoding")
		return
	}
	pub, err := x509.ParsePKIXPublicKey(spkiBytes)
	if err != nil {
		writeError(w, http.StatusBadRequest, "unsupported public key format")
		return
	}
	switch pub.(type) {
	case *ecdsa.PublicKey, *rsa.PublicKey:
	default:
		writeError(w, http.StatusBadRequest, "only ECDSA (ES256) and RSA (RS256) platform authenticators are supported")
		return
	}

	cred, err := s.Store.CreateWebAuthnCredential(
		u.ID,
		in.ID,
		in.Label,
		base64.StdEncoding.EncodeToString(spkiBytes),
		in.Alg,
	)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"credential": cred})
}

func (s *Server) handleBiometricVerifyBegin(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Purpose string `json:"purpose"` // "backup" | "unlock"
	}
	_ = readJSON(r, &in)
	purpose := in.Purpose
	if purpose != "unlock" {
		purpose = "backup"
	}
	creds, err := s.Store.ListWebAuthnCredentials(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if len(creds) == 0 {
		writeError(w, http.StatusNotFound, "no biometric authenticator registered for this account")
		return
	}
	rpID := requestRPID(r)
	ch, err := s.storeWebAuthnChallenge(u.ID, purpose, rpID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate challenge")
		return
	}
	allow := make([]string, 0, len(creds))
	for _, c := range creds {
		allow = append(allow, c.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"challenge":        ch,
		"rpId":             rpID,
		"purpose":          purpose,
		"allowCredentials": allow,
	})
}

func (s *Server) handleBiometricVerifyFinish(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		ID             string `json:"id"`
		Purpose        string `json:"purpose"`
		ClientDataJSON string `json:"clientDataJSON"`
		AuthData       string `json:"authenticatorData"`
		Signature      string `json:"signature"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	purpose := in.Purpose
	if purpose != "unlock" {
		purpose = "backup"
	}
	cdBytes, err := decodeBase64Any(in.ClientDataJSON)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid clientDataJSON")
		return
	}
	var cd struct {
		Type      string `json:"type"`
		Challenge string `json:"challenge"`
		Origin    string `json:"origin"`
	}
	if err := json.Unmarshal(cdBytes, &cd); err != nil || cd.Type != "webauthn.get" {
		writeError(w, http.StatusBadRequest, "invalid WebAuthn assertion type")
		return
	}
	entry, ok := s.consumeWebAuthnChallenge(cd.Challenge, u.ID, purpose)
	if !ok {
		writeError(w, http.StatusBadRequest, "biometric challenge expired or invalid")
		return
	}
	cred, err := s.Store.GetWebAuthnCredential(in.ID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	authBytes, err := decodeBase64Any(in.AuthData)
	if err != nil || len(authBytes) < 37 {
		writeError(w, http.StatusBadRequest, "invalid authenticatorData")
		return
	}
	if err := verifyRPIDHashAndFlags(authBytes, entry.RPID, cd.Origin); err != nil {
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	}
	sigBytes, err := decodeBase64Any(in.Signature)
	if err != nil || len(sigBytes) == 0 {
		writeError(w, http.StatusBadRequest, "invalid signature")
		return
	}

	// Verify cryptographic signature over authenticatorData || SHA-256(clientDataJSON)
	spkiBytes, err := base64.StdEncoding.DecodeString(cred.SPKIDer)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "corrupt stored public key")
		return
	}
	pub, err := x509.ParsePKIXPublicKey(spkiBytes)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "corrupt stored public key")
		return
	}
	clientHash := sha256.Sum256(cdBytes)
	signedData := make([]byte, 0, len(authBytes)+len(clientHash))
	signedData = append(signedData, authBytes...)
	signedData = append(signedData, clientHash[:]...)
	digest := sha256.Sum256(signedData)

	verified := false
	switch k := pub.(type) {
	case *ecdsa.PublicKey:
		verified = ecdsa.VerifyASN1(k, digest[:], sigBytes)
	case *rsa.PublicKey:
		verified = rsa.VerifyPKCS1v15(k, crypto.SHA256, digest[:], sigBytes) == nil
	}
	if !verified {
		writeError(w, http.StatusUnauthorized, "biometric signature verification failed")
		return
	}

	signCount := binary.BigEndian.Uint32(authBytes[33:37])
	if cred.SignCount > 0 && signCount > 0 && signCount <= cred.SignCount {
		writeError(w, http.StatusUnauthorized, "authenticator sign counter did not advance")
		return
	}
	_ = s.Store.TouchWebAuthnCredential(cred.ID, u.ID, signCount)

	writeJSON(w, http.StatusOK, map[string]any{
		"verified":     true,
		"purpose":      purpose,
		"credentialId": cred.ID,
		"deviceLabel":  cred.Label,
		"signedAt":     time.Now().UTC().Format(time.RFC3339),
	})
}

func verifyRPIDHashAndFlags(authBytes []byte, expectedRPID, origin string) error {
	// Flags byte is at offset 32: bit 0 = User Present (UP), bit 2 = User Verified (UV)
	flags := authBytes[32]
	if (flags & 0x01) == 0 {
		return fmt.Errorf("user presence flag missing")
	}
	if (flags & 0x04) == 0 {
		return fmt.Errorf("biometric user verification (UV) required")
	}
	rpHash := authBytes[:32]
	wantHash := sha256.Sum256([]byte(expectedRPID))
	if subtle.ConstantTimeCompare(rpHash, wantHash[:]) == 1 {
		return nil
	}
	// Also check origin hostname in case reverse-proxy Host differed from browser Origin
	if u, err := url.Parse(origin); err == nil && u.Hostname() != "" {
		altHash := sha256.Sum256([]byte(strings.ToLower(u.Hostname())))
		if subtle.ConstantTimeCompare(rpHash, altHash[:]) == 1 {
			return nil
		}
	}
	return fmt.Errorf("RP ID hash mismatch")
}
