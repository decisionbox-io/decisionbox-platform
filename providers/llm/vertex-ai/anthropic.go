package vertexai

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/llm/anthropicwire"
)

// chatAnthropic sends a request to a Claude model on Vertex AI.
// Uses the Anthropic Messages API format via Vertex AI's rawPredict endpoint.
//
// Tools, tool results and structured output use the same block plumbing as
// Bedrock and the direct Anthropic API (anthropicwire): they speak the same
// Messages API, only the endpoint and the anthropic_version differ.
func (p *VertexAIProvider) chatAnthropic(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	// Structured output: the Anthropic wire has no response_format field,
	// so a ResponseFormat becomes a single forced tool. No-op when unset
	// or the caller supplied its own tools.
	req, structured := gollm.ApplyResponseFormatAsTool(req)
	if gollm.RejectsForcedToolChoice(providerName, req.Model) {
		req = gollm.RelaxForcedToolChoice(req)
	}

	messages, err := anthropicwire.Messages(req.Messages)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: %w", err)
	}
	if p.promptCache && anthropicwire.CacheConversationTail(len(messages)) {
		anthropicwire.MarkLastMessage(messages)
	}

	maxTokens := req.MaxTokens
	if maxTokens == 0 {
		maxTokens = 4096
	}

	body := map[string]interface{}{
		"anthropic_version": "vertex-2023-10-16",
		"messages":          messages,
		"max_tokens":        maxTokens,
	}

	if req.SystemPrompt != "" {
		body["system"] = anthropicwire.SystemField(req.SystemPrompt, p.promptCache)
	}

	if req.Temperature > 0 {
		body["temperature"] = req.Temperature
	}
	if len(req.Tools) > 0 {
		body["tools"] = anthropicwire.Tools(req.Tools)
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
		return nil, fmt.Errorf("vertex-ai/anthropic: failed to marshal request: %w", err)
	}

	// Vertex AI endpoint for Claude
	// Global endpoint has no region prefix: https://aiplatform.googleapis.com/...
	// Regional endpoints use: https://{location}-aiplatform.googleapis.com/...
	var host string
	if p.location == "global" {
		host = "aiplatform.googleapis.com"
	} else {
		host = fmt.Sprintf("%s-aiplatform.googleapis.com", p.location)
	}
	endpoint := fmt.Sprintf(
		"https://%s/v1/projects/%s/locations/%s/publishers/anthropic/models/%s:rawPredict",
		host, p.projectID, p.location, req.Model,
	)

	httpReq, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(reqBody))
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: failed to create request: %w", err)
	}

	// GCP auth token
	token, err := p.auth.token(ctx)
	if err != nil {
		return nil, err
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)
	if p.useQuotaProjectHeader {
		httpReq.Header.Set("X-Goog-User-Project", p.projectID)
	}

	httpResp, err := p.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: request failed: %w", err)
	}
	defer httpResp.Body.Close()

	respBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: failed to read response: %w", err)
	}

	if httpResp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("vertex-ai/anthropic: API error (status %d): %s", httpResp.StatusCode, string(respBody))
	}

	// Parse Anthropic Messages API response (same format as direct Claude)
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

	if err := json.Unmarshal(respBody, &anthropicResp); err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: failed to parse response: %w", err)
	}

	if err := gollm.RefusalError(anthropicResp.StopReason, req.Model, anthropicResp.Usage.ToLLM()); err != nil {
		return nil, fmt.Errorf("vertex-ai/anthropic: %w", err)
	}

	content := ""
	var toolCalls []gollm.ToolCall
	for _, block := range anthropicResp.Content {
		switch block.Type {
		case "text":
			content += block.Text
		case "tool_use":
			// Number-preserving, and a truncated input still yields the
			// call (with a nil input) — see the Bedrock wire.
			input, _ := gollm.DecodeToolInput(block.Input)
			toolCalls = append(toolCalls, gollm.ToolCall{ID: block.ID, Name: block.Name, Input: input})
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
		return nil, fmt.Errorf("vertex-ai/anthropic: %w", err)
	}
	return resp, nil
}
