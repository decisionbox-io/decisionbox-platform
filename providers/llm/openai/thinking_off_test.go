package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// An OpenAI-compatible base_url is how a self-hosted vLLM serving Qwen 3 is
// reached, so "thinking off" has to arrive there as the chat-template switch.
func TestChat_ThinkingOffOnAnOpenAICompatibleQwen3(t *testing.T) {
	var body map[string]interface{}
	server := mockOpenAIServer(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],` +
			`"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	})
	defer server.Close()

	for _, c := range []struct {
		model, effort string
		want          bool
	}{
		{"Qwen/Qwen3.8-27B", gollm.ReasoningEffortOff, true},
		{"Qwen/Qwen3.8-27B", gollm.ReasoningEffortDefault, false},
		{"gpt-4o", gollm.ReasoningEffortOff, false},
	} {
		body = nil
		p := NewOpenAIProvider("test-key", c.model, server.URL, 0)
		if _, err := p.Chat(context.Background(), gollm.ChatRequest{
			Messages:        []gollm.Message{{Role: "user", Content: "hi"}},
			ReasoningEffort: c.effort,
		}); err != nil {
			t.Fatalf("%s: Chat: %v", c.model, err)
		}
		_, got := body["chat_template_kwargs"]
		if got != c.want {
			t.Errorf("%s effort %q: chat_template_kwargs present = %v, want %v (%v)", c.model, c.effort, got, c.want, body)
		}
	}
}
