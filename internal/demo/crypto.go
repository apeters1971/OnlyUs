package demo

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"

	"golang.org/x/crypto/hkdf"
)

const e2eeSalt = "mapp-e2ee-v1"

type ECJWK struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

func GenerateKeyPair() (*ecdh.PrivateKey, string, error) {
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, "", err
	}
	jwk, err := PublicKeyToJWK(priv.PublicKey())
	if err != nil {
		return nil, "", err
	}
	return priv, jwk, nil
}

func PublicKeyToJWK(pub *ecdh.PublicKey) (string, error) {
	raw := pub.Bytes()
	if len(raw) != 65 || raw[0] != 0x04 {
		return "", fmt.Errorf("unexpected P-256 public key format")
	}
	j := ECJWK{
		Kty: "EC",
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(raw[1:33]),
		Y:   base64.RawURLEncoding.EncodeToString(raw[33:65]),
	}
	b, err := json.Marshal(j)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func ParsePublicKeyJWK(jwkStr string) (*ecdh.PublicKey, error) {
	var j ECJWK
	if err := json.Unmarshal([]byte(jwkStr), &j); err != nil {
		return nil, fmt.Errorf("invalid public key JWK: %w", err)
	}
	if j.Kty != "EC" || j.Crv != "P-256" {
		return nil, fmt.Errorf("unsupported key curve %s/%s", j.Kty, j.Crv)
	}
	x, err := base64.RawURLEncoding.DecodeString(j.X)
	if err != nil {
		return nil, fmt.Errorf("invalid JWK x: %w", err)
	}
	y, err := base64.RawURLEncoding.DecodeString(j.Y)
	if err != nil {
		return nil, fmt.Errorf("invalid JWK y: %w", err)
	}
	if len(x) > 32 || len(y) > 32 {
		return nil, fmt.Errorf("invalid P-256 coordinates")
	}
	uncompressed := make([]byte, 65)
	uncompressed[0] = 0x04
	copy(uncompressed[1+(32-len(x)):33], x)
	copy(uncompressed[33+(32-len(y)):65], y)
	return ecdh.P256().NewPublicKey(uncompressed)
}

func DeriveConversationKey(priv *ecdh.PrivateKey, peerPubJWK, conversationID string) ([]byte, error) {
	peerPub, err := ParsePublicKeyJWK(peerPubJWK)
	if err != nil {
		return nil, err
	}
	secret, err := priv.ECDH(peerPub)
	if err != nil {
		return nil, err
	}
	r := hkdf.New(sha256.New, secret, []byte(e2eeSalt), []byte(conversationID))
	key := make([]byte, 32)
	if _, err := io.ReadFull(r, key); err != nil {
		return nil, err
	}
	return key, nil
}

func EncryptBytes(key, plaintext, aad []byte) (ivB64 string, ciphertext []byte, err error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", nil, err
	}
	iv := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(iv); err != nil {
		return "", nil, err
	}
	ct := gcm.Seal(nil, iv, plaintext, aad)
	return base64.StdEncoding.EncodeToString(iv), ct, nil
}

func DecryptBytes(key []byte, ivB64 string, ciphertext, aad []byte) ([]byte, error) {
	iv, err := base64.StdEncoding.DecodeString(ivB64)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, iv, ciphertext, aad)
}

func EncryptJSON(key []byte, conversationID string, payload any) (ivB64, ctB64 string, err error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", "", err
	}
	ivB64, ct, err := EncryptBytes(key, raw, []byte(conversationID))
	if err != nil {
		return "", "", err
	}
	return ivB64, base64.StdEncoding.EncodeToString(ct), nil
}

func DecryptJSON(key []byte, conversationID, ivB64, ctB64 string, out any) error {
	ct, err := base64.StdEncoding.DecodeString(ctB64)
	if err != nil {
		return err
	}
	plain, err := DecryptBytes(key, ivB64, ct, []byte(conversationID))
	if err != nil {
		return err
	}
	return json.Unmarshal(plain, out)
}
