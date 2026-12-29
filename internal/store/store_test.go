package store

import (
	"bytes"
	"path/filepath"
	"testing"
)

func TestStoreLifecycle(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "mapp.db"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer st.Close()

	alice, err := st.CreateUser(CreateUserInput{
		Nickname: "Alice",
		Email:    "alice@example.com",
		Password: "secret123",
	})
	if err != nil {
		t.Fatalf("create alice: %v", err)
	}
	bob, err := st.CreateUser(CreateUserInput{
		Nickname: "Bob",
		Email:    "bob@example.com",
		Password: "secret456",
	})
	if err != nil {
		t.Fatalf("create bob: %v", err)
	}

	if _, err := st.Authenticate("alice@example.com", "secret123"); err != nil {
		t.Fatalf("auth alice: %v", err)
	}
	if _, err := st.Authenticate(alice.Handle, "wrong"); err == nil {
		t.Fatalf("expected auth failure on wrong password")
	}

	conv, err := st.EnsureDM(alice.ID, bob.ID)
	if err != nil {
		t.Fatalf("ensure dm: %v", err)
	}
	if conv.Peer == nil || conv.Peer.ID != bob.ID {
		t.Fatalf("expected peer bob, got %+v", conv.Peer)
	}

	mediaID, n, err := st.SaveMediaBlob(bytes.NewReader([]byte("encrypted-blob-bytes")))
	if err != nil || n == 0 {
		t.Fatalf("save media: %v", err)
	}

	msg, err := st.AddMessage(AddMessageInput{
		ConversationID: conv.ID,
		SenderID:       alice.ID,
		E2EE:           true,
		IV:             "iv123",
		Ciphertext:     "ct123",
		Kind:           "image",
		MediaID:        mediaID,
		MediaIV:        "miv123",
		MediaMIME:      "image/png",
		MediaSize:      n,
	})
	if err != nil {
		t.Fatalf("add msg: %v", err)
	}

	if _, err := st.MediaBlobPath(conv.ID, mediaID, bob.ID); err != nil {
		t.Fatalf("bob should access media: %v", err)
	}

	reacted, err := st.ToggleReaction(conv.ID, msg.ID, bob.ID, "👍")
	if err != nil || len(reacted.Reactions) != 1 || reacted.Reactions[0].Count != 1 {
		t.Fatalf("react: %+v err=%v", reacted.Reactions, err)
	}

	edited, err := st.EditMessage(conv.ID, msg.ID, alice.ID, "iv2", "ct2")
	if err != nil || edited.Ciphertext != "ct2" || edited.EditedAt == nil {
		t.Fatalf("edit: %+v err=%v", edited, err)
	}

	deleted, err := st.DeleteMessage(conv.ID, msg.ID, alice.ID)
	if err != nil || !deleted.Deleted {
		t.Fatalf("delete: %+v err=%v", deleted, err)
	}
}
