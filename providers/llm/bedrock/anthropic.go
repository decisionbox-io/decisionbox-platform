package bedrock

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/bedrockruntime"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/llm/anthropicwire"
)

// chatAnthropic sends a request to a Claude model on Bedrock using
// InvokeModel. Uses the Anthropic Messages API format with the
// bedrock-specific anthropic_version string baked into the JSON body
// (Bedrock does not accept the anthropic-version HTTP header that
// api.anthropic.com expects).
//
// When ChatRequest.Tools is non-empty the request includes tool_use blocks
// and the response is parsed for tool_use content; ChatResponse.ToolCalls
// carries the parsed calls. Mirrors providers/llm/claude for the on-wire
// format — they talk the same Anthropic Messages API, just at different
// endpoints.
func (p *BedrockProvider) chatAnthropic(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	// Structured output: the Anthropic wire has no response_format field,
	// so a ResponseFormat becomes a single forced tool. No-op when unset
	// or the caller supplied its own tools.
	req, structured := gollm.ApplyResponseFormatAsTool(req)
	if gollm.RejectsForcedToolChoice(providerName, req.Model) {
		req = gollm.RelaxForcedToolChoice(req)
	}

	messages, err := buildAnthropicMessages(req.Messages)
	if err != nil {
		return nil, fmt.Errorf("bedrock/anthropic: %w", err)
	}

	maxTokens := req.MaxTokens
	if maxTokens == 0 {
		maxTokens = 4096
	}

	body := map[string]interface{}{
		"anthropic_version": "bedrock-2023-05-31",
		"messages":          messages,
		"max_tokens":        maxTokens,
	}

	if req.SystemPrompt != "" {
		body["system"] = anthropicwire.SystemField(req.SystemPrompt, p.promptCache)
	}
	if p.promptCache && anthropicwire.CacheConversationTail(len(messages)) {
		anthropicwire.MarkLastMessage(messages)
	}

	if req.Temperature > 0 {
		body["temperature"] = req.Temperature
	}

	if len(req.Tools) > 0 {
		body["tools"] = buildAnthropicTools(req.Tools)
	}
	// The synthetic structured-output tool asks for a single object, so
	// parallel tool use is disabled on it (DisableParallelToolUse).
	if tc := anthropicwire.ToolChoice(req.ToolChoice, req.DisableParallelToolUse); tc != nil {
		body["tool_choice"] = tc
	}
	if th := anthropicwire.ThinkingOff(req.ReasoningEffort, gollm.ThinkingOffType(providerName, req.Model)); th != nil {
		body["thinking"] = th
	} else if oc := anthropicwire.OutputConfig(req.ReasoningEffort, gollm.IsReasoningModel(providerName, req.Model)); oc != nil {
		body["output_config"] = oc
	}

	reqBody, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("bedrock/anthropic: failed to marshal request: %w", err)
	}

	output, err := p.client.InvokeModel(ctx, &bedrockruntime.InvokeModelInput{
		ModelId:     aws.String(req.Model),
		ContentType: aws.String("application/json"),
		Accept:      aws.String("application/json"),
		Body:        reqBody,
	})
	if err != nil {
		// Wrapped so the AWS status survives: a ValidationException for
		// an over-long prompt is the caller's request being rejected, and
		// a caller that cannot tell it from an outage retries it for ever.
		return nil, fmt.Errorf("bedrock/anthropic: InvokeModel failed: %w", gollm.WrapUpstream(providerName, err))
	}

	var anthropicResp struct {
		Content []struct {
			Type string `json:"type"`
			// text
			Text string `json:"text,omitempty"`
			// tool_use
			ID    string          `json:"id,omitempty"`
			Name  string          `json:"name,omitempty"`
			Input json.RawMessage `json:"input,omitempty"`
		} `json:"content"`
		Model      string              `json:"model"`
		StopReason string              `json:"stop_reason"`
		Usage      anthropicwire.Usage `json:"usage"`
	}

	if err := json.NewDecoder(bytes.NewReader(output.Body)).Decode(&anthropicResp); err != nil {
		return nil, fmt.Errorf("bedrock/anthropic: failed to parse response: %w", err)
	}

	if err := gollm.RefusalError(anthropicResp.StopReason, req.Model, anthropicResp.Usage.ToLLM()); err != nil {
		return nil, fmt.Errorf("bedrock/anthropic: %w", err)
	}

	content := ""
	var toolCalls []gollm.ToolCall
	for _, block := range anthropicResp.Content {
		switch block.Type {
		case "text":
			content += block.Text
		case "tool_use":
			// Number-preserving: a tool input is data the caller gave the
			// schema for, so an integer past 2^53 must come back as the
			// model sent it. A parse failure still appends the call with a
			// nil input, as before — a truncated tool_use block is a
			// truncated answer, not a reason to drop the turn.
			input, _ := gollm.DecodeToolInput(block.Input)
			toolCalls = append(toolCalls, gollm.ToolCall{
				ID:    block.ID,
				Name:  block.Name,
				Input: input,
			})
		}
	}

	resp := &gollm.ChatResponse{
		Content:    content,
		Model:      anthropicResp.Model,
		StopReason: anthropicResp.StopReason,
		Usage:      anthropicResp.Usage.ToLLM(),
		ToolCalls:  toolCalls,
	}
	if err := gollm.NormalizeStructuredToolResponse(resp, structured, req.ResponseFormat); err != nil {
		return nil, fmt.Errorf("bedrock/anthropic: %w", err)
	}
	return resp, nil
}

// buildAnthropicMessages translates the neutral Message shape into
// Anthropic's content-block format. Simple text messages stay as a
// {role, content: "text"} pair; tool-result messages expand into a
// content-array with tool_result blocks; and assistant messages with
// ToolCalls populated are echoed back as tool_use content blocks so
// Anthropic can correlate the next turn's tool_result.tool_use_id.
func buildAnthropicMessages(msgs []gollm.Message) ([]map[string]interface{}, error) {
	out := make([]map[string]interface{}, 0, len(msgs))
	for _, m := range msgs {
		if len(m.ToolResults) > 0 {
			if m.Role != "user" {
				return nil, fmt.Errorf("tool_results may only accompany role=user, got %q", m.Role)
			}
			blocks := make([]map[string]interface{}, 0, len(m.ToolResults)+1)
			for _, r := range m.ToolResults {
				b := map[string]interface{}{
					"type":        "tool_result",
					"tool_use_id": r.CallID,
					"content":     anthropicwire.ToolResultContent(r),
				}
				if r.IsError {
					b["is_error"] = true
				}
				blocks = append(blocks, b)
			}
			if m.Content != "" {
				blocks = append(blocks, map[string]interface{}{"type": "text", "text": m.Content})
			}
			out = append(out, map[string]interface{}{"role": m.Role, "content": blocks})
			continue
		}

		if len(m.ToolCalls) > 0 {
			if m.Role != "assistant" {
				return nil, fmt.Errorf("tool_calls may only accompany role=assistant, got %q", m.Role)
			}
			blocks := make([]map[string]interface{}, 0, len(m.ToolCalls)+1)
			if m.Content != "" {
				blocks = append(blocks, map[string]interface{}{"type": "text", "text": m.Content})
			}
			for _, call := range m.ToolCalls {
				input := call.Input
				if input == nil {
					input = map[string]interface{}{}
				}
				blocks = append(blocks, map[string]interface{}{
					"type":  "tool_use",
					"id":    call.ID,
					"name":  call.Name,
					"input": input,
				})
			}
			out = append(out, map[string]interface{}{"role": m.Role, "content": blocks})
			continue
		}

		out = append(out, map[string]interface{}{"role": m.Role, "content": m.Content})
	}
	return out, nil
}

func buildAnthropicTools(tools []gollm.ToolDefinition) []map[string]interface{} {
	out := make([]map[string]interface{}, len(tools))
	for i, t := range tools {
		out[i] = map[string]interface{}{
			"name":         t.Name,
			"description":  t.Description,
			"input_schema": t.InputSchema,
		}
	}
	return out
}
