package demo

import (
	"testing"
)

func TestECDHAndAESGCMRoundtrip(t *testing.T) {
	alicePriv, alicePub, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("alice keypair: %v", err)
	}
	bobPriv, bobPub, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("bob keypair: %v", err)
	}
	convID := "dm:alice:bob"

	keyA, err := DeriveConversationKey(alicePriv, bobPub, convID)
	if err != nil {
		t.Fatalf("derive A: %v", err)
	}
	keyB, err := DeriveConversationKey(bobPriv, alicePub, convID)
	if err != nil {
		t.Fatalf("derive B: %v", err)
	}
	if string(keyA) != string(keyB) {
		t.Fatalf("derived conversation keys differ")
	}

	in := Payload{Kind: "text", Text: "Hello P2P E2EE 🔒⚡", ReplyTo: "m1"}
	iv, ct, err := EncryptJSON(keyA, convID, in)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	var out Payload
	if err := DecryptJSON(keyB, convID, iv, ct, &out); err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if out.Text != in.Text || out.ReplyTo != in.ReplyTo {
		t.Fatalf("mismatch: got %+v want %+v", out, in)
	}

	// Wrong AAD (conversation ID) must fail authentication
	if err := DecryptJSON(keyB, "dm:other:conv", iv, ct, &out); err == nil {
		t.Fatalf("expected AAD mismatch to fail")
	}
}

func TestDemoMediaGenerators(t *testing.T) {
	wav, dur := SynthesizeChimeWAV()
	if len(wav) < 1000 || string(wav[:4]) != "RIFF" || dur <= 0 {
		t.Fatalf("invalid synthesized WAV: len=%d dur=%d", len(wav), dur)
	}
	png := GenerateDemoPhotoPNG()
	if len(png) < 1000 || string(png[1:4]) != "PNG" {
		t.Fatalf("invalid generated photo PNG: len=%d", len(png))
	}
	av := GenerateAvatarPNG()
	if len(av) < 500 || string(av[1:4]) != "PNG" {
		t.Fatalf("invalid generated avatar PNG: len=%d", len(av))
	}
}
