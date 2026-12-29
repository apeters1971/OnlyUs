package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/apeters/mapp/internal/ai"
)

type aiTurn struct {
	Sender string `json:"sender"`
	Text   string `json:"text"`
}

func (s *Server) controllerAIConfig() (ai.Config, bool) {
	st := s.Store.Settings()
	if !st.AIEnabled {
		return ai.Config{}, false
	}
	return ai.Config{
		BaseURL: st.AIBaseURL,
		Model:   st.AIModel,
		APIKey:  st.AIAPIKey,
	}, true
}

func (s *Server) handleAIStatus(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	st := s.Store.Settings()
	writeJSON(w, http.StatusOK, map[string]any{
		"controllerAiEnabled": st.AIEnabled,
		"model":               st.AIModel,
	})
}

func (s *Server) handleAIAssist(w http.ResponseWriter, r *http.Request) {
	if _, err := s.userFromRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	cfg, ok := s.controllerAIConfig()
	if !ok {
		writeError(w, http.StatusServiceUnavailable, "Controller PocketAI proxy is disabled; enable it in /controller or use Direct Local mode in AI settings")
		return
	}
	var in struct {
		Mode     string   `json:"mode"` // suggest | complete | summarize
		Lang     string   `json:"lang"`
		SelfName string   `json:"selfName"`
		PeerName string   `json:"peerName"`
		Draft    string   `json:"draft"`
		Messages []aiTurn `json:"messages"`
	}
	if err := readJSON(r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request")
		return
	}

	langName := "English"
	if strings.EqualFold(in.Lang, "de") {
		langName = "German"
	}
	var transcript strings.Builder
	start := 0
	if len(in.Messages) > 50 {
		start = len(in.Messages) - 50
	}
	for _, m := range in.Messages[start:] {
		txt := strings.TrimSpace(m.Text)
		if txt == "" {
			continue
		}
		fmt.Fprintf(&transcript, "%s: %s\n", strings.TrimSpace(m.Sender), txt)
	}

	var prompt []ai.Message
	maxTokens := 260
	temp := 0.45

	switch in.Mode {
	case "suggest":
		prompt = []ai.Message{
			{
				Role: "system",
				Content: fmt.Sprintf(
					"You are a concise messaging assistant running locally on Ministral 3B. "+
						"Reply ONLY with a JSON array of 3 short, natural, distinct reply proposals in %s that %s could send next to %s. "+
						"Keep each proposal under 14 words, no markdown fences, no commentary.",
					langName, nonEmpty(in.SelfName, "Me"), nonEmpty(in.PeerName, "Contact"),
				),
			},
			{
				Role:    "user",
				Content: "Recent chat:\n" + nonEmpty(transcript.String(), "(empty conversation)") + "\n\nReturn JSON array of 3 reply proposals:",
			},
		}
		maxTokens = 180
		temp = 0.6

	case "complete":
		draft := strings.TrimSpace(in.Draft)
		if draft == "" {
			writeError(w, http.StatusBadRequest, "draft is required for completion")
			return
		}
		prompt = []ai.Message{
			{
				Role: "system",
				Content: fmt.Sprintf(
					"You are a helpful local messaging assistant (Ministral 3B). "+
						"Complete and gently polish the user's partial message draft in %s so it sounds natural in context. "+
						"Output ONLY the finished message text — no quotes, no prefixes, no explanations.",
					langName,
				),
			},
			{
				Role:    "user",
				Content: fmt.Sprintf("Recent chat:\n%s\n\n%s's draft to complete:\n%s", nonEmpty(transcript.String(), "(none)"), nonEmpty(in.SelfName, "Me"), draft),
			},
		}
		maxTokens = 180
		temp = 0.4

	case "summarize":
		prompt = []ai.Message{
			{
				Role: "system",
				Content: fmt.Sprintf(
					"You are a privacy-first local messaging assistant (Ministral 3B). "+
						"Summarize the chat concisely in %s with three clear sections:\n"+
						"TL;DR: (1–2 sentences)\n"+
						"Key Points:\n- bullet points\n"+
						"Action Items:\n- open tasks or questions (or 'None').\n"+
						"Keep it crisp and factual.",
					langName,
				),
			},
			{
				Role:    "user",
				Content: "Chat transcript:\n" + nonEmpty(transcript.String(), "(no messages)"),
			},
		}
		maxTokens = 480
		temp = 0.25

	default:
		writeError(w, http.StatusBadRequest, "unknown mode")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	started := time.Now()
	text, err := s.AI.Chat(ctx, cfg, prompt, maxTokens, temp)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	elapsedMs := time.Since(started).Milliseconds()

	if in.Mode == "suggest" {
		writeJSON(w, http.StatusOK, map[string]any{
			"suggestions": ai.ParseSuggestions(text),
			"model":       cfg.Model,
			"elapsedMs":   elapsedMs,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"text":      strings.Trim(strings.TrimSpace(text), `"`),
		"model":     cfg.Model,
		"elapsedMs": elapsedMs,
	})
}

func (s *Server) handleControllerAITest(w http.ResponseWriter, r *http.Request) {
	if !s.isControllerRequest(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var in struct {
		BaseURL string `json:"baseUrl"`
		Model   string `json:"model"`
		APIKey  string `json:"apiKey"`
	}
	_ = readJSON(r, &in)
	st := s.Store.Settings()
	cfg := ai.Config{
		BaseURL: nonEmpty(in.BaseURL, st.AIBaseURL),
		Model:   nonEmpty(in.Model, st.AIModel),
		APIKey:  nonEmpty(in.APIKey, st.AIAPIKey),
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	started := time.Now()
	models, err := s.AI.ListModels(ctx, cfg)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"models":    models,
		"elapsedMs": time.Since(started).Milliseconds(),
	})
}

func nonEmpty(v, fallback string) string {
	v = strings.TrimSpace(v)
	if v != "" {
		return v
	}
	return fallback
}
