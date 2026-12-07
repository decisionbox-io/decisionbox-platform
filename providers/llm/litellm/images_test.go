package litellm

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestChat_ToolResultImages_Sent(t *testing.T) {
	var raw string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		raw = string(b)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{}}`))
	}))
	defer srv.Close()

	_, err := NewLiteLLMProvider("k", "routed-model", srv.URL, srv.Client()).Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "call_1", Name: "view_image"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{
				CallID: "call_1",
				Images: []gollm.Image{{MediaType: "image/jpeg", Data: []byte("a")}},
			}}},
		},
	})
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if !strings.Contains(raw, `{"role":"user","content":[{"type":"text","text":"Images returned by tool call call_1:"},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,YQ=="}}]}`) {
		t.Errorf("image message missing: %s", raw)
	}
}

// A proxied model's capability is opaque without a network call, so only
// the operator's override turns images on.
func TestSupportsImages_LiteLLM(t *testing.T) {
	if gollm.SupportsImages(providerName, "gpt-4o", nil) {
		t.Error("SupportsImages(litellm) = true without an override")
	}
	if !gollm.SupportsImages(providerName, "gpt-4o", gollm.ProviderConfig{gollm.ImageInputKey: "true"}) {
		t.Error("the operator override must turn images on")
	}
	meta, _ := gollm.GetProviderMeta(providerName)
	for _, f := range meta.ConfigFields {
		if f.Key == gollm.ImageInputKey {
			return
		}
	}
	t.Errorf("config fields lack %q", gollm.ImageInputKey)
}
