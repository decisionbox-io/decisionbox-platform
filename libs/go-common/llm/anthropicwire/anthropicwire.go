// Package anthropicwire holds request/response pieces shared by every
// provider that speaks the Anthropic Messages wire (claude, bedrock,
// vertex-ai, azure-foundry), so prompt caching and usage accounting
// behave identically whichever cloud serves Claude.
package anthropicwire

import (
	"encoding/base64"
	"fmt"
	"strings"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// CacheControl returns a fresh breakpoint marker, the value the Messages
// API accepts as `cache_control` on a system or content block. "ephemeral"
// is the only type the API defines. Fresh per call so callers may attach
// it to several blocks without aliasing.
func CacheControl() map[string]interface{} {
	return map[string]interface{}{"type": "ephemeral"}
}

// SystemField returns the value for the request's "system" field. With
// caching off it is the plain prompt string (the historical wire shape).
// With caching on it is a single text block carrying a cache breakpoint,
// so every call that shares the system prompt — each exploration step,
// each verifier round — reads it from the cache.
func SystemField(prompt string, cache bool) interface{} {
	if !cache {
		return prompt
	}
	return []map[string]interface{}{{"type": "text", "text": prompt, "cache_control": CacheControl()}}
}

// CacheConversationTail reports whether the final message of a request
// should carry a cache breakpoint. Only multi-turn requests re-send their
// prefix on the next call; marking a single-message request would pay the
// cache-write premium for a prefix nothing reads back.
func CacheConversationTail(messageCount int) bool {
	return messageCount > 1
}

// MarkLastMessage puts a cache breakpoint on the final content block of
// the last message in a map-shaped messages array, converting a plain
// string content into a one-block list. The next call of a multi-turn
// loop re-sends this whole prefix and reads it from the cache. No-op for
// an empty array or empty content.
func MarkLastMessage(messages []map[string]interface{}) {
	if len(messages) == 0 {
		return
	}
	last := messages[len(messages)-1]
	switch c := last["content"].(type) {
	case string:
		if c != "" {
			last["content"] = []map[string]interface{}{{"type": "text", "text": c, "cache_control": CacheControl()}}
		}
	case []map[string]interface{}:
		if len(c) > 0 {
			c[len(c)-1]["cache_control"] = CacheControl()
		}
	}
}

// ToolResultContent returns the value for a tool_result block's "content"
// field. A result without images keeps the plain string, so the request is
// byte-identical to one built before images existed and its cached prefix
// still matches. A result with images becomes a block list: the text (when
// there is any — the API rejects an empty text block), then one base64
// image block per picture.
func ToolResultContent(r gollm.ToolResult) interface{} {
	if len(r.Images) == 0 {
		return r.Content
	}
	blocks := make([]map[string]interface{}, 0, len(r.Images)+1)
	if r.Content != "" {
		blocks = append(blocks, map[string]interface{}{"type": "text", "text": r.Content})
	}
	for _, img := range r.Images {
		blocks = append(blocks, map[string]interface{}{
			"type": "image",
			"source": map[string]interface{}{
				"type":       "base64",
				"media_type": img.MediaType,
				"data":       base64.StdEncoding.EncodeToString(img.Data),
			},
		})
	}
	return blocks
}

// Usage mirrors the Messages API usage object, including the prompt-cache
// counters and the thinking share of the output. Anthropic's input_tokens
// counts only the uncached tail of the prompt; output_tokens includes the
// thinking tokens.
type Usage struct {
	InputTokens              int `json:"input_tokens"`
	OutputTokens             int `json:"output_tokens"`
	CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
	CacheReadInputTokens     int `json:"cache_read_input_tokens"`
	OutputTokensDetails      struct {
		ThinkingTokens int `json:"thinking_tokens"`
	} `json:"output_tokens_details"`
}

// ToLLM converts to the provider-neutral Usage, whose InputTokens is the
// total prompt (uncached + cache write + cache read) with the cache split
// carried alongside.
func (u Usage) ToLLM() gollm.Usage {
	return gollm.Usage{
		InputTokens:      u.InputTokens + u.CacheCreationInputTokens + u.CacheReadInputTokens,
		OutputTokens:     u.OutputTokens,
		CacheReadTokens:  u.CacheReadInputTokens,
		CacheWriteTokens: u.CacheCreationInputTokens,
		ReasoningTokens:  u.OutputTokensDetails.ThinkingTokens,
	}
}

// ToolChoice maps the wire-neutral ChatRequest.ToolChoice to the Messages
// API tool_choice object. "" / "auto" map to nil (the API default) unless
// disableParallel is set, in which case an explicit auto choice carries
// the flag — that is the shape a relaxed structured-output request needs
// (see gollm.RelaxForcedToolChoice) so the model still returns a single
// object. disableParallel is ignored for "none".
func ToolChoice(choice string, disableParallel bool) map[string]interface{} {
	var tc map[string]interface{}
	switch choice {
	case "", "auto":
		if !disableParallel {
			return nil
		}
		tc = map[string]interface{}{"type": "auto"}
	case "any", "required":
		tc = map[string]interface{}{"type": "any"}
	case "none":
		return map[string]interface{}{"type": "none"}
	default:
		tc = map[string]interface{}{"type": "tool", "name": choice}
	}
	if disableParallel {
		tc["disable_parallel_tool_use"] = true
	}
	return tc
}

// ThinkingOff returns the `thinking` field that switches thinking off when
// the request asks for ReasoningEffortOff and the model has a way to do it
// (offType, from gollm.ThinkingOffType); nil otherwise. When it is set the
// request carries no output_config: there is no thinking to put an effort on.
func ThinkingOff(effort, offType string) map[string]interface{} {
	if offType == "" || strings.ToLower(strings.TrimSpace(effort)) != gollm.ReasoningEffortOff {
		return nil
	}
	return map[string]interface{}{"type": offType}
}

// OutputConfig returns the value for the request's "output_config" field, or
// nil when the request should not carry one.
//
// `output_config.effort` is how the Anthropic wire exposes reasoning depth on
// the models that have it. It is gated on modelTakesEffort — the catalog's
// Reasoning flag — because a model that predates the field rejects the whole
// request, so sending it unconditionally would break every older Claude
// deployment to configure the newer ones.
//
// Effort matters more than it reads: on these models thinking cannot be
// disabled and its tokens are billed inside max_tokens, so effort decides how
// much of the output budget the answer gets. Raising it without also sizing
// max_tokens from the model's own cap truncates the answer instead of
// improving it.
func OutputConfig(effort string, modelTakesEffort bool) map[string]interface{} {
	if !modelTakesEffort {
		return nil
	}
	resolved := gollm.ResolveReasoningEffort(effort)
	if resolved == "" {
		return nil
	}
	return map[string]interface{}{"effort": resolved}
}

// Messages translates the neutral Message shape into
// Anthropic's content-block format. Simple text messages stay as a
// {role, content: "text"} pair; tool-result messages expand into a
// content-array with tool_result blocks; and assistant messages with
// ToolCalls populated are echoed back as tool_use content blocks so
// Anthropic can correlate the next turn's tool_result.tool_use_id.
func Messages(msgs []gollm.Message) ([]map[string]interface{}, error) {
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
					"content":     ToolResultContent(r),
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

// Tools translates the neutral tool definitions into the Messages API
// `tools` array.
func Tools(tools []gollm.ToolDefinition) []map[string]interface{} {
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
