package azurefoundry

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

// claudeChat sends a request to Claude on Azure AI Foundry.
// Uses the Anthropic Messages API format at {endpoint}/anthropic/v1/messages.
//
// Reference: https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
func (p *AzureFoundryProvider) claudeChat(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	// Tool-use on the Foundry Claude wire would require the same content-
	// block plumbing as Bedrock and direct Anthropic. Not implemented
	// today — tool-dependent flows (e.g. /ask function-calling) run
	// against direct Anthropic or Bedrock. Reject explicitly rather than
	// silently drop tool definitions.
	if len(req.Tools) > 0 {
		return nil, fmt.Errorf("azure-foundry/claude: %w (use direct Anthropic or Bedrock for tool-dependent flows)", gollm.ErrToolsNotSupported)
	}
	for _, m := range req.Messages {
		if len(m.ToolResults) > 0 {
			return nil, fmt.Errorf("azure-foundry/claude: tool_results in message but tools not supported: %w", gollm.ErrToolsNotSupported)
		}
	}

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
		"model":      req.Model,
		"messages":   messages,
		"max_tokens": maxTokens,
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
		return nil, fmt.Errorf("azure-foundry/claude: failed to marshal request: %w", err)
	}

	endpoint := p.endpoint + "/anthropic/v1/messages"

	httpReq, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(reqBody))
	if err != nil {
		return nil, fmt.Errorf("azure-foundry/claude: failed to create request: %w", err)
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("api-key", p.apiKey)
	httpReq.Header.Set("anthropic-version", "2023-06-01")

	httpResp, err := p.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("azure-foundry/claude: request failed: %w", err)
	}
	defer httpResp.Body.Close()

	respBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return nil, fmt.Errorf("azure-foundry/claude: failed to read response: %w", err)
	}

	if httpResp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("azure-foundry/claude: API error (status %d): %s", httpResp.StatusCode, string(respBody))
	}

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
		return nil, fmt.Errorf("azure-foundry/claude: failed to parse response: %w", err)
	}

	if err := gollm.RefusalError(anthropicResp.StopReason, req.Model, anthropicResp.Usage.ToLLM()); err != nil {
		return nil, fmt.Errorf("azure-foundry/claude: %w", err)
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
