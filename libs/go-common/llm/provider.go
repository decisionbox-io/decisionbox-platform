package llm

import (
	"context"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Provider abstracts LLM chat operations.
// Implement this interface to add support for a new LLM provider
// (e.g., OpenAI, Gemini, Mistral, local models via Ollama).
//
// Selection via LLM_PROVIDER env var (e.g., "claude", "openai").
type Provider interface {
	// Chat sends a conversation to the LLM and returns a response.
	Chat(ctx context.Context, req ChatRequest) (*ChatResponse, error)

	// Validate checks that the provider credentials and configuration are valid.
	// Implementations should use lightweight API calls (e.g., list models)
	// that verify access without consuming tokens.
	Validate(ctx context.Context) error
}

// ChatRequest defines the input for an LLM chat call.
type ChatRequest struct {
	Model        string    // Model ID (e.g., "claude-sonnet-4-20250514", "gpt-4o")
	SystemPrompt string    // System-level instruction (separate from messages for Claude/OpenAI)
	Messages     []Message // Conversation messages
	MaxTokens    int       // Maximum tokens in response
	Temperature  float64   // 0.0 = deterministic, 1.0 = creative

	// Tools is the optional list of tools the model may call. Providers
	// whose ProviderMeta.SupportsTools is false must return an error when
	// len(Tools) > 0 rather than silently ignoring — callers need to know
	// a capability they relied on isn't available.
	//
	// Wired through Claude (anthropic tool_use blocks), OpenAI / OpenAI-
	// compat (function-calling JSON), and Bedrock (Converse toolConfig).
	// Other providers (Ollama, vertex-ai text models, azure-foundry) reject
	// tools-present requests.
	Tools []ToolDefinition

	// ToolChoice, when non-empty, forces the model's tool-use decision.
	// "auto" (default): model decides.
	// "any" / "required": model must call a tool.
	// "none": model must not call a tool (plain text response).
	// A specific tool name: the model must call that tool.
	ToolChoice string

	// ReasoningEffort controls hidden chain-of-thought on models that
	// support it (Ollama gemma4 / qwen3 / deepseek-r1, OpenAI o-series,
	// Anthropic extended thinking, …). Empty string means "use the
	// model's default", which today is reasoning ON for capable models.
	// Providers ignore the field for non-reasoning models.
	//
	// Documented values live as ReasoningEffort* constants below.
	// Unknown values degrade silently to ReasoningEffortDefault so a
	// provider rollout never errors on a value an older caller can't
	// know to omit.
	ReasoningEffort string

	// ResponseFormat, when non-nil, asks the provider to constrain the
	// model's output to the given JSON Schema using its native
	// structured-output mode: OpenAI-compatible `response_format` with a
	// json_schema, Ollama's `format` field (a llama.cpp grammar), or —
	// for the Anthropic wire, which has no response_format — a single
	// forced tool whose input schema is the requested schema, with the
	// tool result normalised back into ChatResponse.Content so callers
	// parse output uniformly regardless of provider.
	//
	// Unlike Tools (which errors when unsupported, so a caller learns a
	// relied-upon capability is missing), ResponseFormat is advisory: a
	// provider whose ProviderMeta.SupportsStructuredOutput is false
	// ignores it. Callers should gate on that flag and fall back to
	// tolerant parsing when it is not set.
	//
	// ResponseFormat is orthogonal to Tools. A provider that satisfies
	// ResponseFormat by forcing an internal tool must do so ONLY when the
	// caller supplied no Tools of its own (len(Tools) == 0); when both are
	// set the caller's Tools win and ResponseFormat is ignored, so an
	// existing tool-using flow can never be disturbed by this field.
	ResponseFormat *ResponseFormat

	// DisableParallelToolUse asks providers whose tool calling is parallel
	// by default (Anthropic) to emit AT MOST ONE tool call. It is set
	// automatically when a ResponseFormat is satisfied by a forced
	// synthetic tool (see ApplyResponseFormatAsTool), so the structured
	// answer comes back as exactly one object rather than several partial
	// tool calls. Providers without a parallel-tool-use control ignore it.
	DisableParallelToolUse bool
}

// ResponseFormat constrains a chat response to a JSON Schema. Providers
// translate it to their native structured-output control; see the
// ChatRequest.ResponseFormat doc for the per-wire mapping.
type ResponseFormat struct {
	// Name is a short identifier for the schema (e.g. "domain_pack").
	// Required by the OpenAI json_schema wire and used as the forced
	// tool name on the Anthropic wire; ignored by Ollama.
	Name string

	// Schema is the JSON Schema (draft 2020-12) object the output must
	// conform to. Open-ended objects (`additionalProperties` with a value
	// schema and dynamic keys) are honoured by the Ollama grammar and the
	// Anthropic tool input_schema; the OpenAI wire therefore uses
	// non-strict json_schema so such shapes remain expressible.
	Schema map[string]interface{}

	// Strict requests strict adherence where the provider supports it.
	// Left false by callers whose schema uses open-ended maps, because
	// OpenAI strict mode forbids them (it requires additionalProperties
	// false and every key required). Providers that cannot honour strict
	// simply treat it as best-effort.
	Strict bool

	// Prose marks a format whose string fields carry long, multi-line
	// Markdown (discovery insight and recommendation descriptions). A
	// provider whose schema mode is enforced decoding sends JSON mode with
	// the schema as instructions instead: under Gemini's enforced
	// responseJsonSchema, Gemini 4 Carbon wrote those descriptions as one
	// paragraph with no line breaks, while JSON mode with the same schema
	// in the system instruction kept the headings, lists and tables the
	// prompt asks for. Providers without enforced decoding ignore it.
	Prose bool
}

// ReasoningEffort* are the documented values for
// ChatRequest.ReasoningEffort. Providers map them to their native
// reasoning controls; see each provider's Chat() for the mapping.
const (
	// ReasoningEffortDefault leaves reasoning at the model's default.
	// Capable Ollama models reason; non-reasoning models ignore it.
	ReasoningEffortDefault = ""
	// ReasoningEffortOff explicitly disables reasoning / hidden thinking.
	ReasoningEffortOff = "off"
	// ReasoningEffortOn enables reasoning at the provider's default
	// effort level. Useful when the caller wants reasoning regardless
	// of what the model defaults to.
	ReasoningEffortOn = "on"
	// ReasoningEffortLow / Medium / High are provider-specific effort
	// hints. Ollama forwards them as ThinkValue string literals;
	// OpenAI o-series maps to reasoning.effort; others fall back to On.
	ReasoningEffortLow    = "low"
	ReasoningEffortMedium = "medium"
	ReasoningEffortHigh   = "high"
)

// Message represents a single message in a conversation.
//
// For multi-turn tool-using conversations:
//   - An assistant message that invoked tools has Role="assistant",
//     Content carrying any narrator text, and ToolCalls populated with
//     the tool_use blocks the model emitted. This is necessary so the
//     provider can replay the prior turn back to the server — Anthropic
//     and OpenAI both correlate tool_result to tool_use by ID and reject
//     the next turn if the preceding assistant message lacks them.
//   - The following user message carries ToolResults (one per prior
//     tool_use). Content may be empty.
type Message struct {
	Role    string // "user" or "assistant"
	Content string

	// ToolCalls carries the tool invocations an assistant message
	// previously produced. Only meaningful on Role="assistant".
	// Populate by copying ChatResponse.ToolCalls from the prior turn
	// into the next request's message history.
	ToolCalls []ToolCall

	// ToolResults attaches tool-call outputs from the previous assistant
	// turn. Only meaningful on Role="user". Providers that don't support
	// tools must treat a user message with ToolResults set the same as
	// an error — the caller has mis-wired.
	ToolResults []ToolResult
}

// ChatResponse holds the LLM response.
type ChatResponse struct {
	Content    string // Text content of the response
	Model      string // Model that generated the response
	StopReason string // Why generation stopped ("end_turn", "max_tokens", "tool_use")
	Usage      Usage

	// ToolCalls is populated when StopReason is "tool_use" (or the
	// provider-specific equivalent). Callers should execute each tool
	// and feed the outputs back via Message.ToolResults on the next turn.
	ToolCalls []ToolCall

	// Reasoning carries the model's hidden chain-of-thought when the
	// provider exposes it as a separate channel from Content (Ollama
	// gemma4 / deepseek-r1 / etc.). Empty for providers that either
	// don't have a reasoning channel or fold it into Content. Callers
	// must not treat Reasoning as a fallback for Content — an empty
	// Content with non-empty Reasoning still means the model produced
	// no answer.
	Reasoning string
}

// ToolDefinition describes a tool the model may call. Keep it wire-
// neutral: providers translate this into Anthropic tool_use blocks,
// OpenAI function-calling JSON, or Bedrock Converse toolSpec as needed.
type ToolDefinition struct {
	Name        string
	Description string
	// InputSchema is a JSON Schema object describing the tool's input.
	// The agent owns its shape; providers just pass it through. Keep it
	// small — every token counts against the prompt budget.
	InputSchema map[string]interface{}
}

// ToolCall is one tool invocation the model requested. The caller must
// reply with a ToolResult bearing the same ID on the next turn so the
// provider can correlate.
type ToolCall struct {
	ID    string
	Name  string
	Input map[string]interface{}

	// Signature is an opaque token some providers attach to a call and
	// require back, unchanged, when the call is replayed in the next
	// request's history: Gemini 3 and later reject a turn whose function
	// call lost its thought signature. Callers never read it; copying
	// ChatResponse.ToolCalls into Message.ToolCalls verbatim (which every
	// tool loop already does) is all it takes. Empty on providers that
	// have no such token.
	Signature string
}

// ToolResult carries the output of executing a tool. Content is a plain
// string — JSON-encoded blobs are fine; the provider wraps it for the
// specific API's expectations.
type ToolResult struct {
	CallID  string
	Content string
	IsError bool

	// Images are pictures the tool hands the model along with Content: a
	// page it rendered, a picture a user attached. Set them only when
	// SupportsImages reports true for the request's provider and model; a
	// provider that cannot carry them returns an error rather than drop
	// them, because a model told "here is the page" and shown nothing
	// answers from nothing.
	Images []Image
}

// Image is one picture sent to the model. MediaType is one of
// ImageMediaTypes; Data is the encoded file (not base64).
type Image struct {
	MediaType string
	Data      []byte
}

// ImageMediaTypes are the picture formats every image-capable wire takes.
var ImageMediaTypes = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/gif":  true,
	"image/webp": true,
}

// Usage tracks token consumption.
//
// InputTokens is always the TOTAL prompt size, including any part served
// from or written to a provider-side prompt cache, so context-window and
// budget arithmetic never depends on whether caching was used. The cache
// and reasoning fields break that total down for cost accounting; they are
// zero when the provider does not report them.
type Usage struct {
	InputTokens  int
	OutputTokens int

	// CacheReadTokens is the part of InputTokens read from the prompt
	// cache (billed at the provider's discounted cache-read rate).
	CacheReadTokens int
	// CacheWriteTokens is the part of InputTokens written to the prompt
	// cache on this call (Anthropic bills it at a premium over base input).
	CacheWriteTokens int
	// ReasoningTokens is the part of OutputTokens spent on hidden
	// reasoning, when the provider reports it separately.
	ReasoningTokens int
}

// StopReasonRefusal is the stop reason Anthropic models return when a
// safety classifier declines the request. The reply carries no usable
// content, and re-sending the same conversation is refused again.
const StopReasonRefusal = "refusal"

// ErrModelRefused is returned by a provider's Chat when the model declined
// the request (StopReasonRefusal). Re-sending the same conversation is
// refused again, so callers must not retry it as-is.
var ErrModelRefused = sentinelError("llm: the model refused the request")

// ErrToolsNotSupported is returned by Provider.Chat when ChatRequest.Tools
// is non-empty on a provider whose ProviderMeta.SupportsTools is false.
// Sentinel so callers can errors.Is against it cleanly.
var ErrToolsNotSupported = sentinelError("tools not supported by this provider")

// sentinelError is a tiny string-backed error used for package-level
// sentinels without adding an "errors" package import here.
type sentinelError string

func (e sentinelError) Error() string { return string(e) }

// ModelLister is an optional capability interface: providers that can list
// the models available under the caller's credentials implement it.
// Providers without an upstream list endpoint (e.g. Ollama's /api/tags
// is implemented; a custom self-hosted OpenAI-compat gateway might not
// be) should either not implement this interface or return an empty
// slice with a nil error.
//
// ListModels is read-only. Implementations must not consume tokens; they
// should use the provider's list endpoint (GET /v1/models,
// ListFoundationModels, etc.). A failure here must never block project
// creation — the handler returns the catalog as a fallback.
type ModelLister interface {
	ListModels(ctx context.Context) ([]RemoteModel, error)
}

// echoedValueChars matches a credential's own characters. Wide because
// a bearer token may be standard base64 ("+", "/", "=" padding) as well
// as base64url or a dotted JWT.
const echoedValueChars = `[A-Za-z0-9_\-\.\+/=~]+`

// secretEchoPattern masks a credential an upstream echoed back as a
// header line. Some gateways put the request headers in a 4xx body,
// which would otherwise reach the dashboard.
var secretEchoPattern = regexp.MustCompile(`(?i)(sk-` + echoedValueChars +
	`|Bearer\s+` + echoedValueChars +
	`|x-api-key[:=]\s*` + echoedValueChars +
	`|api-key[:=]\s*` + echoedValueChars + `)`)

// jsonStringAtom is one JSON string with its escapes. The closing quote
// is optional because a clipped body arrives without it, and a value cut
// mid-token must still match rather than travel on as a partial key.
const jsonStringAtom = `"[^"\\]*(?:\\.[^"\\]*)*"?`

// quotedSecretEchoPattern masks the same headers when the upstream
// renders them as JSON, which secretEchoPattern cannot reach: it needs
// the name followed directly by ":" or "=", and JSON puts a quote
// between them. The whole value goes, at any arity — an http.Header is
// a map[string][]string, and which of its values is live is not
// something a sanitizer can know — but the header's NAME is kept, since
// knowing which credential to rotate is the actionable half.
//
// Matched as JSON strings rather than up to the next delimiter, because
// a delimiter can appear inside one. Still best-effort: a credential
// nested deeper, or in a format other than JSON, needs its own pattern.
// What closes the class is a provider not quoting a raw upstream body
// into an error at all (#665).
var quotedSecretEchoPattern = regexp.MustCompile(
	`(?i)("(?:authorization|(?:x-)?api[-_]?key|access[-_]?token)"\s*:\s*)` +
		`(?:\[\s*(?:` + jsonStringAtom + `\s*,?\s*)*\]?|` + jsonStringAtom + `)`)

// SanitizeErrorBody masks anything that looks like a credential in an
// upstream error body, trims it and cuts it to maxLen bytes, so the
// snippet is safe to show. For the provider ListModels and Chat paths
// that quote a raw response body for debuggability.
//
// A positive maxLen also bounds the WORK: the input is cut first, since
// several of those paths read their body with an unbounded io.ReadAll
// and scanning megabytes to show 300 bytes is pointless. Nothing
// escapes the mask that way — content past the cut cannot reach the
// output either, and a credential straddling it keeps the marker that
// makes it recognisable. Masking can lengthen a string, so the cut runs
// again after it.
func SanitizeErrorBody(body []byte, maxLen int) string {
	if maxLen > 0 && len(body) > maxLen {
		body = body[:runeBoundaryBefore(string(body), maxLen)]
	}
	s := strings.TrimSpace(string(body))
	s = quotedSecretEchoPattern.ReplaceAllString(s, "${1}\"[REDACTED]\"")
	s = secretEchoPattern.ReplaceAllString(s, "[REDACTED]")
	if maxLen > 0 && len(s) > maxLen {
		s = s[:runeBoundaryBefore(s, maxLen)] + "..."
	}
	return s
}

// runeBoundaryBefore returns the largest index at or below n that
// starts a rune, so a cut never halves a multi-byte character. These
// snippets travel into JSON error responses and logs, where a broken
// character shows up as a replacement glyph in a message someone is
// trying to read an upstream's complaint out of.
func runeBoundaryBefore(s string, n int) int {
	if n >= len(s) {
		return len(s)
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return n
}

// RemoteModel is one row returned by an upstream list endpoint.
// DisplayName is optional — not every upstream exposes one, so the
// dashboard falls back to the ID when rendering.
type RemoteModel struct {
	ID          string
	DisplayName string
	// Lifecycle is a free-form status string from the upstream. Known
	// values include "ACTIVE", "LEGACY", "INTERNAL_TESTING". Empty when
	// the upstream does not expose lifecycle. The dashboard can use this
	// to hide deprecated models.
	Lifecycle string

	// MaxInputTokens / MaxOutputTokens are the model's context window and
	// output cap when the upstream list endpoint reports them (LiteLLM
	// /v1/models + /model/info, Ollama /api/show, vLLM max_model_len). Zero
	// means "not reported" — the dashboard falls back to the catalog value and
	// the runtime budgeter falls through its resolution chain. When non-zero
	// the dashboard prefills the operator's context-window / output-cap fields.
	MaxInputTokens  int
	MaxOutputTokens int

	// Reasoning reports that the upstream considers this model a reasoning
	// model. False means "not reported or not reasoning" — the two are
	// indistinguishable on this wire, so callers OR it with what they already
	// know rather than treating it as authoritative.
	Reasoning bool

	// ImageInput reports that the upstream says this model can be shown
	// images. Like Reasoning, false means "not reported or not supported",
	// so callers OR it with what the catalog already knows.
	ImageInput bool
}

// ModelCapabilities is what a provider can self-report about a model from its
// upstream metadata endpoint. A zero field means "unknown" — callers fall
// through their resolution chain rather than trusting a zero.
type ModelCapabilities struct {
	// MaxInputTokens is the model's context window (input side) in tokens.
	MaxInputTokens int
	// MaxOutputTokens is the model's max generation cap in tokens.
	MaxOutputTokens int
	// Reasoning reports that the upstream considers this model a reasoning
	// model.
	//
	// It exists because the catalog is keyed on (provider, model) and a
	// managed gateway deliberately hides the backend model behind an opaque
	// alias: every catalog-keyed reasoning decision therefore takes its
	// not-a-reasoning-model branch for a model that very much is one, which
	// is how a thinking model ended up budgeted as though it never thinks.
	Reasoning bool

	// ImageInput reports that the upstream says the model can be shown
	// images. Same reason as Reasoning: behind a managed gateway's alias the
	// catalog cannot tell, and Ask would tell a model that sees images that
	// it cannot.
	ImageInput bool
}

// ModelInfoResolver is an optional capability interface: providers that expose
// a per-model metadata endpoint (LiteLLM /model/info, Ollama /api/show)
// implement it so callers can auto-detect an uncatalogued model's real window
// without the operator typing it. Read-only, must not consume tokens.
//
// Return (zero, nil) when the upstream does not expose the numbers (callers
// fall through their resolution chain), and a non-nil error only on a genuine
// call failure (callers treat that as "unknown" too and never fail the run on
// it).
type ModelInfoResolver interface {
	ResolveModelInfo(ctx context.Context, model string) (ModelCapabilities, error)
}
