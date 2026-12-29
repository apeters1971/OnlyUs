package ai

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPocketAIClientModelsAndChat(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-key" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{{"id": DefaultModel}},
			})
		case "/v1/chat/completions":
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req["model"] != DefaultModel {
				http.Error(w, "wrong model", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{"message": map[string]string{"content": `["Sounds great!","Let's do it 👍","I'll check and reply shortly."]`}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient()
	cfg := Config{BaseURL: srv.URL, Model: DefaultModel, APIKey: "secret-key"}

	models, err := c.ListModels(context.Background(), cfg)
	if err != nil || len(models) != 1 || models[0] != DefaultModel {
		t.Fatalf("ListModels: got %v err=%v", models, err)
	}

	reply, err := c.Chat(context.Background(), cfg, []Message{{Role: "user", Content: "Hi"}}, 128, 0.4)
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	sugs := ParseSuggestions(reply)
	if len(sugs) != 3 || sugs[0] != "Sounds great!" {
		t.Fatalf("ParseSuggestions: got %v", sugs)
	}
}
