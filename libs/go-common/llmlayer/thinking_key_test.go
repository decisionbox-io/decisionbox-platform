package llmlayer

import (
	"slices"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// thinking describes the model, not the connection: it lives on the layer
// row, and two layers that differ only by it share one provider.
func TestThinkingIsModelScopedAndNotPartOfTheConnection(t *testing.T) {
	if !slices.Contains(ModelScopedKeys, gollm.ThinkingKey) {
		t.Errorf("ModelScopedKeys %v does not include %q", ModelScopedKeys, gollm.ThinkingKey)
	}
	if got := ModelConfig(map[string]string{gollm.ThinkingKey: "off", "base_url": "http://x"}); got[gollm.ThinkingKey] != "off" || got["base_url"] != "" {
		t.Errorf("ModelConfig = %v, want only thinking kept", got)
	}
	base := gollm.ProviderConfig{"base_url": "http://x"}
	off := gollm.ProviderConfig{"base_url": "http://x", gollm.ThinkingKey: "off"}
	if ConfigKey(base) != ConfigKey(off) {
		t.Error("thinking changed the connection key; it is applied per request")
	}
}

// Every caller that builds a request from a spec asks it for the effort, so
// "thinking off" has to come out of ReasoningEffort — and win over a
// reasoning opt-in.
func TestLayerSpecReasoningEffortHonoursThinkingOff(t *testing.T) {
	cases := []struct {
		spec LayerSpec
		want string
	}{
		{LayerSpec{}, gollm.ReasoningEffortDefault},
		{LayerSpec{Reasoning: true}, gollm.ReasoningEffortOn},
		{LayerSpec{Config: map[string]string{gollm.ThinkingKey: "off"}}, gollm.ReasoningEffortOff},
		{LayerSpec{Reasoning: true, Config: map[string]string{gollm.ThinkingKey: "off"}}, gollm.ReasoningEffortOff},
	}
	for _, c := range cases {
		if got := c.spec.ReasoningEffort(); got != c.want {
			t.Errorf("ReasoningEffort(%+v) = %q, want %q", c.spec, got, c.want)
		}
	}
}

// A call sized for a model that answers directly gets thinking headroom when
// the layer's model thinks first, and never more than the layer accepts.
func TestLayerSpecAnswerBudget(t *testing.T) {
	direct := LayerSpec{Provider: "litellm", Model: "gpt-4o"}
	if got := direct.AnswerBudget(1500); got != 1500 {
		t.Errorf("direct model: AnswerBudget(1500) = %d, want 1500", got)
	}
	qwen := LayerSpec{Provider: "litellm", Model: "deepinfra/Qwen/Qwen3.8-27B"}
	if !qwen.Thinks() {
		t.Fatal("a Qwen 3 route must count as thinking")
	}
	if got := qwen.AnswerBudget(1500); got != 1500+ThinkingHeadroom {
		t.Errorf("thinking model: AnswerBudget(1500) = %d, want %d", got, 1500+ThinkingHeadroom)
	}
	opted := LayerSpec{Provider: "litellm", Model: "gpt-4o", Reasoning: true}
	if got := opted.AnswerBudget(3000); got != 3000+ThinkingHeadroom {
		t.Errorf("reasoning opt-in: AnswerBudget(3000) = %d, want %d", got, 3000+ThinkingHeadroom)
	}
	capped := LayerSpec{Provider: "litellm", Model: "deepinfra/Qwen/Qwen3.8-27B", Config: map[string]string{"max_output_tokens": "8000"}}
	if got := capped.AnswerBudget(1500); got != 8000 {
		t.Errorf("operator ceiling: AnswerBudget(1500) = %d, want 8000", got)
	}
}
