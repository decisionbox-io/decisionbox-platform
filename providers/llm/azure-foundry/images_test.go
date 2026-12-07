package azurefoundry

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

var testImageResult = gollm.Message{Role: "user", ToolResults: []gollm.ToolResult{{
	CallID:  "call_1",
	Content: "page 1",
	Images:  []gollm.Image{{MediaType: "image/png", Data: []byte("\x89PNG fake")}},
}}}

func TestOpenAIChat_ToolResultImages_Sent(t *testing.T) {
	var raw string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		raw = string(b)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{}}`))
	}))
	defer server.Close()

	_, err := newTestProvider(server.URL, "gpt-4o").Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "call_1", Name: "view_image"}}},
			testImageResult,
		},
	})
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if !strings.Contains(raw, `"url":"data:image/png;base64,iVBORyBmYWtl"`) {
		t.Errorf("image missing from request: %s", raw)
	}
}

// The Foundry Claude path carries no tool results, so images on one are
// refused, never dropped.
func TestClaudeChat_ToolResultImages_Rejected(t *testing.T) {
	_, err := newTestProvider("http://unused", "claude-sonnet-4-6").Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{testImageResult},
	})
	if !errors.Is(err, gollm.ErrToolsNotSupported) {
		t.Errorf("err = %v, want ErrToolsNotSupported", err)
	}
}

func TestSupportsImages_AzureFoundry(t *testing.T) {
	cases := []struct {
		model, wireOverride string
		want                bool
	}{
		{"gpt-4o", "", true},
		{"gpt-5-mini", "", true},
		{"mistral-large-2411", "", false}, // text-only
		{"claude-sonnet-4-6", "", false},  // Claude path takes no tool results
		{"my-gpt-deployment", "", false},  // customer-named deployment: unknown
		{"my-gpt-deployment", "openai-compat", false},
	}
	for _, c := range cases {
		cfg := gollm.ProviderConfig{"wire_override": c.wireOverride}
		if got := gollm.SupportsImages(providerName, c.model, cfg); got != c.want {
			t.Errorf("SupportsImages(azure-foundry, %q, wire_override=%q) = %v, want %v", c.model, c.wireOverride, got, c.want)
		}
	}
}
