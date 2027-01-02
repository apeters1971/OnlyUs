package store

import (
	"path/filepath"
	"testing"
)

func TestGroupPollVoteAndClose(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "mapp.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	alice, err := st.CreateUser(CreateUserInput{Email: "alice@example.com", Handle: "alice", Nickname: "Alice", Password: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	bob, err := st.CreateUser(CreateUserInput{Email: "bob@example.com", Handle: "bob", Nickname: "Bob", Password: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	carol, err := st.CreateUser(CreateUserInput{Email: "carol@example.com", Handle: "carol", Nickname: "Carol", Password: "secret"})
	if err != nil {
		t.Fatal(err)
	}

	grp, err := st.CreateGroup("", alice.ID, "Friday Plans", false, []MemberKeyInput{
		{UserID: alice.ID, EncryptedKey: "wk-a", IV: "iv-a"},
		{UserID: bob.ID, EncryptedKey: "wk-b", IV: "iv-b"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1:1 DM should reject polls
	dm, err := st.EnsureDM(alice.ID, bob.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddMessage(AddMessageInput{
		ConversationID: dm.ID,
		SenderID:       alice.ID,
		E2EE:           true,
		IV:             "iv-dm-poll",
		Ciphertext:     "ct-dm-poll",
		Kind:           "poll",
	}); err == nil {
		t.Fatalf("expected error creating poll in 1:1 DM")
	}

	msg, err := st.AddMessage(AddMessageInput{
		ConversationID: grp.ID,
		SenderID:       alice.ID,
		E2EE:           true,
		IV:             "iv-poll",
		Ciphertext:     "ct-poll",
		Kind:           "poll",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Non-member cannot vote
	if _, err := st.VotePoll(grp.ID, msg.ID, carol.ID, 0, false); err != ErrForbidden {
		t.Fatalf("expected ErrForbidden for non-member, got %v", err)
	}

	// Single-choice: Alice votes option 0, then switches to option 1
	m1, err := st.VotePoll(grp.ID, msg.ID, alice.ID, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(m1.PollVotes) != 1 || m1.PollVotes[0].OptionIdx != 0 || m1.PollVotes[0].Count != 1 || !m1.PollVotes[0].Mine {
		t.Fatalf("unexpected votes after first vote: %+v", m1.PollVotes)
	}

	m2, err := st.VotePoll(grp.ID, msg.ID, alice.ID, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(m2.PollVotes) != 1 || m2.PollVotes[0].OptionIdx != 1 || m2.PollVotes[0].Count != 1 || !m2.PollVotes[0].Mine {
		t.Fatalf("single-choice switch should replace prior vote, got %+v", m2.PollVotes)
	}

	// Bob votes option 1 AND option 2 with allowMultiple=true
	if _, err := st.VotePoll(grp.ID, msg.ID, bob.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	m3, err := st.VotePoll(grp.ID, msg.ID, bob.ID, 2, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(m3.PollVotes) != 2 {
		t.Fatalf("expected 2 options with votes, got %+v", m3.PollVotes)
	}
	if m3.PollVotes[0].OptionIdx != 1 || m3.PollVotes[0].Count != 2 || !m3.PollVotes[0].Mine {
		t.Fatalf("expected option 1 count=2 mine=true for Bob, got %+v", m3.PollVotes[0])
	}
	if m3.PollVotes[1].OptionIdx != 2 || m3.PollVotes[1].Count != 1 || !m3.PollVotes[1].Mine {
		t.Fatalf("expected option 2 count=1 mine=true for Bob, got %+v", m3.PollVotes[1])
	}

	// Viewer-specific Mine flag for Alice (voted only option 1)
	aliceView, err := st.GetMessage(msg.ID, alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !aliceView.PollVotes[0].Mine || aliceView.PollVotes[1].Mine {
		t.Fatalf("expected Mine=true on opt 1 and Mine=false on opt 2 for Alice, got %+v", aliceView.PollVotes)
	}

	// Toggle off Bob's vote on option 2
	m4, err := st.VotePoll(grp.ID, msg.ID, bob.ID, 2, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(m4.PollVotes) != 1 {
		t.Fatalf("expected option 2 removed after toggle off, got %+v", m4.PollVotes)
	}

	// Non-creator / non-admin Bob cannot close Alice's poll
	if _, err := st.ClosePoll(grp.ID, msg.ID, bob.ID); err != ErrForbidden {
		t.Fatalf("expected ErrForbidden for non-creator close, got %v", err)
	}

	// Creator Alice closes poll with multiple final results + optional comment -> blocks further votes
	closedMsg, err := st.ClosePollWithResult(grp.ID, msg.ID, alice.ID, ClosePollInput{
		FinalOptions: []int{2, 0, 2},
		Comment:      "Let's meet on both days!",
		CommentCT:    "ct-comment-blob",
		CommentIV:    "iv-comment-12",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !closedMsg.PollClosed {
		t.Fatalf("expected PollClosed=true")
	}
	if closedMsg.PollClosedBy != alice.ID {
		t.Fatalf("expected PollClosedBy=%s, got %s", alice.ID, closedMsg.PollClosedBy)
	}
	if len(closedMsg.PollFinalOptions) != 2 || closedMsg.PollFinalOptions[0] != 0 || closedMsg.PollFinalOptions[1] != 2 {
		t.Fatalf("expected deduplicated sorted PollFinalOptions [0 2], got %v", closedMsg.PollFinalOptions)
	}
	if closedMsg.PollCloseComment != "Let's meet on both days!" || closedMsg.PollCloseCommentCT != "ct-comment-blob" || closedMsg.PollCloseCommentIV != "iv-comment-12" {
		t.Fatalf("unexpected closing comment fields: %+v", closedMsg)
	}
	if _, err := st.VotePoll(grp.ID, msg.ID, bob.ID, 0, false); err == nil {
		t.Fatalf("expected error voting on closed poll")
	}

	// Regular text message should NOT appear in ListConversationPolls
	if _, err := st.AddMessage(AddMessageInput{
		ConversationID: grp.ID,
		SenderID:       alice.ID,
		E2EE:           true,
		IV:             "iv-txt",
		Ciphertext:     "ct-txt",
		Kind:           "text",
	}); err != nil {
		t.Fatal(err)
	}
	pollsOnly, err := st.ListConversationPolls(grp.ID, alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(pollsOnly) != 1 || pollsOnly[0].ID != msg.ID || !pollsOnly[0].PollClosed {
		t.Fatalf("expected exactly 1 closed poll from ListConversationPolls, got %+v", pollsOnly)
	}
}
