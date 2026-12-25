package bedrock

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/aws/aws-sdk-go-v2/service/bedrockruntime"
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
		model            string
		pricing          gollm.TokenPricing
		window           int // prompt and answer together
		structuredOutput bool
	}{
		{"us.xai.grok-4.7", us, 524288, true},
		{"global.xai.grok-4.7", global, 524288, true},
		{"us.xai.grok-4.6", us, 500000, false},
		{"global.xai.grok-4.6", global, 500000, false},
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
			if got := meta.StructuredOutputFor(tt.model); got != tt.structuredOutput {
				t.Errorf("structured output = %v, want %v", got, tt.structuredOutput)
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

func TestGrok_ResponseFormat(t *testing.T) {
	format := &gollm.ResponseFormat{Name: "answer", Schema: map[string]interface{}{"type": "object"}}
	for model, want := range map[string]bool{
		"us.xai.grok-4.7":     true,
		"global.xai.grok-4.7": true,
		"us.xai.grok-4.6":     false, // not supported on bedrock-runtime
	} {
		t.Run(model, func(t *testing.T) {
			body := grokRequestBody(t, model, gollm.ChatRequest{ResponseFormat: format})
			if _, got := body["response_format"]; got != want {
				t.Errorf("response_format sent = %v, want %v", got, want)
			}
		})
	}
}

// statusError is an AWS-style error carrying an HTTP status.
type statusError int

func (e statusError) Error() string       { return http.StatusText(int(e)) }
func (e statusError) HTTPStatusCode() int { return int(e) }

// schemaRefusingClient fails every request that carries a response_format.
type schemaRefusingClient struct {
	status int
	bodies []map[string]interface{}
}

func (c *schemaRefusingClient) InvokeModel(_ context.Context, in *bedrockruntime.InvokeModelInput, _ ...func(*bedrockruntime.Options)) (*bedrockruntime.InvokeModelOutput, error) {
	var body map[string]interface{}
	if err := json.Unmarshal(in.Body, &body); err != nil {
		return nil, err
	}
	c.bodies = append(c.bodies, body)
	if _, ok := body["response_format"]; ok {
		return nil, statusError(c.status)
	}
	return &bedrockruntime.InvokeModelOutput{Body: []byte(`{"choices":[{"message":{"role":"assistant","content":"{}"},"finish_reason":"stop"}]}`)}, nil
}

func TestGrok_RefusedSchemaIsRetriedWithoutIt(t *testing.T) {
	req := gollm.ChatRequest{
		Model:          "us.xai.grok-4.7",
		Messages:       []gollm.Message{{Role: "user", Content: "ping"}},
		ResponseFormat: &gollm.ResponseFormat{Name: "answer", Schema: map[string]interface{}{"type": "object"}},
	}
	t.Run("400 is retried once without the schema", func(t *testing.T) {
		client := &schemaRefusingClient{status: http.StatusBadRequest}
		resp, err := (&BedrockProvider{client: client}).Chat(context.Background(), req)
		if err != nil {
			t.Fatalf("Chat: %v", err)
		}
		if resp.Content != "{}" || len(client.bodies) != 2 {
			t.Errorf("content = %q after %d calls, want {} after 2", resp.Content, len(client.bodies))
		}
	})
	t.Run("a throttle is not", func(t *testing.T) {
		client := &schemaRefusingClient{status: http.StatusTooManyRequests}
		_, err := (&BedrockProvider{client: client}).Chat(context.Background(), req)
		if !errors.Is(err, statusError(http.StatusTooManyRequests)) || len(client.bodies) != 1 {
			t.Errorf("err = %v after %d calls, want the throttle after 1", err, len(client.bodies))
		}
	})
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
