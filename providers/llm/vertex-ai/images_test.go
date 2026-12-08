package vertexai

import (
	"context"
	"errors"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// The Gemini and Claude paths on Vertex carry no tool results, so images on
// one are refused, never dropped.
func TestChat_ToolResultImages_RejectedOnNativeWires(t *testing.T) {
	msg := gollm.Message{Role: "user", ToolResults: []gollm.ToolResult{{
		CallID: "c1",
		Images: []gollm.Image{{MediaType: "image/png", Data: []byte("x")}},
	}}}
	for _, model := range []string{"gemini-2.5-pro", "claude-sonnet-4-6"} {
		_, err := newTestProvider("http://unused", model).Chat(context.Background(), gollm.ChatRequest{
			Messages: []gollm.Message{msg},
		})
		if !errors.Is(err, gollm.ErrToolsNotSupported) {
			t.Errorf("%s: err = %v, want ErrToolsNotSupported", model, err)
		}
	}
}

func TestSupportsImages_VertexAI(t *testing.T) {
	cases := []struct {
		model string
		cfg   gollm.ProviderConfig
		want  bool
	}{
		{"gemini-2.5-pro", nil, false},
		{"claude-sonnet-4-6", nil, false},
		{"meta/llama-3.3-70b-instruct-maas", nil, false},
		{"my-deployed-model", gollm.ProviderConfig{"endpoint_id": "123"}, false},
		{"my-deployed-model", gollm.ProviderConfig{"endpoint_id": "123", gollm.ImageInputKey: "true"}, true},
	}
	for _, c := range cases {
		if got := gollm.SupportsImages(providerName, c.model, c.cfg); got != c.want {
			t.Errorf("SupportsImages(vertex-ai, %q, %v) = %v, want %v", c.model, c.cfg, got, c.want)
		}
	}
}
