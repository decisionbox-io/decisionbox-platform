// Package openaicompat contains a shared helper for providers that speak the
// OpenAI /chat/completions schema. Multiple clouds expose this same wire
// format (OpenAI direct, Azure AI Foundry's /openai path, Bedrock for
// Qwen/DeepSeek/Mistral/Llama, Vertex AI Model Garden MaaS endpoints), so
// keeping the request/response shapes and error extraction in one place
// means a new cloud that speaks this wire needs no schema code of its own.
//
// The helper is intentionally minimal: it handles the fields the DecisionBox
// agent uses today (messages, system prompt, max_tokens, temperature, token
// usage, tool/function calling, and images a tool returns). Streaming and
// logprobs are out of scope — they have no consumer yet and adding them here
// without a consumer would be speculative.
package openaicompat

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// RequestBody is the OpenAI /chat/completions request body.
//
// MaxTokens vs MaxCompletionTokens: OpenAI deprecated `max_tokens` for the
// GPT-5 and reasoning (o1/o3/o4) families — those reject `max_tokens` with
// HTTP 400 and require `max_completion_tokens`. Older chat models
// (gpt-4o, gpt-4.1, gpt-3.5) still take `max_tokens`. BuildRequestBody
// picks the right field by model ID; both are tagged `omitempty` so only
// the one that's set goes on the wire.
type RequestBody struct {
	Model               string    `json:"model"`
	Messages            []Message `json:"messages"`
	MaxTokens           int       `json:"max_tokens,omitempty"`
	MaxCompletionTokens int       `json:"max_completion_tokens,omitempty"`
	Temperature         float64   `json:"temperature,omitempty"`

	// Tools and ToolChoice are populated only when the caller supplies
	// ChatRequest.Tools. Empty slices/strings are omitted so providers
	// that don't support tool use see exactly the request shape they
	// always did.
	Tools      []Tool      `json:"tools,omitempty"`
	ToolChoice interface{} `json:"tool_choice,omitempty"`

	// ResponseFormat is populated only when the caller supplies
	// ChatRequest.ResponseFormat. Omitted otherwise so requests that
	// don't ask for structured output keep exactly the shape they always
	// had.
	ResponseFormat *ResponseFormat `json:"response_format,omitempty"`

	// ReasoningEffort is populated only when the caller named a concrete
	// level. See BuildRequestBody for why an unset effort sends nothing
	// rather than a default.
	ReasoningEffort string `json:"reasoning_effort,omitempty"`

	// ChatTemplateKwargs carries arguments for the server's chat template.
	// Set only by ApplyThinkingOff; omitted otherwise.
	ChatTemplateKwargs map[string]interface{} `json:"chat_template_kwargs,omitempty"`
}

// ApplyThinkingOff switches a Qwen 3 model's thinking off when the request
// asks for ReasoningEffortOff.
//
// Qwen 3 thinks before every answer unless its chat template is told not to,
// and `chat_template_kwargs.enable_thinking=false` is the switch the model
// documents. vLLM and SGLang read it, and LiteLLM forwards it to the hosted
// routes that serve Qwen (verified on DeepInfra through LiteLLM: no reasoning
// returned, and it wins over a reasoning_effort sent alongside it).
//
// Called only by providers whose backends are such servers (LiteLLM and an
// OpenAI-compatible base_url). A managed cloud API (Bedrock, Vertex, Azure)
// builds the same body but may reject an argument it does not know, so it is
// not set there. Only for models that think by default (gollm.ThinksByDefault):
// no other model on this wire documents the argument.
//
// effort is the request's ReasoningEffort as the caller set it, read BEFORE
// gollm.NormalizeReasoningEffort clears it for a model the catalog does not
// list — which is every gateway route.
func ApplyThinkingOff(body *RequestBody, model, effort string) {
	if body == nil || !strings.EqualFold(strings.TrimSpace(effort), gollm.ReasoningEffortOff) || !gollm.ThinksByDefault(model) {
		return
	}
	if body.ChatTemplateKwargs == nil {
		body.ChatTemplateKwargs = map[string]interface{}{}
	}
	body.ChatTemplateKwargs["enable_thinking"] = false
}

// ResponseFormat is the OpenAI `response_format` object. Only the
// json_schema variant is emitted here (Type == "json_schema"); the
// json_object and text variants have no consumer.
type ResponseFormat struct {
	Type       string      `json:"type"`
	JSONSchema *JSONSchema `json:"json_schema,omitempty"`
}

// JSONSchema is the inner object of a json_schema response_format.
// Strict is intentionally left false for schemas that use open-ended
// (dynamic-key) objects: OpenAI strict mode forbids them (it requires
// additionalProperties:false and every property required), which would
// drop such fields. Non-strict json_schema still steers the model to a
// single conforming object while keeping open maps expressible.
type JSONSchema struct {
	Name   string                 `json:"name"`
	Schema map[string]interface{} `json:"schema"`
	Strict bool                   `json:"strict"`
}

// Tool is one entry in the `tools` array. OpenAI distinguishes tool type
// (currently only "function"); keep Type pluggable for future variants.
type Tool struct {
	Type     string       `json:"type"`
	Function ToolFunction `json:"function"`
}

// ToolFunction describes the callable the model may invoke.
type ToolFunction struct {
	Name        string                 `json:"name"`
	Description string                 `json:"description,omitempty"`
	Parameters  map[string]interface{} `json:"parameters"`
}

// Message is one turn in the chat history. For tool-using conversations:
//   - Assistant turns that called a tool have role=assistant and ToolCalls
//     populated; Content may be an empty string.
//   - Tool-result turns have role=tool, ToolCallID bound to the call,
//     and Content carrying the tool output.
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	Name       string     `json:"name,omitempty"`         // legacy function-call naming
	ToolCallID string     `json:"tool_call_id,omitempty"` // only on role=tool
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`

	// Parts, when non-nil, replaces Content on the wire with a content-part
	// array. Only the user message that carries tool images sets it (see
	// toolImagesMessage); every other message marshals exactly as before.
	Parts []ContentPart `json:"-"`
}

// MarshalJSON emits Parts as the "content" array when set and the plain
// struct otherwise, so a request without images is byte-identical to one
// built before Parts existed.
func (m Message) MarshalJSON() ([]byte, error) {
	type plain Message
	if m.Parts == nil {
		return json.Marshal(plain(m))
	}
	return json.Marshal(struct {
		plain
		Content []ContentPart `json:"content"`
	}{plain(m), m.Parts})
}

// ContentPart is one entry of a content-part array: a text part or an
// image_url part carrying a data: URL.
type ContentPart struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *ImageURL `json:"image_url,omitempty"`
}

// ImageURL is the image_url object of an image part.
type ImageURL struct {
	URL string `json:"url"`
}

// ToolCall is one tool invocation from the assistant turn. OpenAI returns
// Function.Arguments as a JSON string; callers parse it into a map.
type ToolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ToolCallFunction `json:"function"`
}

// ToolCallFunction pairs the function name with a JSON-string argument blob.
type ToolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ResponseBody is the OpenAI /chat/completions response body.
type ResponseBody struct {
	ID      string    `json:"id"`
	Model   string    `json:"model"`
	Choices []Choice  `json:"choices"`
	Usage   Usage     `json:"usage"`
	Error   *APIError `json:"error,omitempty"`
}

// Choice is one response candidate. OpenAI-compat APIs always return the
// assistant response in choices[0]; choices[>0] is never populated in
// non-streaming, non-n>1 calls, which is the only mode the agent uses.
type Choice struct {
	Index        int     `json:"index"`
	Message      Message `json:"message"`
	FinishReason string  `json:"finish_reason"`
}

// Usage holds token counts reported by the server. prompt_tokens already
// includes any cached prefix (OpenAI semantics, also followed by vLLM,
// LiteLLM and hosted OpenAI-compatible APIs); the detail objects break it
// down when the server reports them.
type Usage struct {
	PromptTokens            int                      `json:"prompt_tokens"`
	CompletionTokens        int                      `json:"completion_tokens"`
	TotalTokens             int                      `json:"total_tokens"`
	PromptTokensDetails     *PromptTokensDetails     `json:"prompt_tokens_details,omitempty"`
	CompletionTokensDetails *CompletionTokensDetails `json:"completion_tokens_details,omitempty"`
}

// PromptTokensDetails is the prompt-side usage breakdown.
type PromptTokensDetails struct {
	CachedTokens int `json:"cached_tokens"`
}

// CompletionTokensDetails is the completion-side usage breakdown.
type CompletionTokensDetails struct {
	ReasoningTokens int `json:"reasoning_tokens"`
}

// APIError is the error envelope returned by OpenAI-compatible servers when
// the HTTP status is non-2xx. Different backends populate different fields;
// callers should not rely on any one being non-empty.
type APIError struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    string `json:"code"`
	Param   string `json:"param"`
}

// Error implements the error interface.
func (e *APIError) Error() string {
	if e == nil {
		return ""
	}
	if e.Type != "" {
		return e.Type + ": " + e.Message
	}
	return e.Message
}

// BuildRequestBody converts a neutral gollm.ChatRequest to the OpenAI
// wire format. The system prompt is placed as a leading {role:"system"}
// message — this is how every OpenAI-compat server the agent talks to
// expects it (there is no top-level "system" field on this wire).
//
// Callers must supply the concrete model ID; the request's Model field is
// used only when non-empty (providers substitute their default otherwise).
//
// When req.Tools is non-empty, tool definitions are attached and each
// gollm.Message.ToolResults entry is emitted as a role=tool turn.
func BuildRequestBody(model string, req gollm.ChatRequest) RequestBody {
	effectiveModel := req.Model
	if effectiveModel == "" {
		effectiveModel = model
	}

	messages := make([]Message, 0, len(req.Messages)+1)
	if req.SystemPrompt != "" {
		messages = append(messages, Message{Role: "system", Content: req.SystemPrompt})
	}
	for _, m := range req.Messages {
		// A user message carrying ToolResults expands into one role=tool
		// message per result. OpenAI rejects role=tool without a preceding
		// assistant turn carrying tool_calls — the caller is responsible
		// for getting the history right; we only translate.
		if len(m.ToolResults) > 0 {
			for _, r := range m.ToolResults {
				messages = append(messages, Message{
					Role:       "tool",
					Content:    r.Content,
					ToolCallID: r.CallID,
				})
			}
			if img, ok := toolImagesMessage(m.ToolResults); ok {
				messages = append(messages, img)
			}
			continue
		}

		// Assistant message that invoked tools — echo the tool_calls back
		// so OpenAI can correlate the next role=tool message by ID.
		if len(m.ToolCalls) > 0 {
			tcs := make([]ToolCall, len(m.ToolCalls))
			for i, call := range m.ToolCalls {
				args := "{}"
				if call.Input != nil {
					// Serialize to the JSON-string shape OpenAI expects
					// on the wire. We ignore the error because Input is
					// a plain map; failure modes are impossible here.
					b, _ := json.Marshal(call.Input)
					args = string(b)
				}
				tcs[i] = ToolCall{
					ID:   call.ID,
					Type: "function",
					Function: ToolCallFunction{
						Name:      call.Name,
						Arguments: args,
					},
				}
			}
			messages = append(messages, Message{
				Role:      m.Role,
				Content:   m.Content,
				ToolCalls: tcs,
			})
			continue
		}

		messages = append(messages, Message{Role: m.Role, Content: m.Content})
	}

	body := RequestBody{
		Model:    effectiveModel,
		Messages: messages,
	}
	if req.MaxTokens > 0 {
		if usesMaxCompletionTokens(effectiveModel) {
			body.MaxCompletionTokens = req.MaxTokens
		} else {
			body.MaxTokens = req.MaxTokens
		}
	}
	if req.Temperature > 0 {
		body.Temperature = req.Temperature
	}
	if len(req.Tools) > 0 {
		body.Tools = make([]Tool, len(req.Tools))
		for i, t := range req.Tools {
			body.Tools[i] = Tool{
				Type: "function",
				Function: ToolFunction{
					Name:        t.Name,
					Description: t.Description,
					Parameters:  t.InputSchema,
				},
			}
		}
	}
	if tc := translateToolChoice(req.ToolChoice); tc != nil {
		body.ToolChoice = tc
	}
	body.ReasoningEffort = wireReasoningEffort(req.ReasoningEffort)
	if rf := req.ResponseFormat; rf != nil && len(rf.Schema) > 0 {
		name := rf.Name
		if name == "" {
			name = "response"
		}
		body.ResponseFormat = &ResponseFormat{
			Type: "json_schema",
			JSONSchema: &JSONSchema{
				Name:   name,
				Schema: rf.Schema,
				Strict: rf.Strict,
			},
		}
	}
	return body
}

// toolImagesMessage builds the user message that carries the images of a
// group of tool results, and reports false when none has any. A role=tool
// message's content is text only on this wire, so the pictures follow the
// group in one user message, each run of images introduced by the call it
// came from so the model can tell whose they are.
func toolImagesMessage(results []gollm.ToolResult) (Message, bool) {
	var parts []ContentPart
	for _, r := range results {
		if len(r.Images) == 0 {
			continue
		}
		parts = append(parts, ContentPart{Type: "text", Text: "Images returned by tool call " + r.CallID + ":"})
		for _, img := range r.Images {
			parts = append(parts, ContentPart{
				Type:     "image_url",
				ImageURL: &ImageURL{URL: "data:" + img.MediaType + ";base64," + base64.StdEncoding.EncodeToString(img.Data)},
			})
		}
	}
	if parts == nil {
		return Message{}, false
	}
	return Message{Role: "user", Parts: parts}, true
}

// usesMaxCompletionTokens reports whether the given model ID belongs to an
// OpenAI family that requires `max_completion_tokens` instead of the legacy
// `max_tokens` field. Today that covers the GPT-5 family and the reasoning
// models (o1/o3/o4). Match is case-insensitive on the model-ID prefix because
// catalog entries and free-text model IDs vary in casing across UIs.
//
// This is intentionally a prefix check, not an allow-list of exact IDs —
// OpenAI adds dated snapshot suffixes (gpt-5-2025-08-07, o3-mini-2025-01-31)
// and we don't want to chase the catalog. Non-OpenAI providers that share
// this wire (Bedrock OpenAI-compat, Azure, Vertex MaaS) never serve these
// model IDs, so the prefix check is safe across all openaicompat callers.
func usesMaxCompletionTokens(model string) bool {
	m := strings.ToLower(model)
	switch {
	case strings.HasPrefix(m, "gpt-5"):
		return true
	case strings.HasPrefix(m, "o1"), strings.HasPrefix(m, "o3"), strings.HasPrefix(m, "o4"):
		return true
	}
	return false
}

// translateToolChoice maps the wire-neutral string to OpenAI's
// tool_choice field. "" and "auto" omit the field (OpenAI's default).
// "any"/"required" → "required". "none" → "none". Any other value is
// treated as a specific function name: {type: "function", function: {name: X}}.
func translateToolChoice(choice string) interface{} {
	switch choice {
	case "", "auto":
		return nil
	case "any", "required":
		return "required"
	case "none":
		return "none"
	default:
		return map[string]interface{}{
			"type":     "function",
			"function": map[string]interface{}{"name": choice},
		}
	}
}

// ParseResponseBody parses the response body bytes into a neutral
// gollm.ChatResponse. Returns an error if:
//   - the bytes are not valid JSON
//   - the decoded body has zero choices (implies a malformed server response)
//
// Missing usage is tolerated (returns zeros) because some proxies strip it.
func ParseResponseBody(raw []byte) (*gollm.ChatResponse, error) {
	var body ResponseBody
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("parse response: %w", err)
	}
	if len(body.Choices) == 0 {
		return nil, fmt.Errorf("no choices in response")
	}

	choice := body.Choices[0]
	resp := &gollm.ChatResponse{
		Content:    choice.Message.Content,
		Model:      body.Model,
		StopReason: choice.FinishReason,
		Usage: gollm.Usage{
			InputTokens:  body.Usage.PromptTokens,
			OutputTokens: body.Usage.CompletionTokens,
		},
	}
	if d := body.Usage.PromptTokensDetails; d != nil {
		resp.Usage.CacheReadTokens = d.CachedTokens
	}
	if d := body.Usage.CompletionTokensDetails; d != nil {
		resp.Usage.ReasoningTokens = d.ReasoningTokens
	}
	if len(choice.Message.ToolCalls) > 0 {
		resp.ToolCalls = make([]gollm.ToolCall, 0, len(choice.Message.ToolCalls))
		for _, tc := range choice.Message.ToolCalls {
			if tc.Type != "" && tc.Type != "function" {
				// Unknown tool type — skip rather than misrepresent it.
				continue
			}
			// Number-preserving, same as the Anthropic wire: on this wire
			// the arguments arrive as a JSON-encoded string, so they are
			// decoded a second time and would otherwise round here.
			input, _ := gollm.DecodeToolInput([]byte(tc.Function.Arguments))
			resp.ToolCalls = append(resp.ToolCalls, gollm.ToolCall{
				ID:    tc.ID,
				Name:  tc.Function.Name,
				Input: input,
			})
		}
	}
	return resp, nil
}

// ExtractAPIError tries to parse an OpenAI-style error envelope from a
// non-2xx response body. Returns nil if the body is not JSON, does not
// contain an "error" object, or the error has no message. Callers should
// fall back to a raw-body error when this returns nil.
func ExtractAPIError(raw []byte) *APIError {
	var body ResponseBody
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil
	}
	if body.Error == nil {
		return nil
	}
	if body.Error.Message == "" && body.Error.Type == "" {
		return nil
	}
	return body.Error
}

// wireReasoningEffort returns the reasoning_effort value to put on the wire,
// or "" to omit the field.
//
// Only an explicitly named level travels. This wire is shared by every
// OpenAI-compatible backend — OpenAI itself, LiteLLM, vLLM, and the managed
// gateway — and OpenAI rejects reasoning_effort outright on its non-reasoning
// models, so injecting a deployment default here would turn a quality setting
// into a 400 for backends that never asked for it.
//
// The deployment default is therefore resolved one hop later, by whichever
// provider actually speaks to the model and knows whether it takes an effort
// setting (anthropicwire.OutputConfig). For the managed gateway that provider
// is the gateway's own; a request that names no level still reaches the model
// with the deployment default applied there.
//
// ReasoningEffortOn and ReasoningEffortOff are deliberately not translated:
// they are this codebase's intent sentinels, not wire values, and the nearest
// OpenAI equivalents ("minimal", or omitting the field) each mean something
// subtly different on a backend we have not tested them against.
func wireReasoningEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case gollm.ReasoningEffortLow:
		return gollm.ReasoningEffortLow
	case gollm.ReasoningEffortMedium:
		return gollm.ReasoningEffortMedium
	case gollm.ReasoningEffortHigh:
		return gollm.ReasoningEffortHigh
	default:
		return ""
	}
}
