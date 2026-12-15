package openaicompat

import (
	"encoding/json"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestApplyThinkingOff(t *testing.T) {
	cases := []struct {
		name, model, effort string
		want                bool
	}{
		{"qwen3 off", "deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortOff, true},
		{"case and space", "qwen3.5-27b", "  OFF ", true},
		{"qwen3 default", "deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortDefault, false},
		{"qwen3 low", "deepinfra/Qwen/Qwen3.8-27B", gollm.ReasoningEffortLow, false},
		{"qwen3 instruct has no thinking", "Qwen/Qwen3-235B-A22B-Instruct-2507", gollm.ReasoningEffortOff, false},
		{"not qwen", "gpt-4o", gollm.ReasoningEffortOff, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			body := BuildRequestBody(c.model, gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "hi"}}})
			ApplyThinkingOff(&body, c.model, c.effort)
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			got := strings.Contains(string(raw), `"chat_template_kwargs":{"enable_thinking":false}`)
			if got != c.want {
				t.Errorf("thinking switched off = %v, want %v: %s", got, c.want, raw)
			}
			if !c.want && strings.Contains(string(raw), "chat_template_kwargs") {
				t.Errorf("chat_template_kwargs on the wire when not asked for: %s", raw)
			}
		})
	}
	// A nil body is a no-op, not a panic.
	ApplyThinkingOff(nil, "qwen3", gollm.ReasoningEffortOff)
}

// Template arguments another caller already set are kept.
func TestApplyThinkingOffKeepsOtherTemplateArguments(t *testing.T) {
	body := RequestBody{ChatTemplateKwargs: map[string]interface{}{"custom": 1}}
	ApplyThinkingOff(&body, "qwen3-32b", gollm.ReasoningEffortOff)
	if body.ChatTemplateKwargs["custom"] != 1 || body.ChatTemplateKwargs["enable_thinking"] != false {
		t.Errorf("ChatTemplateKwargs = %v", body.ChatTemplateKwargs)
	}
}
