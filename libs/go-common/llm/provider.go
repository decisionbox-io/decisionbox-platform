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

// echoedValueChars is the character class an echoed credential is
// matched with. Wide on purpose: a bearer token may be standard
// base64, which carries "+", "/" and "=" padding, as well as the
// base64url and dotted JWT forms. A class that stopped at
// [A-Za-z0-9_-.] left `Bearer +Abc123/def==` untouched — the leading
// "+" alone was enough to end the match.
const echoedValueChars = `[A-Za-z0-9_\-\.\+/=~]+`

// secretEchoPattern strips strings that look like API keys echoed back
// from an upstream's error response. Some gateways include the request
// headers in 4xx bodies; without this, a 401 "live_error" could leak
// the caller's bearer token into the dashboard.
var secretEchoPattern = regexp.MustCompile(`(?i)(sk-` + echoedValueChars +
	`|Bearer\s+` + echoedValueChars +
	`|x-api-key[:=]\s*` + echoedValueChars +
	`|api-key[:=]\s*` + echoedValueChars + `)`)

// quotedSecretEchoPattern catches the same echoed headers when the
// upstream renders them as JSON rather than as a header line —
// `{"headers":{"api-key":"…"}}`. secretEchoPattern cannot: it requires
// the name to be followed directly by ":" or "=", and in JSON the quote
// comes between them. The gap mattered for a key with no recognisable
// prefix: an Azure OpenAI key is 32 hex characters, so neither the
// "sk-" nor the "Bearer" branch reaches it, and a gateway echoing the
// request as JSON surfaced it intact.
//
// The name is kept and only the value replaced, so the snippet still
// says which header was echoed — which is the actionable half, and the
// half an operator needs to go and rotate something.
//
// It replaces the WHOLE value rather than its first string: an
// http.Header is a map[string][]string, so a gateway that echoes the
// request as JSON echoes the header map as Go holds it, and a header
// carrying two values — `{"Api-Key":["first","…"]}` — would otherwise
// have had only the first masked. Which of a header's values is the
// live credential is not something a sanitizer can know.
//
// The value is matched as JSON strings rather than as "everything up
// to the next delimiter", because a delimiter can appear INSIDE one: a
// value containing "]" ended an array match early and left the values
// after it in the clear, and an escaped quote ended a string match
// early. jsonStringAtom is the standard idiom for one JSON string with
// its escapes, and the array alternative is a sequence of those.
//
// Both closing delimiters are optional, and so is the atom's own
// closing quote, because a body is often clipped before it reaches
// here and a value cut mid-token would otherwise match nothing and
// travel on as a partial key. The replacement is always a closed
// string, so a clipped snippet still reads as the JSON it came from,
// an array rendered as the string "[REDACTED]".
//
// Best-effort even so: this masks a credential that appears as the
// value of a header it recognises by name, in JSON or as a header
// line. A credential nested further — inside an object under one of
// these names, in XML, in form encoding — needs its own pattern, and
// what closes the class instead is a provider not quoting a raw
// upstream body into an error at all, which is issue #665.
const jsonStringAtom = `"[^"\\]*(?:\\.[^"\\]*)*"?`

var quotedSecretEchoPattern = regexp.MustCompile(
	`(?i)("(?:authorization|(?:x-)?api[-_]?key|access[-_]?token)"\s*:\s*)` +
		`(?:\[\s*(?:` + jsonStringAtom + `\s*,?\s*)*\]?|` + jsonStringAtom + `)`)

// SanitizeErrorBody trims whitespace, truncates to maxLen bytes, and
// masks sequences that look like API keys or Authorization headers so
// the snippet can safely be included in user-facing error messages.
// Intended for provider ListModels and Chat error paths that include
// the raw upstream response body for debuggability.
//
// With a positive maxLen the input is cut to that length BEFORE the
// masking passes, so the work is bounded by what the caller asked to
// see rather than by what the upstream sent: these bodies are read
// with an unbounded io.ReadAll in several list-models paths, and
// running two regexes over megabytes to show 300 bytes of it is work
// nobody asked for. Nothing escapes the mask that way — content past
// the cut cannot reach the output either, and a credential straddling
// the cut keeps the marker that makes it recognisable, so its
// surviving head is still masked. Masking can lengthen the string (a
// short value becomes "[REDACTED]"), which is why the truncation below
// still runs after it.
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
