package bedrock

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/bedrockruntime"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/llm/openaicompat"
)

// chatOpenAICompat sends a request to a model on Bedrock that speaks the
// OpenAI /chat/completions wire (Qwen, DeepSeek, Mistral, Llama variants, Grok).
// Unlike Claude-on-Bedrock — which exposes the Anthropic Messages body
// directly on InvokeModel — these models accept the plain OpenAI body.
// The response, served by the same InvokeModel endpoint, comes back in
// OpenAI shape and is parsed by the shared openaicompat helper.
//
// Bedrock InvokeModel ignores the "model" field in the body (the model is
// carried in the ModelId argument) but some backends reject the request
// outright if "model" is missing, so we leave the shared helper's default
// in place.
func (p *BedrockProvider) chatOpenAICompat(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	meta, _ := gollm.GetProviderMeta(providerName)
	// Forward response_format only for a model whose catalog entry declares
	// StructuredOutput (Grok 4.7). Bedrock's OpenAI-compat open models (Qwen,
	// GLM, DeepSeek, …) corrupt their output when a json_schema
	// response_format is set — verified: the same prompt returns clean JSON
	// without it and garbage (broken quotes / truncated fields) with it.
	// Callers gate on ProviderMeta.SupportsStructuredOutput, which is per
	// provider; dropping the field here makes structured output a safe no-op
	// for the models that cannot take it rather than a response-mangling one.
	// Mirrors vertex-ai / azure-foundry.
	if !meta.StructuredOutputFor(req.Model) {
		req.ResponseFormat = nil
	}
	// reasoning_effort survives only for a model the catalog positively
	// identifies as a reasoning model. Everything else is dropped: a
	// catalogued non-reasoning model rejects the field outright, and an
	// UNKNOWN model is dropped too — the set of targets whose capability
	// cannot be known is open (a customer-chosen deployment id, a managed
	// gateway's per-organisation alias), so there is no denial list that
	// covers it and a guess collects a 400. Omitting it there costs
	// nothing: the model applies its own default.
	//
	// The consequence is worth knowing before relying on this field: an
	// effort set by a caller does NOT cross an opaque hop. See
	// NormalizeReasoningEffort, whose doc explains why, including the two
	// rounds of trying it the other way.
	req = gollm.NormalizeReasoningEffort(providerName, req.Model, req)
	body := openaicompat.BuildRequestBody(req.Model, req)
	// A catalogued reasoning model always gets an explicit effort, resolved as
	// on the Anthropic wire: "off" becomes the lowest level, and no preference
	// becomes the deployment default. The shared helper sends neither, which
	// would leave "off" running at Grok 4.7's own default, high.
	if gollm.IsReasoningModel(providerName, req.Model) {
		body.ReasoningEffort = gollm.ResolveReasoningEffort(req.ReasoningEffort)
	}
	// The shared helper picks the token-limit field from bare OpenAI model
	// IDs and never matches a Bedrock profile ("us.openai.gpt-5.6-sol"), so
	// the choice is made here — see bedrockUsesMaxCompletionTokens.
	if bedrockUsesMaxCompletionTokens(req.Model) && body.MaxTokens > 0 {
		body.MaxCompletionTokens = body.MaxTokens
		body.MaxTokens = 0
	}

	raw, err := p.invokeOpenAICompat(ctx, req.Model, body)
	// Bedrock accepts only a subset of JSON Schema and answers 400 to the
	// rest (it wants additionalProperties:false on every object, for one),
	// while callers pass open-ended schemas. The schema is an aid, and every
	// caller also parses an unconstrained reply, so a refused request is sent
	// once more without it. A 400 with another cause simply comes back again.
	if body.ResponseFormat != nil && gollm.UpstreamStatus(err) == http.StatusBadRequest {
		body.ResponseFormat = nil
		raw, err = p.invokeOpenAICompat(ctx, req.Model, body)
	}
	if err != nil {
		return nil, err
	}

	// Bedrock wraps the upstream response verbatim in output.Body when the
	// call succeeds. On a non-2xx the AWS SDK returns an error above, so
	// we do not need to inspect the body for error envelopes here — any
	// OpenAI-style "error" field would only appear if the upstream produced
	// one inside a 200 response, which is not a documented mode.
	resp, err := openaicompat.ParseResponseBody(raw)
	if err != nil {
		return nil, fmt.Errorf("bedrock/openai-compat: %w", err)
	}
	if gollm.IsReasoningModel(providerName, req.Model) {
		addHiddenReasoning(raw, &resp.Usage)
	}
	return resp, nil
}

// invokeOpenAICompat sends one OpenAI-shaped request and returns the raw
// response body.
func (p *BedrockProvider) invokeOpenAICompat(ctx context.Context, model string, body openaicompat.RequestBody) ([]byte, error) {
	reqBody, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("bedrock/openai-compat: failed to marshal request: %w", err)
	}
	output, err := p.client.InvokeModel(ctx, &bedrockruntime.InvokeModelInput{
		ModelId:     aws.String(model),
		ContentType: aws.String("application/json"),
		Accept:      aws.String("application/json"),
		Body:        reqBody,
	})
	if err != nil {
		// Wrapped so the AWS status survives: a ValidationException for
		// an over-long prompt is the caller's request being rejected, and
		// a caller that cannot tell it from an outage retries it for ever.
		return nil, fmt.Errorf("bedrock/openai-compat: InvokeModel failed: %w", gollm.WrapUpstream(providerName, err))
	}
	return output.Body, nil
}

// addHiddenReasoning adds reasoning tokens that the response bills but does
// not count as output. xAI leaves them out of completion_tokens and includes
// them in total_tokens (prompt 32 + completion 9 + reasoning 110 = total 151),
// and AWS documents that Chat Completions on Grok does not report them
// separately, so the total is the only place they show. When the total adds
// up, as it does for OpenAI, nothing changes.
func addHiddenReasoning(raw []byte, usage *gollm.Usage) {
	var body openaicompat.ResponseBody
	if err := json.Unmarshal(raw, &body); err != nil {
		return
	}
	hidden := body.Usage.TotalTokens - body.Usage.PromptTokens - body.Usage.CompletionTokens
	if hidden <= 0 {
		return
	}
	usage.OutputTokens += hidden
	if usage.ReasoningTokens == 0 {
		usage.ReasoningTokens = hidden
	}
}
