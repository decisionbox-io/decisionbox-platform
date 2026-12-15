package litellm

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// chatBody sends one request through the provider and returns the body the
// proxy received.
func chatBody(t *testing.T, model, effort string) map[string]interface{} {
	t.Helper()
	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(r.Body)
		_, _ = w.Write([]byte(`{"model":"m","choices":[{"message":{"role":"assistant","content":"ok"},` +
			`"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`))
	}))
	defer srv.Close()

	p := NewLiteLLMProvider("sk-virtual", model, srv.URL, srv.Client())
	if _, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages:        []gollm.Message{{Role: "user", Content: "hi"}},
		ReasoningEffort: effort,
	}); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	var got map[string]interface{}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("body is not JSON: %v (%s)", err, body)
	}
	return got
}

// A Qwen 3 route behind the proxy is uncatalogued, so normalising the effort
// clears it. "Thinking off" must survive that and reach the proxy as the
// chat-template switch the model documents, or the setting does nothing on
// exactly the routes it exists for.
func TestChat_ThinkingOffReachesAQwen3RouteAsTheChatTemplateSwitch(t *testing.T) {
	got := chatBody(t, "deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortOff)
	kw, ok := got["chat_template_kwargs"].(map[string]interface{})
	if !ok {
		t.Fatalf("chat_template_kwargs missing: %v", got)
	}
	if v, ok := kw["enable_thinking"].(bool); !ok || v {
		t.Errorf("enable_thinking = %v, want false", kw["enable_thinking"])
	}
	if _, sent := got["reasoning_effort"]; sent {
		t.Errorf("reasoning_effort sent alongside thinking off: %v", got)
	}
}

// Nothing changes for a request that does not ask for off, or for a model
// that does not document the switch.
func TestChat_NoChatTemplateSwitchUnlessOffOnAThinkingQwen(t *testing.T) {
	cases := []struct{ model, effort string }{
		{"deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortDefault},
		{"deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortHigh},
		{"deepinfra/Qwen/Qwen3-235B-A22B-Instruct-2507", gollm.ReasoningEffortOff},
		{"gpt-4o", gollm.ReasoningEffortOff},
		{"opus-4.8", gollm.ReasoningEffortOff},
	}
	for _, c := range cases {
		if got := chatBody(t, c.model, c.effort); got["chat_template_kwargs"] != nil {
			t.Errorf("%s effort %q: chat_template_kwargs = %v, want none", c.model, c.effort, got["chat_template_kwargs"])
		}
	}
}
