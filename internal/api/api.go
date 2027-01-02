package api

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/apeters/mapp/internal/ai"
	"github.com/apeters/mapp/internal/demo"
	"github.com/apeters/mapp/internal/hub"
	"github.com/apeters/mapp/internal/store"
	"github.com/gorilla/websocket"
)

const (
	clientCookie     = "mapp_session"
	controllerCookie = "mapp_controller"
)

type Options struct {
	ControllerSecret    string
	CloudflareToken     string
	CloudflareAccountID string
	BraveAPIKey         string
}

type Server struct {
	Store               *store.Store
	Hub                 *hub.Hub
	GroupCalls          *GroupCallHub
	Streams             *StreamHub
	Demo                *demo.Bot
	AI                  *ai.Client
	ControllerSecret    string
	CloudflareToken     string
	CloudflareAccountID string
	BraveAPIKey         string
	BraveAPIURL         string
	BraveSearchURL      string
	IPGeoURL            string
	AllowPrivateCalendarURLs bool
	ClientFS            fs.FS
	ControllerFS        fs.FS
	upgrader            websocket.Upgrader
	callMu              sync.Mutex
	calls               map[string]string
	searchMu            sync.Mutex
	searchClient        *http.Client
	bioMu               sync.Mutex
	bioChallenges       map[string]webauthnChallengeEntry
}

func New(st *store.Store, h *hub.Hub, bot *demo.Bot, opt Options, clientFS, controllerFS fs.FS) *Server {
	srv := &Server{
		Store:               st,
		Hub:                 h,
		GroupCalls:          NewGroupCallHub(),
		Streams:             NewStreamHub(),
		Demo:                bot,
		AI:                  ai.NewClient(),
		ControllerSecret:    opt.ControllerSecret,
		CloudflareToken:     strings.TrimSpace(opt.CloudflareToken),
		CloudflareAccountID: strings.TrimSpace(opt.CloudflareAccountID),
		BraveAPIKey:         strings.TrimSpace(opt.BraveAPIKey),
		ClientFS:            clientFS,
		ControllerFS:        controllerFS,
		calls:               map[string]string{},
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool { return true },
		},
	}
	// Background sweeper permanently destroys expired TTL attachments & notifies clients
	go func() {
		ticker := time.NewTicker(45 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			if expired := srv.Store.PurgeExpiredMedia(); len(expired) > 0 {
				for _, m := range expired {
					srv.broadcastMessageUpdate(m.ConversationID, m)
				}
			}
		}
	}()
	return srv
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Public config & auth
	mux.HandleFunc("GET /api/config", s.handleConfig)
	mux.HandleFunc("POST /api/register", s.handleRegister)
	mux.HandleFunc("GET /api/auth/verify-email", s.handleVerifyEmail)
	mux.HandleFunc("POST /api/auth/resend-verification", s.handleResendVerification)
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.HandleFunc("POST /api/logout", s.handleLogout)

	// Authenticated user endpoints
	mux.HandleFunc("GET /api/me", s.handleMe)
	mux.HandleFunc("PATCH /api/me/profile", s.handleMeProfile)
	mux.HandleFunc("PATCH /api/me/password", s.handleMePassword)
	mux.HandleFunc("PUT /api/me/keys", s.handleMeKeys)
	mux.HandleFunc("POST /api/me/photo", s.handleMePhoto)
	mux.HandleFunc("DELETE /api/me/photo", s.handleDeleteMePhoto)
	mux.HandleFunc("GET /api/photos/{id}", s.handleGetPhoto)

	// Contacts & Conversations
	mux.HandleFunc("GET /api/contacts", s.handleContacts)
	mux.HandleFunc("GET /api/contacts/requests", s.handleListContactRequests)
	mux.HandleFunc("POST /api/contacts/request-by-email", s.handleRequestContactByEmail)
	mux.HandleFunc("POST /api/contacts/requests/{id}/respond", s.handleRespondContactRequest)
	mux.HandleFunc("GET /api/contacts/my-qr", s.handleMyQR)
	mux.HandleFunc("POST /api/contacts/qr-scan", s.handleQRScan)
	mux.HandleFunc("GET /api/conversations", s.handleConversations)
	mux.HandleFunc("POST /api/conversations/dm", s.handleOpenDM)
	mux.HandleFunc("POST /api/conversations/group", s.handleCreateGroup)
	mux.HandleFunc("PATCH /api/conversations/{id}", s.handleUpdateConversation)
	mux.HandleFunc("POST /api/conversations/{id}/members", s.handleAddGroupMembers)
	mux.HandleFunc("DELETE /api/conversations/{id}/members/{userId}", s.handleRemoveGroupMember)
	mux.HandleFunc("GET /api/conversations/{id}/messages", s.handleListMessages)
	mux.HandleFunc("GET /api/conversations/{id}/polls", s.handleListPolls)
	mux.HandleFunc("POST /api/conversations/{id}/messages", s.handlePostMessage)
	mux.HandleFunc("PATCH /api/conversations/{id}/messages/{msgId}", s.handleEditMessage)
	mux.HandleFunc("DELETE /api/conversations/{id}/messages/{msgId}", s.handleDeleteMessage)
	mux.HandleFunc("POST /api/conversations/{id}/messages/{msgId}/react", s.handleReactMessage)
	mux.HandleFunc("POST /api/conversations/{id}/messages/{msgId}/poll-vote", s.handleVotePoll)
	mux.HandleFunc("POST /api/conversations/{id}/messages/{msgId}/poll-close", s.handleClosePoll)
	mux.HandleFunc("POST /api/conversations/{id}/messages/{msgId}/receipt", s.handleMessageReceipt)
	mux.HandleFunc("POST /api/conversations/{id}/messages/{msgId}/view", s.handleViewAttachment)
	mux.HandleFunc("POST /api/conversations/{id}/read", s.handleMarkRead)
	mux.HandleFunc("POST /api/conversations/{id}/media", s.handleUploadMedia)
	mux.HandleFunc("GET /api/conversations/{id}/media/{mediaId}", s.handleGetMedia)
	mux.HandleFunc("POST /api/transcribe", s.handleTranscribe)
	mux.HandleFunc("GET /api/link-preview", s.handleLinkPreview)
	mux.HandleFunc("GET /api/statuses", s.handleListStatuses)
	mux.HandleFunc("POST /api/statuses", s.handleCreateStatus)
	mux.HandleFunc("GET /api/statuses/{id}/media", s.handleGetStatusMedia)
	mux.HandleFunc("POST /api/statuses/{id}/view", s.handleViewStatus)
	mux.HandleFunc("DELETE /api/statuses/{id}", s.handleDeleteStatus)
	mux.HandleFunc("GET /api/calls", s.handleListCalls)
	mux.HandleFunc("POST /api/calls", s.handleRecordCall)
	mux.HandleFunc("GET /api/streams", s.handleListStreams)
	mux.HandleFunc("POST /api/streams", s.handleCreateStream)
	mux.HandleFunc("POST /api/streams/{id}/go-live", s.handleGoLiveStream)
	mux.HandleFunc("POST /api/streams/{id}/end", s.handleEndStream)
	mux.HandleFunc("DELETE /api/streams/{id}", s.handleDeleteStream)
	mux.HandleFunc("GET /api/search", s.handleBraveSearch)
	mux.HandleFunc("GET /api/calendars", s.handleListCalendars)
	mux.HandleFunc("POST /api/calendars", s.handleCreateCalendar)
	mux.HandleFunc("GET /api/calendars/events", s.handleListAllCalendarEvents)
	mux.HandleFunc("POST /api/calendars/events", s.handleAddCalendarEvents)
	mux.HandleFunc("GET /api/calendars/{id}/events", s.handleListCalendarEvents)
	mux.HandleFunc("DELETE /api/calendars/{id}", s.handleDeleteCalendar)
	mux.HandleFunc("GET /api/locations", s.handleListLocations)
	mux.HandleFunc("GET /api/locations/ip-approx", s.handleIPLocationApprox)
	mux.HandleFunc("PUT /api/locations/settings", s.handleUpdateLocationSettings)
	mux.HandleFunc("PUT /api/locations/me", s.handleUpdateOfflineLocation)
	mux.HandleFunc("DELETE /api/locations/me", s.handleDeleteLocationFix)
	mux.HandleFunc("POST /api/auth/verify-password", s.handleVerifyPassword)
	mux.HandleFunc("GET /api/biometric/credentials", s.handleListBiometricCredentials)
	mux.HandleFunc("DELETE /api/biometric/credentials/{id}", s.handleDeleteBiometricCredential)
	mux.HandleFunc("POST /api/biometric/register/begin", s.handleBiometricRegisterBegin)
	mux.HandleFunc("POST /api/biometric/register/finish", s.handleBiometricRegisterFinish)
	mux.HandleFunc("POST /api/biometric/verify/begin", s.handleBiometricVerifyBegin)
	mux.HandleFunc("POST /api/biometric/verify/finish", s.handleBiometricVerifyFinish)
	mux.HandleFunc("GET /api/backups", s.handleListChatBackups)
	mux.HandleFunc("POST /api/backups", s.handleUploadChatBackup)
	mux.HandleFunc("GET /api/backups/{id}", s.handleDownloadChatBackup)
	mux.HandleFunc("DELETE /api/backups/{id}", s.handleDeleteChatBackup)
	mux.HandleFunc("GET /api/email/accounts", s.handleListEmailAccounts)
	mux.HandleFunc("POST /api/email/accounts", s.handleCreateEmailAccount)
	mux.HandleFunc("DELETE /api/email/accounts/{id}", s.handleDeleteEmailAccount)
	mux.HandleFunc("GET /api/email/accounts/{id}/messages", s.handleListNativeEmailMessages)
	mux.HandleFunc("POST /api/email/accounts/{id}/send", s.handleSendNativeEmail)
	mux.HandleFunc("GET /api/social/pages", s.handleListSocialPages)
	mux.HandleFunc("POST /api/social/pages", s.handleCreateSocialPage)
	mux.HandleFunc("DELETE /api/social/pages/{id}", s.handleDeleteSocialPage)
	mux.HandleFunc("GET /api/social/feed", s.handleListSocialFeed)
	mux.HandleFunc("POST /api/social/pages/{id}/posts", s.handleCreateSocialPost)
	mux.HandleFunc("GET /api/social/posts/{id}/media", s.handleGetSocialPostMedia)
	mux.HandleFunc("DELETE /api/social/posts/{id}", s.handleDeleteSocialPost)
	mux.HandleFunc("POST /api/social/posts/{id}/react", s.handleReactSocialPost)
	mux.HandleFunc("POST /api/social/posts/{id}/comments", s.handleAddSocialComment)
	mux.HandleFunc("DELETE /api/social/posts/{id}/comments/{commentId}", s.handleDeleteSocialComment)
	mux.HandleFunc("GET /api/ai/status", s.handleAIStatus)
	mux.HandleFunc("POST /api/ai/assist", s.handleAIAssist)

	// WebSockets
	mux.HandleFunc("GET /ws/client", s.handleClientWS)
	mux.HandleFunc("GET /ws/group-call/{id}", s.handleGroupCallWS)
	mux.HandleFunc("GET /ws/streams/{id}", s.handleStreamWS)
	mux.HandleFunc("GET /ws/controller", s.handleControllerWS)

	// Controller (admin) API
	mux.HandleFunc("POST /api/controller/login", s.handleControllerLogin)
	mux.HandleFunc("POST /api/controller/logout", s.handleControllerLogout)
	mux.HandleFunc("GET /api/controller/state", s.handleControllerState)
	mux.HandleFunc("PATCH /api/controller/settings", s.handleControllerSettings)
	mux.HandleFunc("POST /api/controller/ai/test", s.handleControllerAITest)
	mux.HandleFunc("POST /api/controller/smtp/test", s.handleControllerSMTPTest)
	mux.HandleFunc("POST /api/controller/users", s.handleControllerCreateUser)
	mux.HandleFunc("PATCH /api/controller/users/{id}", s.handleControllerUpdateUser)
	mux.HandleFunc("POST /api/controller/users/{id}/verify", s.handleControllerVerifyUser)
	mux.HandleFunc("DELETE /api/controller/users/{id}", s.handleControllerDeleteUser)
	mux.HandleFunc("POST /api/controller/demo/send", s.handleControllerDemoSend)

	// Static & SPA routes (PWA + root favicon / Apple touch icon support)
	if s.ClientFS != nil {
		clientStatic := http.FileServer(http.FS(s.ClientFS))
		mux.Handle("GET /static/", http.StripPrefix("/static/", clientStatic))
		mux.HandleFunc("GET /favicon.ico", s.serveClientFile("favicon.ico", "image/x-icon"))
		mux.HandleFunc("GET /apple-touch-icon.png", s.serveClientFile("apple-touch-icon.png", "image/png"))
		mux.HandleFunc("GET /apple-touch-icon-precomposed.png", s.serveClientFile("apple-touch-icon.png", "image/png"))
		mux.HandleFunc("GET /manifest.webmanifest", s.serveClientFile("manifest.webmanifest", "application/manifest+json"))
		mux.HandleFunc("GET /sw.js", s.serveClientFile("sw.js", "application/javascript; charset=utf-8"))
		mux.HandleFunc("GET /download/onlyus.apk", s.handleDownloadAndroidAPK)
		mux.HandleFunc("GET /", s.handleClientIndex)
	}
	if s.ControllerFS != nil {
		ctrlStatic := http.FileServer(http.FS(s.ControllerFS))
		mux.Handle("GET /controller/static/", http.StripPrefix("/controller/static/", ctrlStatic))
		mux.HandleFunc("GET /controller", s.serveControllerIndex)
		mux.HandleFunc("GET /controller/", s.serveControllerIndex)
	}

	return mux
}

func (s *Server) serveClientFile(name, contentType string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		b, err := fs.ReadFile(s.ClientFS, name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(b)
	}
}

func (s *Server) findAndroidAPK() string {
	candidates := []string{
		filepath.Join(s.Store.DataDir(), "onlyus.apk"),
		filepath.Join("dist", "onlyus.apk"),
	}
	for _, p := range candidates {
		if info, err := os.Stat(p); err == nil && !info.IsDir() && info.Size() > 0 {
			return p
		}
	}
	return ""
}

func (s *Server) handleDownloadAndroidAPK(w http.ResponseWriter, r *http.Request) {
	apkPath := s.findAndroidAPK()
	if apkPath == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.android.package-archive")
	w.Header().Set("Content-Disposition", `attachment; filename="onlyus.apk"`)
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, apkPath)
}

func (s *Server) handleClientIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	s.serveClientFile("index.html", "text/html; charset=utf-8")(w, r)
}

func (s *Server) serveControllerIndex(w http.ResponseWriter, r *http.Request) {
	b, err := fs.ReadFile(s.ControllerFS, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(b)
}

// --- Public Config & Auth ---

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	st := s.Store.Settings()
	writeJSON(w, http.StatusOK, map[string]any{
		"allowRegistration":   st.AllowRegistration,
		"publicEndpoint":      st.PublicEndpoint,
		"demoEnabled":         st.DemoEnabled,
		"serverTranscribe":    s.transcribeEnabled(),
		"controllerAiEnabled": st.AIEnabled,
		"controllerAiModel":   st.AIModel,
		"braveApiConfigured":  strings.TrimSpace(s.BraveAPIKey) != "",
		"androidApkAvailable": s.findAndroidAPK() != "",
		"reactionEmojis":      store.AllowedReactionEmojis,
	})
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	st := s.Store.Settings()
	if !st.AllowRegistration {
		writeError(w, http.StatusForbidden, "self-registration is disabled by the controller")
		return
	}
	var in struct {
		Handle       string `json:"handle"`
		Nickname     string `json:"nickname"`
		Email        string `json:"email"`
		Bio          string `json:"bio"`
		Password     string `json:"password"`
		PublicKeyJWK string `json:"publicKeyJwk"`
		KeyBackup    string `json:"keyBackup"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	u, err := s.Store.CreateUser(store.CreateUserInput{
		Handle:          in.Handle,
		Nickname:        in.Nickname,
		Email:           in.Email,
		Bio:             in.Bio,
		Password:        in.Password,
		EmailUnverified: st.PublicEndpoint,
		PublicKeyJWK:    in.PublicKeyJWK,
		KeyBackup:       in.KeyBackup,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if st.PublicEndpoint {
		tok, err := s.Store.CreateEmailVerificationToken(u.ID)
		if err != nil {
			writeStoreError(w, err)
			return
		}
		_, mailErr := s.sendVerificationEmailForUser(r, u, tok)
		s.notifyUsersChanged()
		msg := fmt.Sprintf("Verification email sent to %s. Please click the confirmation link to activate your account.", u.Email)
		emailSent := true
		if mailErr != nil {
			emailSent = false
			msg = fmt.Sprintf("Account created, but verification email could not be sent (%v). Please ask the server administrator to configure SMTP or verify your account.", mailErr)
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"user":                 u,
			"verificationRequired": true,
			"emailSent":            emailSent,
			"message":              msg,
		})
		return
	}
	tok, err := s.Store.CreateSession(u.ID, false)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create session")
		return
	}
	setSessionCookie(w, r, clientCookie, tok)
	if s.Demo != nil && u.PublicKeyJWK != "" {
		s.Demo.WelcomeUser(u)
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusCreated, map[string]any{"user": u})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Identifier string `json:"identifier"`
		Email      string `json:"email"`
		Password   string `json:"password"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	ident := strings.TrimSpace(in.Identifier)
	if ident == "" {
		ident = strings.TrimSpace(in.Email)
	}
	u, err := s.Store.Authenticate(ident, in.Password)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	if s.Store.Settings().PublicEndpoint && !u.EmailVerified {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "Please verify your email address before signing in. Check your inbox for the confirmation link.",
			"code":  "email_unverified",
			"email": u.Email,
		})
		return
	}
	tok, err := s.Store.CreateSession(u.ID, false)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create session")
		return
	}
	setSessionCookie(w, r, clientCookie, tok)
	writeJSON(w, http.StatusOK, map[string]any{"user": u})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(clientCookie); err == nil {
		s.Store.DeleteSession(c.Value)
	}
	clearSessionCookie(w, r, clientCookie)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// --- Authenticated User Endpoints ---

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if s.Demo != nil && u.PublicKeyJWK != "" {
		s.Demo.WelcomeUser(u)
	}
	online := s.Hub.OnlineMap()
	st := s.Store.Settings()
	convs, _ := s.Store.ListConversationsForUser(u.ID, online)
	contacts, _ := s.Store.ListContacts(u.ID, st.DemoEnabled, online)
	incReqs, outReqs, _ := s.Store.ListContactRequests(u.ID)
	writeJSON(w, http.StatusOK, map[string]any{
		"user":                u,
		"conversations":       convs,
		"contacts":            contacts,
		"publicEndpoint":      st.PublicEndpoint,
		"contactRequests":     map[string]any{"incoming": incReqs, "outgoing": outReqs},
		"serverTranscribe":    s.transcribeEnabled(),
		"controllerAiEnabled": st.AIEnabled,
		"controllerAiModel":   st.AIModel,
		"reactionEmojis":      store.AllowedReactionEmojis,
	})
}

func (s *Server) handleMeProfile(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Nickname string `json:"nickname"`
		Bio      string `json:"bio"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	updated, err := s.Store.UpdateProfile(u.ID, in.Nickname, in.Bio)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": updated})
}

func (s *Server) handleMePassword(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Password  string `json:"password"`
		KeyBackup string `json:"keyBackup"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	updated, err := s.Store.ChangePassword(u.ID, in.Password, in.KeyBackup)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": updated})
}

func (s *Server) handleMeKeys(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		PublicKeyJWK string `json:"publicKeyJwk"`
		KeyBackup    string `json:"keyBackup"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if _, err := demo.ParsePublicKeyJWK(in.PublicKeyJWK); err != nil {
		writeError(w, http.StatusBadRequest, "invalid ECDH P-256 public key")
		return
	}
	updated, err := s.Store.SetUserKeys(u.ID, in.PublicKeyJWK, in.KeyBackup)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if s.Demo != nil {
		s.Demo.WelcomeUser(updated)
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": updated})
}

func (s *Server) handleMePhoto(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxPhotoBytes+64<<10)
	if err := r.ParseMultipartForm(store.MaxPhotoBytes); err != nil {
		writeError(w, http.StatusBadRequest, "invalid upload")
		return
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "file is required")
		return
	}
	defer file.Close()
	updated, err := s.Store.SetUserPhoto(u.ID, file)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": updated})
}

func (s *Server) handleDeleteMePhoto(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	updated, err := s.Store.DeleteUserPhoto(u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": updated})
}

func (s *Server) handleGetPhoto(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil && !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	mime, data, err := s.Store.GetUserPhoto(r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(data)
}

// --- Contacts & Conversations ---

func (s *Server) handleContacts(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	contacts, err := s.Store.ListContacts(u.ID, s.Store.Settings().DemoEnabled, s.Hub.OnlineMap())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"contacts": contacts})
}

func (s *Server) handleConversations(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convs, err := s.Store.ListConversationsForUser(u.ID, s.Hub.OnlineMap())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversations": convs})
}

func (s *Server) handleOpenDM(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		PeerID string `json:"peerId"`
	}
	if err := readJSON(r, &in); err != nil || strings.TrimSpace(in.PeerID) == "" {
		writeError(w, http.StatusBadRequest, "peerId is required")
		return
	}
	if s.Store.Settings().PublicEndpoint {
		peer, perr := s.Store.UserByID(in.PeerID)
		if perr != nil {
			writeStoreError(w, perr)
			return
		}
		if !peer.IsDemo && !s.Store.AreContactsOrShared(u.ID, peer.ID) {
			writeError(w, http.StatusForbidden, "add this user by email or QR code before starting a chat")
			return
		}
	}
	conv, err := s.Store.EnsureDM(u.ID, in.PeerID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	online := s.Hub.OnlineMap()
	conv, err = s.Store.GetConversationForUser(conv.ID, u.ID, online)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if s.Demo != nil && in.PeerID == s.Demo.UserID() {
		s.Demo.WelcomeUser(u)
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": conv})
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgs, err := s.Store.ListMessages(convID, u.ID, 200)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": msgs})
}

func (s *Server) handlePostMessage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	if s.Store.IsConversationP2POnly(convID) {
		writeError(w, http.StatusForbidden, "server relay is disabled for this chat (P2P-only mode)")
		return
	}
	var in struct {
		ID             string `json:"id"`
		E2EE           *bool  `json:"e2ee"`
		IV             string `json:"iv"`
		Ciphertext     string `json:"ciphertext"`
		Kind           string `json:"kind"`
		MediaID        string `json:"mediaId"`
		MediaIV        string `json:"mediaIv"`
		MediaMIME      string `json:"mediaMime"`
		MediaSize      int64  `json:"mediaSize"`
		MediaMaxViews  int    `json:"mediaMaxViews"`
		MediaTTL       string `json:"mediaTtl"`
		MediaExpiresAt string `json:"mediaExpiresAt"`
		ReplyTo        string `json:"replyTo"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	e2ee := true
	if in.E2EE != nil {
		e2ee = *in.E2EE
	}
	msg, err := s.Store.AddMessage(store.AddMessageInput{
		ID:             in.ID,
		ConversationID: convID,
		SenderID:       u.ID,
		E2EE:           e2ee,
		IV:             in.IV,
		Ciphertext:     in.Ciphertext,
		Kind:           in.Kind,
		MediaID:        in.MediaID,
		MediaIV:        in.MediaIV,
		MediaMIME:      in.MediaMIME,
		MediaSize:      in.MediaSize,
		MediaMaxViews:  in.MediaMaxViews,
		MediaTTL:       in.MediaTTL,
		MediaExpiresAt: in.MediaExpiresAt,
		ReplyTo:        in.ReplyTo,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		s.Hub.SendToUser(mid, hub.Envelope{Type: "messageNew", Data: msg})
		if s.Demo != nil && mid == s.Demo.UserID() {
			s.Demo.HandleIncoming(convID, u, msg)
		}
	}
	s.notifyControllerStats()
	writeJSON(w, http.StatusCreated, map[string]any{"message": msg})
}

func (s *Server) handleEditMessage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var in struct {
		IV         string `json:"iv"`
		Ciphertext string `json:"ciphertext"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	msg, err := s.Store.EditMessage(convID, msgID, u.ID, in.IV, in.Ciphertext)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.broadcastMessageUpdate(convID, msg)
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleDeleteMessage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	msg, err := s.Store.DeleteMessage(convID, msgID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.broadcastMessageUpdate(convID, msg)
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleViewAttachment(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	msg, changed, err := s.Store.ConsumeAttachmentView(convID, msgID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if changed {
		s.broadcastMessageUpdate(convID, msg)
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleReactMessage(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var in struct {
		Emoji string `json:"emoji"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	msg, err := s.Store.ToggleReaction(convID, msgID, u.ID, in.Emoji)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	// Push viewer-specific Mine flags to each member
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if mid == u.ID {
			continue
		}
		if view, err := s.Store.GetMessage(msg.ID, mid); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "messageUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleVotePoll(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var in struct {
		OptionIdx     int  `json:"optionIdx"`
		AllowMultiple bool `json:"allowMultiple"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	msg, err := s.Store.VotePoll(convID, msgID, u.ID, in.OptionIdx, in.AllowMultiple)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if mid == u.ID {
			continue
		}
		if view, err := s.Store.GetMessage(msg.ID, mid); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "messageUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleListPolls(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	polls, err := s.Store.ListConversationPolls(r.PathValue("id"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"polls": polls})
}

func (s *Server) handleClosePoll(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	msgID := r.PathValue("msgId")
	var in struct {
		FinalOptions []int  `json:"finalOptions"`
		Comment      string `json:"comment"`
		CommentCT    string `json:"commentCt"`
		CommentIV    string `json:"commentIv"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		_ = readJSON(r, &in)
	}
	msg, err := s.Store.ClosePollWithResult(convID, msgID, u.ID, store.ClosePollInput{
		FinalOptions: in.FinalOptions,
		Comment:      in.Comment,
		CommentCT:    in.CommentCT,
		CommentIV:    in.CommentIV,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if mid == u.ID {
			continue
		}
		if view, err := s.Store.GetMessage(msg.ID, mid); err == nil {
			s.Hub.SendToUser(mid, hub.Envelope{Type: "messageUpdated", Data: view})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

func (s *Server) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	ts, updatedMsgIDs, err := s.Store.MarkConversationRead(convID, u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		if mid != u.ID {
			s.Hub.SendToUser(mid, hub.Envelope{
				Type: "readReceipt",
				Data: map[string]any{
					"conversationId": convID,
					"userId":         u.ID,
					"readAt":         ts,
				},
			})
		}
	}
	for _, msgID := range updatedMsgIDs {
		if rec, err := s.Store.GetMessageReceipt(msgID, u.ID); err == nil {
			s.broadcastReceipt(convID, msgID, rec)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "readAt": ts})
}

func (s *Server) handleUploadMedia(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	convID := r.PathValue("id")
	if !s.Store.IsConversationMember(convID, u.ID) {
		writeError(w, http.StatusForbidden, "forbidden")
		return
	}
	if s.Store.IsConversationP2POnly(convID) {
		writeError(w, http.StatusForbidden, "server relay is disabled for this chat (P2P-only mode)")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxMediaBytes+128<<10)
	// Support both raw application/octet-stream (encrypted blob) and multipart
	var reader io.Reader
	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart upload")
			return
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			writeError(w, http.StatusBadRequest, "file is required")
			return
		}
		defer f.Close()
		reader = f
	} else {
		reader = r.Body
	}
	mediaID, size, err := s.Store.SaveMediaBlob(reader)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"mediaId": mediaID, "size": size})
}

func (s *Server) handleGetMedia(w http.ResponseWriter, r *http.Request) {
	u, err := s.userFromRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	p, err := s.Store.MediaBlobPath(r.PathValue("id"), r.PathValue("mediaId"), u.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	_, _ = io.Copy(w, f)
}

func (s *Server) broadcastMessageUpdate(convID string, msg store.Message) {
	members, _ := s.Store.ConversationMemberIDs(convID)
	for _, mid := range members {
		s.Hub.SendToUser(mid, hub.Envelope{Type: "messageUpdated", Data: msg})
	}
}

// --- Controller (Admin) Endpoints ---

func (s *Server) handleControllerLogin(w http.ResponseWriter, r *http.Request) {
	if s.ControllerSecret == "" {
		writeError(w, http.StatusServiceUnavailable, "CONTROLLER_SECRET is not configured")
		return
	}
	var in struct {
		Secret string `json:"secret"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	if subtle.ConstantTimeCompare([]byte(in.Secret), []byte(s.ControllerSecret)) != 1 {
		writeError(w, http.StatusUnauthorized, "invalid controller secret")
		return
	}
	tok, err := s.Store.CreateSession("", true)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create session")
		return
	}
	setSessionCookie(w, r, controllerCookie, tok)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleControllerLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(controllerCookie); err == nil {
		s.Store.DeleteSession(c.Value)
	}
	clearSessionCookie(w, r, controllerCookie)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleControllerState(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	users, err := s.Store.ListUsers()
	if err != nil {
		writeStoreError(w, err)
		return
	}
	uCount, cCount, mCount := s.Store.Stats()
	st := s.Store.Settings()
	st.SMTPPass = ""
	st.AIAPIKey = ""
	writeJSON(w, http.StatusOK, map[string]any{
		"users":    users,
		"online":   s.Hub.OnlineMap(),
		"settings": st,
		"stats": map[string]int{
			"users":         uCount,
			"online":        s.Hub.OnlineCount(),
			"conversations": cCount,
			"messages":      mCount,
		},
		"serverTranscribe": s.transcribeEnabled(),
	})
}

func (s *Server) handleControllerSettings(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in store.Settings
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	updated, err := s.Store.UpdateSettings(in)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if s.Demo != nil {
		s.Demo.RefreshUser()
	}
	s.notifyUsersChanged()
	updated.SMTPPass = ""
	updated.AIAPIKey = ""
	writeJSON(w, http.StatusOK, map[string]any{"settings": updated})
}

func (s *Server) handleControllerCreateUser(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Handle             string `json:"handle"`
		Nickname           string `json:"nickname"`
		Email              string `json:"email"`
		Bio                string `json:"bio"`
		Password           string `json:"password"`
		MustChangePassword bool   `json:"mustChangePassword"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	u, err := s.Store.CreateUser(store.CreateUserInput{
		Handle:             in.Handle,
		Nickname:           in.Nickname,
		Email:              in.Email,
		Bio:                in.Bio,
		Password:           in.Password,
		MustChangePassword: in.MustChangePassword,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusCreated, map[string]any{"user": u})
}

func (s *Server) handleControllerUpdateUser(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		Handle   string `json:"handle"`
		Nickname string `json:"nickname"`
		Email    string `json:"email"`
		Bio      string `json:"bio"`
		Password string `json:"password"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	u, err := s.Store.UpdateUserAdmin(r.PathValue("id"), in.Handle, in.Nickname, in.Email, in.Bio, in.Password)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if s.Demo != nil && u.IsDemo {
		s.Demo.RefreshUser()
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"user": u})
}

func (s *Server) handleControllerDeleteUser(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.Store.DeleteUser(r.PathValue("id")); err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyUsersChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleControllerDemoSend(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if s.Demo == nil {
		writeError(w, http.StatusServiceUnavailable, "demo bot unavailable")
		return
	}
	var in struct {
		UserID string `json:"userId"`
		Kind   string `json:"kind"` // text | photo | voice | file
		Text   string `json:"text"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}
	peer, err := s.Store.UserByID(in.UserID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if peer.IsDemo {
		writeError(w, http.StatusBadRequest, "cannot send demo message to demo user")
		return
	}
	if peer.PublicKeyJWK == "" {
		writeError(w, http.StatusConflict, "user has not initialized their E2EE key yet (they need to sign in once)")
		return
	}
	conv, err := s.Store.EnsureDM(s.Demo.UserID(), peer.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	var msg store.Message
	switch in.Kind {
	case "photo":
		msg, err = s.Demo.SendDemoPhoto(conv.ID, peer)
	case "voice":
		msg, err = s.Demo.SendDemoVoice(conv.ID, peer)
	case "file":
		msg, err = s.Demo.SendDemoFile(conv.ID, peer)
	default:
		text := strings.TrimSpace(in.Text)
		if text == "" {
			writeError(w, http.StatusBadRequest, "text is required")
			return
		}
		msg, err = s.Demo.SendText(conv.ID, peer, text, "")
	}
	if err != nil {
		writeStoreError(w, err)
		return
	}
	s.notifyControllerStats()
	writeJSON(w, http.StatusCreated, map[string]any{"message": msg})
}

// --- Helpers ---

func (s *Server) notifyUsersChanged() {
	s.Hub.BroadcastAll(hub.Envelope{Type: "usersChanged"})
	s.notifyControllerStats()
}

func (s *Server) notifyControllerStats() {
	uCount, cCount, mCount := s.Store.Stats()
	s.Hub.BroadcastControllers(hub.Envelope{
		Type: "stats",
		Data: map[string]int{
			"users":         uCount,
			"online":        s.Hub.OnlineCount(),
			"conversations": cCount,
			"messages":      mCount,
		},
	})
}

func (s *Server) userFromRequest(r *http.Request) (store.User, error) {
	c, err := r.Cookie(clientCookie)
	if err != nil {
		return store.User{}, store.ErrUnauthorized
	}
	return s.Store.UserBySession(c.Value)
}

func (s *Server) isControllerRequest(r *http.Request) bool {
	c, err := r.Cookie(controllerCookie)
	if err != nil {
		return false
	}
	return s.Store.ValidControllerSession(c.Value)
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, name, val string) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    val,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
		MaxAge:   int((30 * 24 * time.Hour).Seconds()),
	})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request, name string) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
		MaxAge:   -1,
		Expires:  time.Unix(0, 0),
	})
}

func readJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 512<<10))
	return dec.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrUnauthorized):
		writeError(w, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, store.ErrForbidden):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	case errors.Is(err, store.ErrConflict):
		writeError(w, http.StatusConflict, err.Error())
	default:
		writeError(w, http.StatusBadRequest, err.Error())
	}
}
