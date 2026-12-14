package vertexai

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// chatGoogleNative sends a request to a Google-native model (Gemini) on
// Vertex AI using the generateContent REST API.
//
// What the neutral request maps to on this wire:
//
//   - SystemPrompt → systemInstruction.
//   - Tools → tools[0].functionDeclarations, each tool's JSON Schema sent as
//     parametersJsonSchema; ToolChoice → toolConfig.functionCallingConfig.
//   - An assistant message's ToolCalls → functionCall parts, each carrying
//     the thought signature the model attached to it (ToolCall.Signature).
//     Gemini 3 and later reject a turn whose function call lost it.
//   - A user message's ToolResults → functionResponse parts, all in one
//     content and in the order of the calls they answer, which is what
//     Gemini requires for parallel calls. Images travel as inlineData parts
//     nested in the function response.
//   - ResponseFormat (only when the caller sent no tools) →
//     responseMimeType application/json plus responseJsonSchema, or, for a
//     Prose format, JSON mode with the schema in the system instruction.
//   - ReasoningEffort → thinkingConfig.thinkingLevel on the catalogued
//     models that take a level (geminiTakesThinkingLevel).
func (p *VertexAIProvider) chatGoogleNative(ctx context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	contents, err := buildGeminiContents(req.Messages)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: %w", err)
	}

	maxTokens := req.MaxTokens
	if maxTokens == 0 {
		maxTokens = 4096
	}

	body := geminiRequest{
		Contents: contents,
		GenerationConfig: geminiGenerationConfig{
			MaxOutputTokens: maxTokens,
		},
	}
	if req.SystemPrompt != "" {
		body.SystemInstruction = &geminiContent{Parts: []geminiPart{{Text: req.SystemPrompt}}}
	}
	if req.Temperature > 0 {
		temp := req.Temperature
		body.GenerationConfig.Temperature = &temp
	}
	if len(req.Tools) > 0 {
		body.Tools = []geminiTool{{FunctionDeclarations: buildGeminiFunctionDeclarations(req.Tools)}}
		body.ToolConfig = geminiToolChoice(req.ToolChoice)
	} else if rf := req.ResponseFormat; rf != nil && len(rf.Schema) > 0 {
		// The caller's tools win over a ResponseFormat (ChatRequest
		// contract), so a schema is only attached to a tool-free request.
		body.GenerationConfig.ResponseMimeType = "application/json"
		if rf.Prose {
			// Gemini enforces responseJsonSchema while decoding, and under it
			// Carbon flattened multi-line Markdown descriptions into one
			// paragraph. JSON mode with the schema as instructions keeps the
			// field rules and the formatting (gollm.ResponseFormat.Prose).
			hint, err := geminiSchemaInstruction(rf.Schema)
			if err != nil {
				return nil, fmt.Errorf("vertex-ai/google-native: %w", err)
			}
			if body.SystemInstruction == nil {
				body.SystemInstruction = &geminiContent{}
			}
			body.SystemInstruction.Parts = append(body.SystemInstruction.Parts, geminiPart{Text: hint})
		} else {
			body.GenerationConfig.ResponseJSONSchema = rf.Schema
		}
	}
	if level := geminiThinkingLevel(req.Model, req.ReasoningEffort); level != "" {
		body.GenerationConfig.ThinkingConfig = &geminiThinkingConfig{ThinkingLevel: level}
	}

	reqBody, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: failed to marshal request: %w", err)
	}

	// Vertex AI endpoint for Gemini
	// Global endpoint has no region prefix: https://aiplatform.googleapis.com/...
	// Regional endpoints use: https://{location}-aiplatform.googleapis.com/...
	var host string
	if p.location == "global" {
		host = "aiplatform.googleapis.com"
	} else {
		host = fmt.Sprintf("%s-aiplatform.googleapis.com", p.location)
	}
	// The streaming endpoint, read to the end: Gemini 4 Carbon stops a
	// non-streaming request at 32,768 output tokens, thinking included, which
	// a large analysis prompt spends on thinking alone; streamed, every
	// Gemini 4 model gets 65,536. The reply is the same response split into
	// chunks (geminiStreamResponse puts them back together).
	endpoint := fmt.Sprintf(
		"https://%s/v1/projects/%s/locations/%s/publishers/google/models/%s:streamGenerateContent?alt=sse",
		host, p.projectID, p.location, req.Model,
	)

	httpReq, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(reqBody))
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: failed to create request: %w", err)
	}

	token, err := p.auth.token(ctx)
	if err != nil {
		return nil, err
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)
	// Same quota-project rule as the other Vertex wires: a user-account ADC
	// token needs it, a service-account key must not send it.
	if p.useQuotaProjectHeader {
		httpReq.Header.Set("X-Goog-User-Project", p.projectID)
	}

	httpResp, err := p.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: request failed: %w", err)
	}
	defer httpResp.Body.Close()

	respBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: failed to read response: %w", err)
	}

	if httpResp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("vertex-ai/google-native: API error (status %d): %s", httpResp.StatusCode, string(respBody))
	}

	geminiResp, err := geminiStreamResponse(respBody)
	if err != nil {
		return nil, fmt.Errorf("vertex-ai/google-native: failed to parse response: %w", err)
	}
	return parseGeminiResponse(req, geminiResp)
}

// geminiStreamResponse reassembles a streamGenerateContent reply into one
// response. It takes the server-sent-events form (one `data: {…}` line per
// chunk, what alt=sse returns), a JSON array of chunks, or a single response
// object. Each chunk carries the next parts of the one candidate: text in
// pieces, a function call whole with its thought signature on the same part.
// The finish reason and the usage come with the last chunk; a later value
// always wins. A chunk carrying an error object fails the whole reply.
func geminiStreamResponse(body []byte) (*geminiResponse, error) {
	var chunks []json.RawMessage
	trimmed := bytes.TrimSpace(body)
	switch {
	case len(trimmed) == 0:
		return &geminiResponse{}, nil
	case trimmed[0] == '[':
		if err := json.Unmarshal(trimmed, &chunks); err != nil {
			return nil, err
		}
	case trimmed[0] == '{':
		chunks = []json.RawMessage{trimmed}
	default:
		for _, line := range bytes.Split(trimmed, []byte("\n")) {
			line = bytes.TrimSpace(line)
			if !bytes.HasPrefix(line, []byte("data:")) {
				continue
			}
			data := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
			if len(data) == 0 || string(data) == "[DONE]" {
				continue
			}
			chunks = append(chunks, json.RawMessage(data))
		}
	}

	out := &geminiResponse{}
	for _, raw := range chunks {
		var chunk struct {
			geminiResponse
			Error *struct {
				Code    int    `json:"code"`
				Status  string `json:"status"`
				Message string `json:"message"`
			} `json:"error,omitempty"`
		}
		if err := json.Unmarshal(raw, &chunk); err != nil {
			return nil, err
		}
		if chunk.Error != nil {
			return nil, fmt.Errorf("stream error (%d %s): %s", chunk.Error.Code, chunk.Error.Status, chunk.Error.Message)
		}
		if chunk.PromptFeedback != nil && chunk.PromptFeedback.BlockReason != "" {
			out.PromptFeedback = chunk.PromptFeedback
		}
		if len(chunk.Candidates) > 0 {
			c := chunk.Candidates[0]
			if len(out.Candidates) == 0 {
				out.Candidates = []geminiCandidate{{}}
			}
			acc := &out.Candidates[0]
			acc.Content.Parts = append(acc.Content.Parts, c.Content.Parts...)
			if c.Content.Role != "" {
				acc.Content.Role = c.Content.Role
			}
			if c.FinishReason != "" {
				acc.FinishReason = c.FinishReason
			}
		}
		if chunk.UsageMetadata != (geminiUsage{}) {
			out.UsageMetadata = chunk.UsageMetadata
		}
	}
	return out, nil
}

// parseGeminiResponse turns a generateContent reply into the neutral
// response: the answer text (thought summaries left out), the function
// calls with their signatures, a lower-case stop reason ("tool_use" when the
// model called a tool, as on the other wires) and the usage, with thinking
// counted as output because it is billed as output.
func parseGeminiResponse(req gollm.ChatRequest, r *geminiResponse) (*gollm.ChatResponse, error) {
	u := r.UsageMetadata
	usage := gollm.Usage{
		InputTokens:     u.PromptTokenCount + u.ToolUsePromptTokenCount,
		OutputTokens:    u.CandidatesTokenCount + u.ThoughtsTokenCount,
		CacheReadTokens: u.CachedContentTokenCount,
		ReasoningTokens: u.ThoughtsTokenCount,
	}
	// The requested ID, not modelVersion: pricing and usage are looked up
	// by the ID the catalog knows.
	model := req.Model

	if len(r.Candidates) == 0 {
		// A prompt blocked outright comes back with no candidate and a
		// block reason; the same prompt is blocked again on a retry.
		if r.PromptFeedback != nil && r.PromptFeedback.BlockReason != "" {
			return nil, fmt.Errorf("vertex-ai/google-native: prompt blocked (%s): %w",
				r.PromptFeedback.BlockReason, gollm.RefusalError(gollm.StopReasonRefusal, req.Model, usage))
		}
		return &gollm.ChatResponse{Model: model, Usage: usage}, nil
	}

	cand := r.Candidates[0]
	if geminiRefusalReasons[cand.FinishReason] {
		return nil, fmt.Errorf("vertex-ai/google-native: response blocked (%s): %w",
			cand.FinishReason, gollm.RefusalError(gollm.StopReasonRefusal, req.Model, usage))
	}

	var text strings.Builder
	var calls []gollm.ToolCall
	callPrefix := ""
	for _, part := range cand.Content.Parts {
		switch {
		case part.FunctionCall != nil:
			id := part.FunctionCall.ID
			if id == "" {
				// The v1 API does not number calls. The neutral contract
				// needs an ID to pair a result with its call, so one is
				// minted here; it never goes back on the wire (see
				// geminiCallID).
				if callPrefix == "" {
					callPrefix = newSyntheticCallPrefix()
				}
				id = fmt.Sprintf("%s%d", callPrefix, len(calls))
			}
			// Number-preserving, as on the other wires; a malformed args
			// object still yields the call with a nil input.
			input, _ := gollm.DecodeToolInput(part.FunctionCall.Args)
			calls = append(calls, gollm.ToolCall{
				ID:        id,
				Name:      part.FunctionCall.Name,
				Input:     input,
				Signature: part.ThoughtSignature,
			})
		case part.Thought:
			// A thought summary (only sent when includeThoughts is set) is
			// not part of the answer.
		default:
			text.WriteString(part.Text)
		}
	}

	stop := strings.ToLower(cand.FinishReason)
	if len(calls) > 0 {
		stop = "tool_use"
	}
	return &gollm.ChatResponse{
		Content:    text.String(),
		Model:      model,
		StopReason: stop,
		Usage:      usage,
		ToolCalls:  calls,
	}, nil
}

// geminiRefusalReasons are the finish reasons that mean the response was
// withheld by a content filter. Like an Anthropic refusal, re-sending the
// same conversation is withheld again, so they surface as ErrModelRefused
// rather than as an empty answer a caller would retry.
var geminiRefusalReasons = map[string]bool{
	"SAFETY":             true,
	"PROHIBITED_CONTENT": true,
	"BLOCKLIST":          true,
	"SPII":               true,
}

// syntheticCallPrefix marks a call ID minted by parseGeminiResponse.
const syntheticCallPrefix = "vertex-call-"

// newSyntheticCallPrefix returns a prefix unique to one response, so call
// IDs from different rounds of a tool loop never collide in the history.
func newSyntheticCallPrefix() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		return syntheticCallPrefix
	}
	return syntheticCallPrefix + hex.EncodeToString(b[:]) + "-"
}

// geminiCallID is the ID to send back for a call: the model's own when it
// gave one, none for an ID minted here (the v1 API pairs calls and responses
// by name and order and rejects an id it did not issue).
func geminiCallID(id string) string {
	if strings.HasPrefix(id, syntheticCallPrefix) {
		return ""
	}
	return id
}

// buildGeminiContents translates the neutral history into Gemini contents.
// Calls and results are paired by ToolResult.CallID, so a result's function
// name comes from the call it answers.
func buildGeminiContents(msgs []gollm.Message) ([]geminiContent, error) {
	contents := make([]geminiContent, 0, len(msgs))
	// The calls of the latest assistant turn, by ID, in their order.
	var lastCalls []gollm.ToolCall
	for _, msg := range msgs {
		switch {
		case len(msg.ToolResults) > 0:
			if msg.Role != "user" {
				return nil, fmt.Errorf("tool_results may only accompany role=user, got %q", msg.Role)
			}
			parts, err := functionResponseParts(msg.ToolResults, lastCalls)
			if err != nil {
				return nil, err
			}
			if msg.Content != "" {
				parts = append(parts, geminiPart{Text: msg.Content})
			}
			contents = append(contents, geminiContent{Role: "user", Parts: parts})
		case len(msg.ToolCalls) > 0:
			if msg.Role != "assistant" {
				return nil, fmt.Errorf("tool_calls may only accompany role=assistant, got %q", msg.Role)
			}
			parts := make([]geminiPart, 0, len(msg.ToolCalls)+1)
			if msg.Content != "" {
				parts = append(parts, geminiPart{Text: msg.Content})
			}
			for _, call := range msg.ToolCalls {
				args := call.Input
				if args == nil {
					args = map[string]interface{}{}
				}
				parts = append(parts, geminiPart{
					FunctionCall:     &geminiFunctionCall{ID: geminiCallID(call.ID), Name: call.Name, Args: args},
					ThoughtSignature: call.Signature,
				})
			}
			lastCalls = msg.ToolCalls
			contents = append(contents, geminiContent{Role: "model", Parts: parts})
		default:
			if msg.Content == "" {
				// Gemini rejects a part with no data; an empty turn carries
				// nothing for the model anyway.
				continue
			}
			role := msg.Role
			if role == "assistant" {
				role = "model" // Gemini uses "model" instead of "assistant"
			}
			contents = append(contents, geminiContent{Role: role, Parts: []geminiPart{{Text: msg.Content}}})
		}
	}
	return contents, nil
}

// functionResponseParts builds one functionResponse part per result, in
// the order of the calls they answer: Gemini pairs v1 responses with calls
// by name and position, and rejects parallel results that are interleaved
// or out of order. A result whose call is not in the preceding turn (a
// caller-side synthetic error for a dropped call) has no function to answer
// and goes in as text instead, which Gemini accepts.
func functionResponseParts(results []gollm.ToolResult, calls []gollm.ToolCall) ([]geminiPart, error) {
	byID := make(map[string]gollm.ToolResult, len(results))
	for _, r := range results {
		byID[r.CallID] = r
	}
	parts := make([]geminiPart, 0, len(results))
	used := make(map[string]bool, len(results))
	images := 0
	for _, call := range calls {
		r, ok := byID[call.ID]
		if !ok {
			continue
		}
		used[call.ID] = true
		fr := &geminiFunctionResponse{ID: geminiCallID(call.ID), Name: call.Name}
		key := "output"
		if r.IsError {
			key = "error"
		}
		fr.Response = map[string]interface{}{key: r.Content}
		if len(r.Images) > 0 {
			refs := make([]interface{}, 0, len(r.Images))
			for _, img := range r.Images {
				images++
				name := fmt.Sprintf("image-%d", images)
				fr.Parts = append(fr.Parts, geminiFunctionResponsePart{InlineData: &geminiBlob{
					MimeType:    img.MediaType,
					Data:        base64.StdEncoding.EncodeToString(img.Data),
					DisplayName: name,
				}})
				refs = append(refs, map[string]interface{}{"$ref": name})
			}
			fr.Response["images"] = refs
		}
		parts = append(parts, geminiPart{FunctionResponse: fr})
	}
	for _, r := range results {
		if used[r.CallID] {
			continue
		}
		if len(r.Images) > 0 {
			return nil, fmt.Errorf("tool result %q answers no call in the preceding turn and carries images", r.CallID)
		}
		label := "Tool result"
		if r.IsError {
			label = "Tool error"
		}
		parts = append(parts, geminiPart{Text: fmt.Sprintf("%s (%s): %s", label, r.CallID, r.Content)})
	}
	return parts, nil
}

// buildGeminiFunctionDeclarations sends each tool's JSON Schema as
// parametersJsonSchema, which takes JSON Schema as written (the older
// `parameters` field takes an OpenAPI subset the agent's schemas are not
// written in).
func buildGeminiFunctionDeclarations(tools []gollm.ToolDefinition) []geminiFunctionDeclaration {
	out := make([]geminiFunctionDeclaration, len(tools))
	for i, t := range tools {
		out[i] = geminiFunctionDeclaration{Name: t.Name, Description: t.Description}
		if len(t.InputSchema) > 0 {
			out[i].ParametersJSONSchema = t.InputSchema
		}
	}
	return out
}

// geminiToolChoice maps the neutral ToolChoice to functionCallingConfig.
// "" and "auto" leave the API default (AUTO).
func geminiToolChoice(choice string) *geminiToolConfig {
	switch choice {
	case "", "auto":
		return nil
	case "any", "required":
		return &geminiToolConfig{FunctionCallingConfig: geminiFunctionCallingConfig{Mode: "ANY"}}
	case "none":
		return &geminiToolConfig{FunctionCallingConfig: geminiFunctionCallingConfig{Mode: "NONE"}}
	default:
		return &geminiToolConfig{FunctionCallingConfig: geminiFunctionCallingConfig{
			Mode: "ANY", AllowedFunctionNames: []string{choice},
		}}
	}
}

// geminiSchemaInstruction renders a Prose format's schema as a system
// instruction part: the field descriptions carry rules the model must still
// see when the schema is not enforced.
func geminiSchemaInstruction(schema map[string]interface{}) (string, error) {
	b, err := json.Marshal(schema)
	if err != nil {
		return "", fmt.Errorf("failed to marshal response schema: %w", err)
	}
	return "Respond with one JSON object that conforms to this JSON Schema. Its field descriptions are part of your instructions.\n" + string(b), nil
}

// geminiThinkingLevel is the thinkingConfig.thinkingLevel to send, or "" to
// leave the model at its own default.
//
// A request that expresses no preference sends nothing, unless the operator
// set LLM_REASONING_EFFORT: the models' own defaults are sound (Carbon
// MEDIUM, Neon and Hydrogen HIGH), and forcing HIGH on Carbon is not — on a
// large analysis prompt it thought for 63,000 tokens and ran out of its
// 65,536-token output before answering. "on" takes the deployment effort, a
// named level is sent as is, and "off" is the lowest level, because thinking
// cannot be switched off on these models.
func geminiThinkingLevel(model, effort string) string {
	if !geminiTakesThinkingLevel(model) {
		return ""
	}
	if strings.TrimSpace(effort) == gollm.ReasoningEffortDefault && strings.TrimSpace(os.Getenv(gollm.ReasoningEffortEnvVar)) == "" {
		return ""
	}
	return strings.ToUpper(gollm.ResolveReasoningEffort(effort))
}

// geminiTakesThinkingLevel reports whether the request should carry
// thinkingConfig.thinkingLevel: a catalogued Gemini row flagged Reasoning.
// Those are the Gemini 3 and later rows, whose thinking is set by level and
// cannot be switched off (LOW is the floor, which is what ReasoningEffortOff
// resolves to). Gemini 2.5 rows are not flagged: they take a token budget
// instead and reject a level, so they keep the model default. An
// uncatalogued model gets nothing, as everywhere else.
func geminiTakesThinkingLevel(model string) bool {
	meta, ok := gollm.GetProviderMeta(providerName)
	if !ok {
		return false
	}
	e, ok := meta.FindModel(model)
	return ok && e.Wire == gollm.WireGoogleNative && e.Reasoning
}

// Gemini API types (Vertex AI v1 generateContent).

type geminiRequest struct {
	Contents          []geminiContent        `json:"contents"`
	SystemInstruction *geminiContent         `json:"systemInstruction,omitempty"`
	Tools             []geminiTool           `json:"tools,omitempty"`
	ToolConfig        *geminiToolConfig      `json:"toolConfig,omitempty"`
	GenerationConfig  geminiGenerationConfig `json:"generationConfig"`
}

type geminiContent struct {
	Role  string       `json:"role,omitempty"`
	Parts []geminiPart `json:"parts"`
}

type geminiPart struct {
	Text             string                  `json:"text,omitempty"`
	FunctionCall     *geminiFunctionCall     `json:"functionCall,omitempty"`
	FunctionResponse *geminiFunctionResponse `json:"functionResponse,omitempty"`
	ThoughtSignature string                  `json:"thoughtSignature,omitempty"`
}

type geminiFunctionCall struct {
	ID   string                 `json:"id,omitempty"`
	Name string                 `json:"name"`
	Args map[string]interface{} `json:"args"`
}

type geminiFunctionResponse struct {
	ID       string                       `json:"id,omitempty"`
	Name     string                       `json:"name"`
	Response map[string]interface{}       `json:"response"`
	Parts    []geminiFunctionResponsePart `json:"parts,omitempty"`
}

type geminiFunctionResponsePart struct {
	InlineData *geminiBlob `json:"inlineData,omitempty"`
}

type geminiBlob struct {
	MimeType    string `json:"mimeType"`
	Data        string `json:"data"`
	DisplayName string `json:"displayName,omitempty"`
}

type geminiTool struct {
	FunctionDeclarations []geminiFunctionDeclaration `json:"functionDeclarations"`
}

type geminiFunctionDeclaration struct {
	Name                 string                 `json:"name"`
	Description          string                 `json:"description,omitempty"`
	ParametersJSONSchema map[string]interface{} `json:"parametersJsonSchema,omitempty"`
}

type geminiToolConfig struct {
	FunctionCallingConfig geminiFunctionCallingConfig `json:"functionCallingConfig"`
}

type geminiFunctionCallingConfig struct {
	Mode                 string   `json:"mode"`
	AllowedFunctionNames []string `json:"allowedFunctionNames,omitempty"`
}

type geminiGenerationConfig struct {
	MaxOutputTokens    int                    `json:"maxOutputTokens"`
	Temperature        *float64               `json:"temperature,omitempty"`
	ResponseMimeType   string                 `json:"responseMimeType,omitempty"`
	ResponseJSONSchema map[string]interface{} `json:"responseJsonSchema,omitempty"`
	ThinkingConfig     *geminiThinkingConfig  `json:"thinkingConfig,omitempty"`
}

type geminiThinkingConfig struct {
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
}

type geminiResponse struct {
	Candidates     []geminiCandidate     `json:"candidates"`
	PromptFeedback *geminiPromptFeedback `json:"promptFeedback,omitempty"`
	UsageMetadata  geminiUsage           `json:"usageMetadata"`
}

type geminiCandidate struct {
	Content      geminiResponseContent `json:"content"`
	FinishReason string                `json:"finishReason"`
}

type geminiResponseContent struct {
	Role  string               `json:"role,omitempty"`
	Parts []geminiResponsePart `json:"parts"`
}

type geminiResponsePart struct {
	Text             string                      `json:"text,omitempty"`
	Thought          bool                        `json:"thought,omitempty"`
	ThoughtSignature string                      `json:"thoughtSignature,omitempty"`
	FunctionCall     *geminiResponseFunctionCall `json:"functionCall,omitempty"`
}

type geminiResponseFunctionCall struct {
	ID   string          `json:"id,omitempty"`
	Name string          `json:"name"`
	Args json.RawMessage `json:"args,omitempty"`
}

type geminiPromptFeedback struct {
	BlockReason string `json:"blockReason,omitempty"`
}

type geminiUsage struct {
	PromptTokenCount        int `json:"promptTokenCount"`
	CandidatesTokenCount    int `json:"candidatesTokenCount"`
	ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
	CachedContentTokenCount int `json:"cachedContentTokenCount"`
	ToolUsePromptTokenCount int `json:"toolUsePromptTokenCount"`
	TotalTokenCount         int `json:"totalTokenCount"`
}
