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
func (p *VertexAIProvider) chatAnthropic(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	// Tool-use on Vertex Claude wire would need the same block plumbing
	// as Bedrock + direct Anthropic. Not yet implemented — tool-dependent
	// flows should route to direct Anthropic or Bedrock.
	if len(req.Tools) > 0 {
		return nil, fmt.Errorf("vertex-ai/anthropic: %w (use direct Anthropic or Bedrock for tool-dependent flows)", gollm.ErrToolsNotSupported)
	}
	for _, m := range req.Messages {
		if len(m.ToolResults) > 0 {
			return nil, fmt.Errorf("vertex-ai/anthropic: tool_results in message but tools not supported: %w", gollm.ErrToolsNotSupported)
		}
	}

	// Build Anthropic Messages API request body
	messages := make([]map[string]interface{}, 0, len(req.Messages))
	for _, msg := range req.Messages {
		messages = append(messages, map[string]interface{}{
			"role":    msg.Role,
			"content": msg.Content,
		})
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
			Text string `json:"text"`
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
	for _, block := range anthropicResp.Content {
		if block.Type == "text" {
			content += block.Text
		}
	}

	return &gollm.ChatResponse{
		Content:    content,
		Model:      anthropicResp.Model,
		StopReason: anthropicResp.StopReason,
		Usage:      anthropicResp.Usage.ToLLM(),
	}, nil
}
