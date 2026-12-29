package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	DefaultBaseURL = "http://127.0.0.1:8080/v1"
	DefaultModel   = "Ministral-3-3B-Instruct-2512"
)

type Config struct {
	BaseURL string
	Model   string
	APIKey  string
}

type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type ModelInfo struct {
	ID string `json:"id"`
}

type Client struct {
	HTTP *http.Client
}

func NewClient() *Client {
	return &Client{
		HTTP: &http.Client{Timeout: 45 * time.Second},
	}
}

func normalizeBase(raw string) string {
	u := strings.TrimSpace(raw)
	if u == "" {
		u = DefaultBaseURL
	}
	u = strings.TrimRight(u, "/")
	if !strings.HasSuffix(u, "/v1") && !strings.Contains(u, "/v1/") {
		u += "/v1"
	}
	return u
}

func (c *Client) ListModels(ctx context.Context, cfg Config) ([]string, error) {
	url := normalizeBase(cfg.BaseURL) + "/models"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.APIKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(cfg.APIKey))
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cannot reach PocketAI at %s: %w", url, err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		return nil, fmt.Errorf("PocketAI %s: %s", res.Status, strings.TrimSpace(string(body)))
	}
	var parsed struct {
		Data   []ModelInfo `json:"data"`
		Models []ModelInfo `json:"models"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("invalid models response")
	}
	list := parsed.Data
	if len(list) == 0 {
		list = parsed.Models
	}
	out := make([]string, 0, len(list))
	for _, m := range list {
		if strings.TrimSpace(m.ID) != "" {
			out = append(out, strings.TrimSpace(m.ID))
		}
	}
	return out, nil
}

func (c *Client) Chat(ctx context.Context, cfg Config, msgs []Message, maxTokens int, temp float64) (string, error) {
	if len(msgs) == 0 {
		return "", fmt.Errorf("messages are required")
	}
	if maxTokens <= 0 || maxTokens > 2048 {
		maxTokens = 320
	}
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = DefaultModel
	}
	url := normalizeBase(cfg.BaseURL) + "/chat/completions"

	reqPayload := map[string]any{
		"model":       model,
		"messages":    msgs,
		"max_tokens":  maxTokens,
		"temperature": temp,
		"stream":      false,
		// Disable thinking mode for fast completions on PocketPal / Ministral 3 builds.
		"chat_template_kwargs": map[string]any{"enable_thinking": false},
	}

	out, status, err := c.postChat(ctx, url, cfg.APIKey, reqPayload)
	if err != nil && status == http.StatusBadRequest {
		// Retry without chat_template_kwargs for strict OpenAI-compatible servers.
		delete(reqPayload, "chat_template_kwargs")
		out, _, err = c.postChat(ctx, url, cfg.APIKey, reqPayload)
	}
	return out, err
}

func (c *Client) postChat(ctx context.Context, url, apiKey string, payload map[string]any) (string, int, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(apiKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("cannot reach PocketAI: %w", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if err != nil {
		return "", res.StatusCode, err
	}
	if res.StatusCode >= 300 {
		return "", res.StatusCode, fmt.Errorf("PocketAI %s: %s", res.Status, strings.TrimSpace(string(body)))
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", res.StatusCode, fmt.Errorf("invalid completion response")
	}
	if len(parsed.Choices) == 0 {
		return "", res.StatusCode, fmt.Errorf("empty completion")
	}
	text := strings.TrimSpace(parsed.Choices[0].Message.Content)
	if text == "" {
		text = strings.TrimSpace(parsed.Choices[0].Text)
	}
	if text == "" {
		return "", res.StatusCode, fmt.Errorf("model returned empty text")
	}
	return text, res.StatusCode, nil
}

// ParseSuggestions extracts up to 3 clean reply suggestions from model output (JSON array or line-separated).
func ParseSuggestions(raw string) []string {
	s := strings.TrimSpace(raw)
	// Strip markdown fences if present
	if strings.HasPrefix(s, "```") {
		if idx := strings.IndexByte(s, '\n'); idx >= 0 {
			s = s[idx+1:]
		}
		if end := strings.LastIndex(s, "```"); end >= 0 {
			s = s[:end]
		}
		s = strings.TrimSpace(s)
	}
	var arr []string
	if err := json.Unmarshal([]byte(s), &arr); err == nil && len(arr) > 0 {
		return cleanSuggestions(arr)
	}
	// Try extracting [...] slice
	if l, r := strings.IndexByte(s, '['), strings.LastIndexByte(s, ']'); l >= 0 && r > l {
		if err := json.Unmarshal([]byte(s[l:r+1]), &arr); err == nil && len(arr) > 0 {
			return cleanSuggestions(arr)
		}
	}
	// Fallback: split lines and strip bullets / numbers
	lines := strings.Split(s, "\n")
	return cleanSuggestions(lines)
}

func cleanSuggestions(in []string) []string {
	out := make([]string, 0, 3)
	seen := map[string]bool{}
	for _, item := range in {
		item = strings.TrimSpace(item)
		item = strings.TrimLeft(item, "-•*0123456789.) ")
		item = strings.Trim(item, `"'“”`)
		item = strings.TrimSpace(item)
		if item == "" || len([]rune(item)) > 160 || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
		if len(out) == 3 {
			break
		}
	}
	return out
}
