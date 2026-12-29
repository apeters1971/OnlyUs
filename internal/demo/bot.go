package demo

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/apeters/mapp/internal/ai"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
)

const demoPrivSettingKey = "demo_private_key_raw"

// Payload is the decrypted JSON structure inside an E2EE message envelope.
type Payload struct {
	Kind       string `json:"kind"`
	Text       string `json:"text,omitempty"`
	Caption    string `json:"caption,omitempty"`
	FileName   string `json:"fileName,omitempty"`
	FileSize   int64  `json:"fileSize,omitempty"`
	MIME       string `json:"mime,omitempty"`
	DurationMs int    `json:"durationMs,omitempty"`
	Transcript string `json:"transcript,omitempty"`
	ReplyTo    string `json:"replyTo,omitempty"`
}

type Bot struct {
	store *store.Store
	hub   *hub.Hub
	mu    sync.RWMutex
	user  store.User
	priv  *ecdh.PrivateKey
}

func Ensure(st *store.Store, h *hub.Hub) (*Bot, error) {
	priv, pubJWK, err := loadOrCreateKey(st)
	if err != nil {
		return nil, err
	}
	settings := st.Settings()
	u, err := st.DemoUser()
	if err == store.ErrNotFound {
		u, err = st.CreateUser(store.CreateUserInput{
			Handle:       "nova",
			Nickname:     settings.DemoName,
			Email:        "nova@demo.mapp.local",
			Bio:          settings.DemoBio,
			IsDemo:       true,
			PublicKeyJWK: pubJWK,
		})
		if err != nil {
			return nil, err
		}
		_ = st.SetUserPhotoBytes(u.ID, "image/png", GenerateAvatarPNG())
		u, _ = st.UserByID(u.ID)
	} else if err != nil {
		return nil, err
	} else {
		if u.PublicKeyJWK != pubJWK {
			u, err = st.SetUserKeys(u.ID, pubJWK, "")
			if err != nil {
				return nil, err
			}
		}
		if !u.HasPhoto {
			_ = st.SetUserPhotoBytes(u.ID, "image/png", GenerateAvatarPNG())
			u, _ = st.UserByID(u.ID)
		}
	}
	return &Bot{store: st, hub: h, user: u, priv: priv}, nil
}

func loadOrCreateKey(st *store.Store) (*ecdh.PrivateKey, string, error) {
	saved := st.GetSetting(demoPrivSettingKey, "")
	if saved != "" {
		raw, err := base64.StdEncoding.DecodeString(saved)
		if err == nil {
			if priv, err := ecdh.P256().NewPrivateKey(raw); err == nil {
				jwk, err := PublicKeyToJWK(priv.PublicKey())
				if err == nil {
					return priv, jwk, nil
				}
			}
		}
	}
	priv, jwk, err := GenerateKeyPair()
	if err != nil {
		return nil, "", err
	}
	if err := st.SetSetting(demoPrivSettingKey, base64.StdEncoding.EncodeToString(priv.Bytes())); err != nil {
		return nil, "", err
	}
	return priv, jwk, nil
}

func (b *Bot) UserID() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.user.ID
}

func (b *Bot) RefreshUser() {
	if u, err := b.store.DemoUser(); err == nil {
		b.mu.Lock()
		b.user = u
		b.mu.Unlock()
	}
}

func (b *Bot) Enabled() bool {
	return b.store.Settings().DemoEnabled
}

// WelcomeUser ensures a DM exists with the demo user and sends an E2EE welcome message once the user has uploaded their public key.
func (b *Bot) WelcomeUser(peer store.User) {
	if !b.Enabled() || peer.IsDemo || peer.PublicKeyJWK == "" {
		return
	}
	conv, err := b.store.EnsureDM(b.UserID(), peer.ID)
	if err != nil {
		return
	}
	msgs, err := b.store.ListMessages(conv.ID, peer.ID, 5)
	if err != nil || len(msgs) > 0 {
		return
	}
	text := fmt.Sprintf(
		"Hey %s! 👋 I'm %s, your automated demo contact running inside the Go controller.\n\n"+
			"Everything we say is End-to-End Encrypted (ECDH P-256 + AES-256-GCM) 🔒 — and when you chat with another real user, DirectApp automatically establishes a direct WebRTC Point-to-Point channel ⚡ bypassing the server (you can even enable strict P2P-Only mode per chat so nothing ever touches the server!).\n\n"+
			"Try sending me a message, a voice note 🎙️, a camera photo/video 📷, an attachment 📎, or type /help to see demo commands!",
		peer.Nickname, b.store.Settings().DemoName,
	)
	if _, err := b.SendText(conv.ID, peer, text, ""); err != nil {
		log.Printf("demo welcome: %v", err)
	}
}

// HandleIncoming decrypts an E2EE message sent to the demo user (in a DM or Group) and updates delivery/seen receipts + replies asynchronously.
func (b *Bot) HandleIncoming(convID string, sender store.User, msg store.Message) {
	if !b.Enabled() || sender.IsDemo {
		return
	}
	if b.store.ConversationKind(convID) == "group" {
		go b.handleGroupIncoming(convID, sender, msg)
		return
	}
	if sender.PublicKeyJWK == "" {
		return
	}
	go func() {
		b.markReceipt(convID, msg.ID, "delivered")
		b.sendTyping(convID, sender.ID, true)
		defer b.sendTyping(convID, sender.ID, false)

		key, err := DeriveConversationKey(b.priv, sender.PublicKeyJWK, convID)
		if err != nil {
			log.Printf("demo derive key: %v", err)
			return
		}
		var p Payload
		if msg.E2EE {
			if err := DecryptJSON(key, convID, msg.IV, msg.Ciphertext, &p); err != nil {
				log.Printf("demo decrypt: %v", err)
				return
			}
		} else {
			p = Payload{Kind: msg.Kind, Text: msg.Ciphertext}
		}

		// Pause slightly so the animated typing & delivered->seen transition feel natural.
		time.Sleep(550 * time.Millisecond)
		b.markReceipt(convID, msg.ID, "seen")

		b.respond(convID, sender, msg, p)
	}()
}

func (b *Bot) markReceipt(convID, msgID, status string) {
	rec, err := b.store.UpdateMessageReceipt(convID, msgID, b.UserID(), status, "relay")
	if err != nil || rec.UserID == "" {
		return
	}
	members, _ := b.store.ConversationMemberIDs(convID)
	env := hub.Envelope{
		Type: "messageReceipt",
		Data: map[string]any{
			"conversationId": convID,
			"messageId":      msgID,
			"receipt":        rec,
		},
	}
	for _, mid := range members {
		b.hub.SendToUser(mid, env)
	}
}

func (b *Bot) unwrapGroupKey(convID string) ([]byte, error) {
	wk, err := b.store.WrappedGroupKeyFor(convID, b.UserID())
	if err != nil {
		return nil, err
	}
	if wk.SenderPublicKeyJWK == "" {
		return nil, fmt.Errorf("missing group key sender public key")
	}
	pairKey, err := DeriveConversationKey(b.priv, wk.SenderPublicKeyJWK, "grpkey:"+convID)
	if err != nil {
		return nil, err
	}
	encKeyBytes, err := base64.StdEncoding.DecodeString(wk.EncryptedKey)
	if err != nil {
		return nil, err
	}
	return DecryptBytes(pairKey, wk.IV, encKeyBytes, []byte("grpkey:"+convID))
}

func (b *Bot) handleGroupIncoming(convID string, sender store.User, msg store.Message) {
	// Step 1: Server -> User Device (delivered)
	time.Sleep(350 * time.Millisecond)
	b.markReceipt(convID, msg.ID, "delivered")

	// Step 2: Device -> Seen
	time.Sleep(750 * time.Millisecond)
	b.markReceipt(convID, msg.ID, "seen")

	groupKey, err := b.unwrapGroupKey(convID)
	if err != nil {
		log.Printf("demo group key unwrap (%s): %v", convID, err)
		return
	}
	var p Payload
	if msg.E2EE {
		if err := DecryptJSON(groupKey, convID, msg.IV, msg.Ciphertext, &p); err != nil {
			log.Printf("demo group decrypt: %v", err)
			return
		}
	} else {
		p = Payload{Kind: msg.Kind, Text: msg.Ciphertext}
	}

	lower := strings.ToLower(strings.TrimSpace(p.Text))
	msgs, _ := b.store.ListMessages(convID, b.UserID(), 5)
	shouldReply := len(msgs) <= 1 ||
		strings.Contains(lower, "@nova") ||
		strings.Contains(lower, "nova") ||
		strings.HasPrefix(lower, "/")
	if !shouldReply {
		return
	}

	members, _ := b.store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if mid != b.UserID() {
			b.sendTyping(convID, mid, true)
		}
	}
	defer func() {
		for _, mid := range members {
			if mid != b.UserID() {
				b.sendTyping(convID, mid, false)
			}
		}
	}()
	time.Sleep(450 * time.Millisecond)

	reply := fmt.Sprintf("Hey %s & group! 👋 I decrypted this group message with our shared AES-256-GCM Group Key 🔒. Check the status strip under your message to see Server → Device → Seen per member!", sender.Nickname)
	if lower == "/help" {
		reply = "✨ Group Demo Tips:\n• Every member under your message shows Server (☁) → User Device (📱/⚡) → Seen (✓✓).\n• Tap the status strip under any message to expand the full delivery timeline.\n• Toggle P2P-Only in the chat header pill (🔒) to disable server relay completely!"
	}
	iv, ct, err := EncryptJSON(groupKey, convID, Payload{Kind: "text", Text: reply, ReplyTo: msg.ID})
	if err != nil {
		return
	}
	outMsg, err := b.store.AddMessage(store.AddMessageInput{
		ConversationID: convID,
		SenderID:       b.UserID(),
		E2EE:           true,
		IV:             iv,
		Ciphertext:     ct,
		Kind:           "text",
		ReplyTo:        msg.ID,
	})
	if err != nil {
		return
	}
	for _, mid := range members {
		if mid != b.UserID() {
			b.hub.SendToUser(mid, hub.Envelope{Type: "messageNew", Data: outMsg})
		}
	}
}

func (b *Bot) sendTyping(convID, peerID string, active bool) {
	b.hub.SendToUser(peerID, hub.Envelope{
		Type: "typing",
		Data: map[string]any{
			"conversationId": convID,
			"userId":         b.UserID(),
			"active":         active,
		},
	})
}

func (b *Bot) react(convID, msgID, peerID, emoji string) {
	updated, err := b.store.ToggleReaction(convID, msgID, b.UserID(), emoji)
	if err != nil {
		return
	}
	// Send viewer-specific reaction state to peer
	forPeer, err := b.store.GetMessage(updated.ID, peerID)
	if err != nil {
		return
	}
	b.hub.SendToUser(peerID, hub.Envelope{Type: "messageUpdated", Data: forPeer})
}

func (b *Bot) respond(convID string, sender store.User, orig store.Message, p Payload) {
	text := strings.TrimSpace(p.Text)
	lower := strings.ToLower(text)

	// Media-specific playful replies
	switch p.Kind {
	case "voice":
		b.react(convID, orig.ID, sender.ID, "👏")
		reply := "🎙️ Got your encrypted voice note!"
		if p.DurationMs > 0 {
			reply += fmt.Sprintf(" (%.1fs)", float64(p.DurationMs)/1000.0)
		}
		if strings.TrimSpace(p.Transcript) != "" {
			reply += fmt.Sprintf("\n\nI read your transcript: “%s”", strings.TrimSpace(p.Transcript))
		} else {
			reply += "\nTip: You can tap the transcript icon or speak while recording for voice-to-text!"
		}
		_, _ = b.SendText(convID, sender, reply, orig.ID)
		return
	case "image":
		b.react(convID, orig.ID, sender.ID, "✨")
		reply := "🖼️ Nice photo! It arrived fully encrypted with AES-256-GCM."
		if p.Caption != "" {
			reply += fmt.Sprintf("\nCaption: “%s”", p.Caption)
		}
		reply += "\nWant me to send a generated encrypted photo back? Type /photo."
		_, _ = b.SendText(convID, sender, reply, orig.ID)
		return
	case "video":
		b.react(convID, orig.ID, sender.ID, "🔥")
		_, _ = b.SendText(convID, sender, "🎬 Received your encrypted video clip! Playback stays completely private on-device.", orig.ID)
		return
	case "file":
		b.react(convID, orig.ID, sender.ID, "👍")
		name := p.FileName
		if name == "" {
			name = "attachment"
		}
		_, _ = b.SendText(convID, sender, fmt.Sprintf("📎 Encrypted attachment “%s” (%s) decrypted cleanly! Type /file if you'd like me to send a sample file back.", name, humanBytes(p.FileSize)), orig.ID)
		return
	}

	// Commands
	switch {
	case lower == "/help" || lower == "help" || lower == "/demo" || lower == "?":
		_, _ = b.SendText(convID, sender,
			"✨ Demo Commands you can try:\n"+
				"• /photo — I'll generate & send an E2EE image\n"+
				"• /voice — I'll synthesize & send an E2EE voice note with transcript\n"+
				"• /file — I'll send an E2EE text attachment\n"+
				"• /p2p — How direct Point-to-Point bypassing works\n"+
				"• /security — Inspect our ECDH + AES-256-GCM encryption\n"+
				"• Or just chat normally, react with emojis, edit or reply to messages!", orig.ID)
		return

	case lower == "/photo" || strings.Contains(lower, "send photo") || strings.Contains(lower, "send a photo"):
		b.react(convID, orig.ID, sender.ID, "✨")
		if _, err := b.SendDemoPhoto(convID, sender); err != nil {
			log.Printf("demo photo: %v", err)
		}
		return

	case lower == "/voice" || strings.Contains(lower, "send voice") || strings.Contains(lower, "voice note"):
		b.react(convID, orig.ID, sender.ID, "🎉")
		if _, err := b.SendDemoVoice(convID, sender); err != nil {
			log.Printf("demo voice: %v", err)
		}
		return

	case lower == "/file" || strings.Contains(lower, "send file") || strings.Contains(lower, "attachment"):
		b.react(convID, orig.ID, sender.ID, "👍")
		if _, err := b.SendDemoFile(convID, sender); err != nil {
			log.Printf("demo file: %v", err)
		}
		return

	case lower == "/p2p" || strings.Contains(lower, "p2p") || strings.Contains(lower, "point-to-point") || strings.Contains(lower, "peer"):
		b.react(convID, orig.ID, sender.ID, "🔥")
		_, _ = b.SendText(convID, sender,
			"⚡ Direct Point-to-Point (P2P) Mode:\n"+
				"1. Open DirectApp in a second browser window (or on your phone) and register a second account.\n"+
				"2. Open a chat between both accounts while both are online.\n"+
				"3. The Go controller exchanges WebRTC SDP/ICE signals once, then steps completely out of the way!\n"+
				"4. Watch the badge turn green: ⚡ Direct P2P — messages, reactions, typing, and attachments flow directly browser-to-browser, bypassing the controller.\n"+
				"5. Tap the 🔒 lock pill in the header to inspect live ICE candidate types & Safety Numbers.", orig.ID)
		return

	case lower == "/security" || strings.Contains(lower, "encrypt") || strings.Contains(lower, "e2ee"):
		b.react(convID, orig.ID, sender.ID, "💯")
		_, _ = b.SendText(convID, sender,
			"🔒 End-to-End Encryption details:\n"+
				"• Identity keys: ECDH P-256 generated locally via Web Crypto API\n"+
				"• Shared secret: ECDH + HKDF-SHA256 per conversation\n"+
				"• Message & media cipher: AES-256-GCM with fresh 96-bit IV + conversation AAD\n"+
				"• Tap the 🔒 button in the chat header to verify our 60-digit Safety Number!", orig.ID)
		return

	case strings.Contains(lower, "hello") || strings.Contains(lower, "hi") || strings.Contains(lower, "hallo") || strings.Contains(lower, "hey"):
		b.react(convID, orig.ID, sender.ID, "👋")
		_, _ = b.SendText(convID, sender, fmt.Sprintf("Hey %s! 😊 Good to hear from you. Everything here is encrypted end-to-end. Try /photo, /voice, /file, or /p2p anytime!", sender.Nickname), "")
		return

	case strings.Contains(lower, "call") || strings.Contains(lower, "video"):
		_, _ = b.SendText(convID, sender, "📞 You can tap the Audio or Video call buttons in the top-right header! With another online user it starts a direct P2P WebRTC call — and with me it opens a local camera/mic loopback test so you can check your audio & video right away.", orig.ID)
		return

	case strings.Contains(lower, "thank") || strings.Contains(lower, "danke") || strings.Contains(lower, "nice") || strings.Contains(lower, "awesome") || strings.Contains(lower, "cool"):
		b.react(convID, orig.ID, sender.ID, "❤️")
		_, _ = b.SendText(convID, sender, "Glad you like it! 🙌 Feel free to test voice notes, camera snaps, replies, edits, or open a second tab to see ⚡ Direct P2P in action.", "")
		return
	}

	// Optional PocketAI (Ministral 3 3B) natural reply when enabled on controller
	if st := b.store.Settings(); st.AIEnabled && text != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
		defer cancel()
		client := ai.NewClient()
		aiReply, err := client.Chat(ctx, ai.Config{
			BaseURL: st.AIBaseURL,
			Model:   st.AIModel,
			APIKey:  st.AIAPIKey,
		}, []ai.Message{
			{
				Role: "system",
				Content: fmt.Sprintf(
					"You are %s, a friendly, concise demo companion inside DirectApp (an end-to-end encrypted direct point-to-point messenger with no middleman). "+
						"Reply warmly to %s in 1–3 short sentences in the same language they used.",
					st.DemoName, sender.Nickname,
				),
			},
			{Role: "user", Content: text},
		}, 160, 0.65)
		if err == nil && strings.TrimSpace(aiReply) != "" {
			b.react(convID, orig.ID, sender.ID, "✨")
			_, _ = b.SendText(convID, sender, strings.TrimSpace(aiReply), orig.ID)
			return
		}
	}

	// Conversational echo/demo response
	b.react(convID, orig.ID, sender.ID, "👍")
	reply := fmt.Sprintf("Decrypted your message cleanly 🔒: “%s”\n\nWant to test media? Try /photo, /voice, /file, or /help.", truncate(text, 160))
	_, _ = b.SendText(convID, sender, reply, orig.ID)
}

func (b *Bot) SendText(convID string, peer store.User, text, replyTo string) (store.Message, error) {
	if peer.PublicKeyJWK == "" {
		return store.Message{}, fmt.Errorf("peer has no E2EE public key yet")
	}
	key, err := DeriveConversationKey(b.priv, peer.PublicKeyJWK, convID)
	if err != nil {
		return store.Message{}, err
	}
	payload := Payload{
		Kind:    "text",
		Text:    text,
		ReplyTo: replyTo,
	}
	iv, ct, err := EncryptJSON(key, convID, payload)
	if err != nil {
		return store.Message{}, err
	}
	msg, err := b.store.AddMessage(store.AddMessageInput{
		ConversationID: convID,
		SenderID:       b.UserID(),
		E2EE:           true,
		IV:             iv,
		Ciphertext:     ct,
		Kind:           "text",
		ReplyTo:        replyTo,
	})
	if err != nil {
		return store.Message{}, err
	}
	b.hub.SendToUser(peer.ID, hub.Envelope{Type: "messageNew", Data: msg})
	return msg, nil
}

func (b *Bot) SendDemoPhoto(convID string, peer store.User) (store.Message, error) {
	pngBytes := GenerateDemoPhotoPNG()
	return b.sendEncryptedMedia(convID, peer, "image", "directapp-p2p-aurora.png", "image/png", pngBytes, "Generated live by the Go controller & encrypted end-to-end 🔒✨", 0, "")
}

func (b *Bot) SendDemoVoice(convID string, peer store.User) (store.Message, error) {
	wavBytes, durMs := SynthesizeChimeWAV()
	return b.sendEncryptedMedia(convID, peer, "voice", "nova-chime.wav", "audio/wav", wavBytes, "", durMs, "🎵 Synthesized demo chime from the Go controller (C5–E5–G5–C6).")
}

func (b *Bot) SendDemoFile(convID string, peer store.User) (store.Message, error) {
	doc := []byte("DirectApp — Direct Point-to-Point Encrypted Messenger\n" +
		"=====================================================\n\n" +
		"This sample attachment was generated by the Go controller's\n" +
		"automated demo user (Nova) and encrypted with AES-256-GCM\n" +
		"before storage & transmission.\n\n" +
		"Transport highlights:\n" +
		"- Direct WebRTC DataChannels bypass the server when both peers are online.\n" +
		"- Per-chat P2P-Only mode disables server relay completely (local queue until P2P).\n" +
		"- ECDH P-256 + HKDF-SHA256 + AES-256-GCM protects every DM, group & file.\n")
	return b.sendEncryptedMedia(convID, peer, "file", "directapp-welcome.txt", "text/plain", doc, "Here is a sample E2EE attachment 📄", 0, "")
}

func (b *Bot) sendEncryptedMedia(convID string, peer store.User, kind, fileName, mime string, raw []byte, caption string, durationMs int, transcript string) (store.Message, error) {
	key, err := DeriveConversationKey(b.priv, peer.PublicKeyJWK, convID)
	if err != nil {
		return store.Message{}, err
	}
	mediaIV, encMedia, err := EncryptBytes(key, raw, []byte(convID+":media"))
	if err != nil {
		return store.Message{}, err
	}
	mediaID, _, err := b.store.SaveMediaBlob(bytes.NewReader(encMedia))
	if err != nil {
		return store.Message{}, err
	}
	payload := Payload{
		Kind:       kind,
		Caption:    caption,
		FileName:   fileName,
		FileSize:   int64(len(raw)),
		MIME:       mime,
		DurationMs: durationMs,
		Transcript: transcript,
	}
	iv, ct, err := EncryptJSON(key, convID, payload)
	if err != nil {
		b.store.DeleteMediaBlob(mediaID)
		return store.Message{}, err
	}
	msg, err := b.store.AddMessage(store.AddMessageInput{
		ConversationID: convID,
		SenderID:       b.UserID(),
		E2EE:           true,
		IV:             iv,
		Ciphertext:     ct,
		Kind:           kind,
		MediaID:        mediaID,
		MediaIV:        mediaIV,
		MediaMIME:      mime,
		MediaSize:      int64(len(raw)),
	})
	if err != nil {
		b.store.DeleteMediaBlob(mediaID)
		return store.Message{}, err
	}
	b.hub.SendToUser(peer.ID, hub.Envelope{Type: "messageNew", Data: msg})
	return msg, nil
}

func truncate(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}

func humanBytes(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	}
	return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
}
