package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestChat_ToolResultImages_FollowAsUserMessage(t *testing.T) {
	var raw []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ = io.ReadAll(r.Body)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{}}`))
	}))
	defer server.Close()

	_, err := NewOpenAIProvider("test-key", "gpt-4o", server.URL, 0).Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "call_1", Name: "view_image"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{
				CallID:  "call_1",
				Content: "page 1",
				Images:  []gollm.Image{{MediaType: "image/png", Data: []byte("\x89PNG fake")}},
			}}},
		},
	})
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	var body struct {
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Messages) != 3 || body.Messages[1].Role != "tool" || string(body.Messages[1].Content) != `"page 1"` {
		t.Fatalf("tool message changed: %s", raw)
	}
	if body.Messages[2].Role != "user" || !strings.Contains(string(body.Messages[2].Content), `"url":"data:image/png;base64,iVBORyBmYWtl"`) {
		t.Errorf("image message = %s", raw)
	}
}

func TestSupportsImages_OpenAI(t *testing.T) {
	cases := []struct {
		model string
		want  bool
	}{
		{"gpt-4o", true},
		{"gpt-4o-2024-08-06", true}, // snapshot alias
		{"gpt-4.1-mini", true},
		{"gpt-5-nano", true},
		{"o3", true},
		// Gateway aliases: the catalog cannot know the backend an org routes
		// to; the gateway reports image_input per alias (ResolveModelInfo).
		{"decisionbox-analysis-model", false},
		{"decisionbox-blurb-model", false},
		{"my-local-model", false}, // uncatalogued behind base_url
	}
	for _, c := range cases {
		if got := gollm.SupportsImages(providerName, c.model, nil); got != c.want {
			t.Errorf("SupportsImages(openai, %q) = %v, want %v", c.model, got, c.want)
		}
	}
	if !gollm.SupportsImages(providerName, "my-local-model", gollm.ProviderConfig{gollm.ImageInputKey: "true"}) {
		t.Error("the operator override must turn images on")
	}
	if gollm.SupportsImages(providerName, "gpt-4o", gollm.ProviderConfig{gollm.ImageInputKey: "false"}) {
		t.Error("the operator override must turn images off")
	}
}

func TestImageInputConfigFieldDeclared(t *testing.T) {
	meta, _ := gollm.GetProviderMeta(providerName)
	for _, f := range meta.ConfigFields {
		if f.Key == gollm.ImageInputKey {
			return
		}
	}
	t.Errorf("config fields lack %q", gollm.ImageInputKey)
}
