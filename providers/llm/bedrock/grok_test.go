package bedrock

import (
	"context"
	"encoding/json"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// grokRequestBody sends req to model through Chat, the way a project on that
// model does (no wire_override), and returns the body Bedrock received.
func grokRequestBody(t *testing.T, model string, req gollm.ChatRequest) map[string]interface{} {
	t.Helper()
	mock, p := capturingClient([]byte(`{"model":"grok","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":3,"total_tokens":7}}`))
	p.model = model
	req.Model = model
	if req.Messages == nil {
		req.Messages = []gollm.Message{{Role: "user", Content: "ping"}}
	}
	if _, err := p.Chat(context.Background(), req); err != nil {
		t.Fatalf("Chat(%s): %v", model, err)
	}
	var body map[string]interface{}
	if err := json.Unmarshal(mock.lastBody, &body); err != nil {
		t.Fatalf("parse request body: %v", err)
	}
	return body
}

func TestGrok_Catalog(t *testing.T) {
	meta, _ := gollm.GetProviderMeta(providerName)
	us := gollm.TokenPricing{InputPerMillion: 2.20, OutputPerMillion: 6.60, CacheReadPerMillion: 0.55}
	global := gollm.TokenPricing{InputPerMillion: 2.00, OutputPerMillion: 6.00, CacheReadPerMillion: 0.50}
	tests := []struct {
		model   string
		pricing gollm.TokenPricing
		window  int // prompt and answer together
	}{
		{"us.xai.grok-4.7", us, 524288},
		{"global.xai.grok-4.7", global, 524288},
		{"us.xai.grok-4.6", us, 500000},
		{"global.xai.grok-4.6", global, 500000},
	}
	for _, tt := range tests {
		t.Run(tt.model, func(t *testing.T) {
			e, ok := meta.FindModel(tt.model)
			if !ok {
				t.Fatal("not in the catalog")
			}
			if e.Wire != gollm.WireOpenAICompat {
				t.Errorf("wire = %q", e.Wire)
			}
			if e.Pricing != tt.pricing {
				t.Errorf("pricing = %+v, want %+v", e.Pricing, tt.pricing)
			}
			if got := e.MaxInputTokens + e.MaxOutputTokens; got != tt.window {
				t.Errorf("input + output = %d, want the shared window %d", got, tt.window)
			}
			if !e.Reasoning || !gollm.SupportsImages(providerName, tt.model, nil) {
				t.Errorf("reasoning = %v, images = %v, want both", e.Reasoning, e.ImageInput)
			}
		})
	}
}

func TestGrok_ReasoningEffort(t *testing.T) {
	tests := []struct{ requested, deployment, want string }{
		{gollm.ReasoningEffortLow, "", "low"},
		{gollm.ReasoningEffortMedium, "", "medium"},
		{gollm.ReasoningEffortHigh, "", "high"},
		{gollm.ReasoningEffortOff, "", "low"}, // Grok cannot stop reasoning
		{gollm.ReasoningEffortDefault, "", "high"},
		{gollm.ReasoningEffortDefault, "medium", "medium"},
	}
	for _, tt := range tests {
		t.Run(tt.requested+"/"+tt.deployment, func(t *testing.T) {
			t.Setenv(gollm.ReasoningEffortEnvVar, tt.deployment)
			body := grokRequestBody(t, "us.xai.grok-4.7", gollm.ChatRequest{ReasoningEffort: tt.requested})
			if got := body["reasoning_effort"]; got != tt.want {
				t.Errorf("reasoning_effort = %v, want %q", got, tt.want)
			}
		})
	}
}

// A model that is not a catalogued reasoning model must keep getting no
// effort at all: the field is a 400 on many of them.
func TestOpenAICompat_NoReasoningEffortForOtherModels(t *testing.T) {
	body := grokRequestBody(t, "qwen.qwen3-32b-v1:0", gollm.ChatRequest{ReasoningEffort: gollm.ReasoningEffortHigh})
	if got, ok := body["reasoning_effort"]; ok {
		t.Errorf("reasoning_effort = %v, want it omitted", got)
	}
}

func TestGrok_HiddenReasoningIsCountedAsOutput(t *testing.T) {
	tests := []struct {
		name, model, usage        string
		wantOutput, wantReasoning int
	}{
		{"only the total shows it", "us.xai.grok-4.7", `{"prompt_tokens":32,"completion_tokens":9,"total_tokens":151}`, 119, 110},
		{"reported beside the completion", "us.xai.grok-4.7", `{"prompt_tokens":32,"completion_tokens":9,"total_tokens":151,"completion_tokens_details":{"reasoning_tokens":110}}`, 119, 110},
		{"already inside the completion", "us.xai.grok-4.7", `{"prompt_tokens":32,"completion_tokens":119,"total_tokens":151,"completion_tokens_details":{"reasoning_tokens":110}}`, 119, 110},
		{"no total", "us.xai.grok-4.7", `{"prompt_tokens":32,"completion_tokens":9}`, 9, 0},
		{"other models are left alone", "qwen.qwen3-32b-v1:0", `{"prompt_tokens":32,"completion_tokens":9,"total_tokens":151}`, 9, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, p := capturingClient([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":` + tt.usage + `}`))
			resp, err := p.Chat(context.Background(), gollm.ChatRequest{Model: tt.model, Messages: []gollm.Message{{Role: "user", Content: "ping"}}})
			if err != nil {
				t.Fatalf("Chat: %v", err)
			}
			if resp.Usage.InputTokens != 32 || resp.Usage.OutputTokens != tt.wantOutput || resp.Usage.ReasoningTokens != tt.wantReasoning {
				t.Errorf("usage = %+v, want input 32, output %d, reasoning %d", resp.Usage, tt.wantOutput, tt.wantReasoning)
			}
		})
	}
}
