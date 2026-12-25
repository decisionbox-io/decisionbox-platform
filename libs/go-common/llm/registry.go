package llm

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// ProviderConfig is a generic key-value configuration passed to provider factories.
// Each provider defines which keys it expects (e.g., "api_key", "model", "timeout").
type ProviderConfig map[string]string

// ProviderFactory creates a Provider from configuration.
// Provider packages implement this and register it via Register().
type ProviderFactory func(cfg ProviderConfig) (Provider, error)

// TokenPricing holds per-token list pricing for an LLM model in USD per
// 1M tokens. Zero values are treated as "unknown" by callers — the
// dashboard hides cost estimates rather than showing misleading $0.
type TokenPricing struct {
	InputPerMillion  float64 `json:"input_per_million"`
	OutputPerMillion float64 `json:"output_per_million"`
	// CacheReadPerMillion / CacheWritePerMillion price prompt tokens read
	// from / written to the provider's prompt cache. Zero when the model
	// has no prompt caching (or it is not catalogued) — callers then
	// price every input token at InputPerMillion.
	CacheReadPerMillion  float64 `json:"cache_read_per_million,omitempty"`
	CacheWritePerMillion float64 `json:"cache_write_per_million,omitempty"`
	// LongContextThreshold, when > 0, is the prompt size (tokens, cached
	// part included) above which a request is billed at
	// LongContextMultiplier times every rate above — Claude Haiku 5.5 bills
	// prompts over 100K tokens at 5x. Applied per request.
	LongContextThreshold  int     `json:"long_context_threshold,omitempty"`
	LongContextMultiplier float64 `json:"long_context_multiplier,omitempty"`
}

// Wire identifies the request/response schema a model expects.
//
// A single provider can host many models speaking different wires. For
// example AWS Bedrock serves Claude (Anthropic Messages) alongside
// Qwen / DeepSeek / Mistral / Llama (OpenAI Chat Completions); each
// model's catalog entry declares its wire and the provider's Chat()
// method dispatches on it.
//
// Adding a new wire requires a coordinated change across every
// provider that exposes models speaking it (each provider has a
// dispatch switch).
type Wire string

const (
	// WireUnknown is the zero value. A catalog entry must never carry
	// it — Register panics. ResolveWire returns it together with an
	// actionable error to signal "no rule matched, ask the user".
	WireUnknown Wire = ""

	// WireAnthropic — Anthropic Messages API:
	//   request:  {messages, system, max_tokens, temperature}
	//   response: {content[{type,text}], stop_reason, usage{input_tokens,output_tokens}}
	// Spoken by Claude direct, Claude-on-Bedrock, Claude-on-Vertex,
	// Claude-on-Azure-Foundry.
	WireAnthropic Wire = "anthropic"

	// WireOpenAICompat — OpenAI /chat/completions:
	//   request:  {model, messages[{role,content}], max_tokens, temperature}
	//   response: {choices[{message,finish_reason}], usage{prompt_tokens,completion_tokens}}
	// Spoken by OpenAI direct, GPT-on-Azure-Foundry, Qwen / DeepSeek /
	// Mistral / Llama on Bedrock, Llama / Qwen / DeepSeek / Mistral on
	// Vertex Model Garden MaaS.
	WireOpenAICompat Wire = "openai-compat"

	// WireGoogleNative — Vertex AI generateContent:
	//   request:  {contents[{role,parts[{text}]}], generationConfig}
	//   response: {candidates[{content.parts[{text}],finishReason}], usageMetadata}
	// Spoken by Gemini on Vertex. (Vertex also exposes Gemini through
	// an OpenAI-compatible surface; a catalog entry can pick either
	// wire.)
	WireGoogleNative Wire = "google-native"
)

// Valid reports whether w is a known, non-Unknown wire. Used by
// projects.go to reject typos in `llm.config.wire_override` before
// they reach a provider.
func (w Wire) Valid() bool {
	switch w {
	case WireAnthropic, WireOpenAICompat, WireGoogleNative:
		return true
	}
	return false
}

// ParseWire normalises a user-supplied wire string (case-insensitive,
// trimmed, underscores and spaces accepted in place of dashes) to a
// Wire. Returns WireUnknown when the input does not match a known
// wire — call Valid() on the result to gate error responses.
func ParseWire(s string) Wire {
	normalized := strings.ToLower(strings.TrimSpace(s))
	normalized = strings.ReplaceAll(normalized, "_", "-")
	normalized = strings.ReplaceAll(normalized, " ", "-")
	switch normalized {
	case "anthropic":
		return WireAnthropic
	case "openai-compat", "openai-compatible", "openai":
		return WireOpenAICompat
	case "google-native", "google", "gemini":
		return WireGoogleNative
	}
	return WireUnknown
}

// ModelEntry describes one model in a provider's catalog. It is the
// single source of truth for the model's wire format, output-token
// cap, list pricing, and dashboard display.
//
// One ModelEntry can be reached by many ID strings via Aliases — used
// to capture every cloud-side variant of the same underlying model.
// Examples on Bedrock for Claude Opus 4.7:
//
//	ID:      "anthropic.claude-opus-4-7-v1:0"
//	Aliases: ["us.anthropic.claude-opus-4-7-v1:0",
//	          "eu.anthropic.claude-opus-4-7-v1:0",
//	          "apac.anthropic.claude-opus-4-7-v1:0",
//	          "global.anthropic.claude-opus-4-7-v1:0",
//	          // short forms (no -v1:0 suffix)
//	          "us.anthropic.claude-opus-4-7",
//	          "eu.anthropic.claude-opus-4-7",
//	          "global.anthropic.claude-opus-4-7-v1",
//	          "global.anthropic.claude-opus-4-7",
//	          // bare family names users may paste
//	          "claude-opus-4-7",
//	          "opus-4-7"]
type ModelEntry struct {
	// ID is the canonical identifier the dashboard shows and that
	// /api/v1/providers/llm exposes. Should be the form the upstream
	// cloud documents as the primary model name.
	ID string

	// Aliases are alternate identifiers that resolve to this entry.
	// Match is exact, case-sensitive, against the user-supplied
	// model string in ChatRequest.Model. Aliases are NOT serialised
	// to /api/v1/providers/llm (one combobox row per canonical ID).
	Aliases []string

	// DisplayName is the human-readable label rendered by the
	// dashboard. Defaults to ID when empty.
	DisplayName string

	// Wire is the request/response schema this model speaks. Required
	// for multi-wire providers (bedrock, vertex-ai, azure-foundry) so
	// the dispatch switch can route correctly; may be left WireUnknown
	// for single-wire providers (claude, openai, ollama) whose Chat()
	// has no dispatch step. Must be either WireUnknown or Valid().
	Wire Wire

	// MaxOutputTokens is the cap the agent will use when the caller
	// does not specify max_tokens. Required (must be > 0).
	MaxOutputTokens int

	// MaxInputTokens is the upstream-published context window for this
	// model. Callers that assemble multi-turn prompts (e.g. /ask) use
	// it to size the history budget so the request never exceeds the
	// provider's input cap.
	//
	// Optional. Zero means "unknown" — callers fall back to
	// DefaultMaxInputTokens, which is conservative enough that trim
	// happens before any shipped model would 4xx.
	MaxInputTokens int

	// Encoding is the BPE tokenizer name for OpenAI-family models
	// (e.g. "cl100k_base" for gpt-4, "o200k_base" for gpt-4o / gpt-5
	// / o-series). Read by the OpenAI provider's TokenCounter so
	// catalog edits drive tokenizer selection without a code change.
	//
	// Empty for non-OpenAI models — their providers either have a
	// native count API (Anthropic /messages/count_tokens, Vertex
	// countTokens) or fall back to the approximation counter.
	Encoding string

	// Pricing carries list price per 1M tokens. Optional — zero values
	// surface as "unknown" in the dashboard rather than misleading
	// $0.
	Pricing TokenPricing

	// Lifecycle is a free-form status string. Empty for catalog-only
	// rows; populated by the live-list merge with values like
	// "ACTIVE" or "LEGACY" so the dashboard can grey out deprecated
	// models.
	Lifecycle string

	// Reasoning declares that this model emits a hidden chain-of-
	// thought before its final answer (gemma4 / gemma3 / deepseek-r1
	// / qwen3 / OpenAI o-series / extended-thinking Claude). Providers
	// that surface reasoning controls (Ollama's `think`, OpenAI's
	// `reasoning.effort`) consult this flag so a ChatRequest with a
	// non-default ReasoningEffort is silently ignored on models that
	// would otherwise return a 400 — Ollama rejects `think=true` and
	// rejects effort-string values for non-thinking models with
	// "<model> does not support thinking".
	//
	// Default false. Catalog entries set it explicitly when the
	// model's published capabilities include reasoning / thinking.
	Reasoning bool

	// RejectsForcedToolChoice declares that the model returns a 400 for
	// a forced tool choice (Anthropic `tool_choice` of type "tool" or
	// "any") — Claude Opus 5.5, Sonnet 5.5 and Fable 5.1 do. Providers
	// relax such a request to an "auto" tool choice plus an instruction
	// to call the tool (see RelaxForcedToolChoice), which is the
	// upstream-documented replacement. Default false.
	RejectsForcedToolChoice bool

	// AdaptiveThinking qualifies Reasoning: the model thinks only when a
	// request calls for it (Claude Haiku 5.5, Sonnet 5.5) rather than on
	// every request (Opus 5.5). Output budgets still allow for thinking, but
	// a short task such as a table description gets a plain, fast answer, so
	// the blurb generator accepts the model. Meaningful only with Reasoning.
	AdaptiveThinking bool

	// ThinkingOff is the value of the Anthropic `thinking.type` field that
	// switches this model's thinking off ("disabled" on Claude Haiku 5.5).
	// A request asking for ReasoningEffortOff then gets it, instead of the
	// lowest effort: a short task such as question help in Ask answers in
	// about a second rather than thinking first. Empty: the model cannot be
	// told not to think, and "off" is sent as the lowest effort
	// (ResolveReasoningEffort). The value is per model, not per family —
	// Sonnet 5.5 rejects "disabled".
	ThinkingOff string

	// ImageInput declares that the model accepts images in a request.
	// Read by the ImageInput hook of providers whose wire does not decide
	// it on its own (the OpenAI-compatible wire, where a text-only model
	// rejects image parts). Default false: unknown means no.
	ImageInput bool

	// StructuredOutput declares that the model honours a json_schema
	// response_format on a provider's OpenAI-compatible wire where other
	// models do not. Read by Bedrock, which drops the field for every model
	// that does not declare it: its open-weight models return corrupted
	// output when it is set. Default false: unknown means no.
	StructuredOutput bool
}

// matches reports whether id resolves to this entry. Exact,
// case-sensitive match against ID and each alias.
func (e ModelEntry) matches(id string) bool {
	if id == "" {
		return false
	}
	if id == e.ID {
		return true
	}
	for _, a := range e.Aliases {
		if id == a {
			return true
		}
	}
	return false
}

// ModelInfo is the per-model snapshot rendered into the dashboard
// combobox via /api/v1/providers/llm. Built from a ModelEntry; the
// JSON shape stays compatible so the dashboard's TypeScript types
// continue to work without changes.
type ModelInfo struct {
	ID                    string  `json:"id"`
	DisplayName           string  `json:"display_name"`
	Wire                  string  `json:"wire"`
	MaxOutputTokens       int     `json:"max_output_tokens,omitempty"`
	MaxInputTokens        int     `json:"max_input_tokens,omitempty"`
	InputPricePerMillion  float64 `json:"input_price_per_million,omitempty"`
	OutputPricePerMillion float64 `json:"output_price_per_million,omitempty"`
	Lifecycle             string  `json:"lifecycle,omitempty"`
}

// ModelFamilyInferrer maps a model ID to a wire based on a provider-
// local naming convention (typically a prefix table). Used by
// ResolveWire when the model is not in the catalog and no
// wire_override was set — lets a freshly-released model in a known
// family dispatch without any per-model config.
//
// Return WireUnknown when the ID does not match any known family.
type ModelFamilyInferrer func(model string) Wire

// ProviderMeta describes a provider for UI rendering and dispatch.
type ProviderMeta struct {
	ID           string        `json:"id"`
	Name         string        `json:"name"`
	Description  string        `json:"description"`
	ConfigFields []ConfigField `json:"config_fields"`

	// AuthMethods declares the auth options exposed in the dashboard.
	// Empty for providers that need no credentials (Ollama). For api-key
	// providers (Claude, OpenAI, Voyage, Azure Foundry) this is a single
	// "api_key" method. For cloud providers (Bedrock, Vertex) it lists
	// every supported credential strategy (iam_role/access_keys/assume_role
	// or adc/sa_key). Serialised in the /api/v1/providers/llm response.
	AuthMethods []AuthMethod `json:"auth_methods,omitempty"`

	// Models is the provider's authoritative model catalog. Each
	// entry can be matched by its canonical ID or any registered
	// alias. Empty for providers without a fixed catalog (Ollama
	// loads models out-of-band from the local server).
	//
	// Not serialised directly — the /api/v1/providers/llm response
	// carries Models() output instead so aliases stay internal.
	Models []ModelEntry `json:"-"`

	// DefaultMaxOutputTokens is the cap returned for IDs that match
	// no entry in Models. Should reflect a sane floor for the
	// provider — high enough that long-form generations do not
	// truncate, low enough that no shipped model rejects it as
	// exceeding the upstream cap. 0 means "fall back to the global
	// DefaultMaxOutputTokens".
	DefaultMaxOutputTokens int `json:"default_max_output_tokens,omitempty"`

	// DefaultMaxInputTokens is the context-window cap returned for IDs
	// that match no entry in Models. 0 means "fall back to the global
	// DefaultMaxInputTokens" (set conservatively so callers truncate
	// rather than overshoot an unknown model's upstream window).
	DefaultMaxInputTokens int `json:"default_max_input_tokens,omitempty"`

	// FamilyInferrer, when non-nil, is consulted by ResolveWire when
	// the catalog misses and no wire_override is set. Provider-local;
	// no central registry. Typically a prefix scan — see the bedrock
	// / vertex-ai / azure-foundry providers for examples.
	FamilyInferrer ModelFamilyInferrer `json:"-"`

	// EffectiveInputWindow, when non-nil, returns the input window
	// budgeting call-sites should respect for this provider, given the
	// project's per-deployment LLM config. Providers that expose a
	// per-request context override (currently only Ollama's `num_ctx`)
	// implement this so /ask and other prompt-assemblers trim history
	// to the operator-chosen window rather than letting the request
	// be rejected at the server. When nil, callers fall through to
	// the catalog value via MaxInputTokensFor.
	//
	// The cfg argument is the same map passed to the provider factory
	// (project.LLM.Config). It may be nil.
	EffectiveInputWindow func(model string, cfg ProviderConfig) int `json:"-"`

	// SupportsTools declares whether the provider's Chat method
	// honours ChatRequest.Tools. When false, callers with a
	// tool-dependent flow (e.g. /ask function-calling) must pick a
	// different provider or skip tools.
	SupportsTools bool `json:"supports_tools"`

	// SupportsStructuredOutput declares whether the provider's Chat
	// method honours ChatRequest.ResponseFormat by constraining output to
	// the supplied JSON Schema (OpenAI response_format, Ollama format, or
	// Anthropic forced tool-use). When false the field is ignored and
	// callers must fall back to tolerant parsing. A provider advertises
	// this only on a mode that can represent every field of the caller's
	// schema — including open-ended (dynamic-key) objects — so setting a
	// ResponseFormat never silently drops part of the requested shape.
	SupportsStructuredOutput bool `json:"supports_structured_output"`

	// DispatchAnyModelID declares that this provider's Chat method
	// accepts ANY non-empty model ID through one SDK path, with no
	// wire dispatch step that needs the ID classified. Today only
	// Ollama (a single local API for all pulled models) qualifies;
	// vLLM / LM Studio / Text Generation Inference would too if added.
	//
	// The live-models merge consults this flag: when true, every row
	// returned by ListModels is marked dispatchable regardless of
	// whether the FamilyInferrer recognises the ID. Without it, a
	// freshly pulled model (e.g. "gemma4:31b") would come back from
	// /api/tags with Wire="" and Dispatchable=false, and the dashboard
	// would hide it under the "unsupported wire" filter.
	DispatchAnyModelID bool `json:"-"`

	// PreferLiveModelID tells the live-models merge to keep each live
	// row under its own ID instead of projecting onto a catalog
	// canonical ID via alias matching. Set true for providers (Ollama)
	// where the canonical ID is NOT accepted at dispatch time and the
	// user must pass the exact ID the upstream returns. For example,
	// Ollama's catalog has ID="qwen3" with alias "qwen3:32b", but the
	// Ollama server strictly requires the tagged form — calling Chat
	// with "qwen3" when only "qwen3:32b" is pulled returns 404.
	//
	// FindModel still walks aliases so catalog enrichment (max-tokens,
	// encoding, etc.) resolves at runtime when the saved model matches
	// an alias of a catalog entry.
	PreferLiveModelID bool `json:"-"`

	// ImageInput, when non-nil, reports whether a model can be shown
	// images on a tool result (ToolResult.Images) under the project's
	// provider config. Callers use SupportsImages. Nil means never.
	ImageInput func(model string, cfg ProviderConfig) bool `json:"-"`

	// NativeActions, when non-nil, reports whether a model should be offered
	// an agent loop's text actions (discovery exploration: query,
	// lookup_schema, search_tables, done) as tools rather than asked to write
	// them as JSON text. Set for models that, offered no tools, call
	// functions anyway: Gemini 4 Neon answers a multi-turn exploration with
	// invented function calls (MALFORMED_FUNCTION_CALL) most of the time, and
	// offered the same actions as tools calls them cleanly. Callers use
	// PrefersNativeActions. Nil means never.
	NativeActions func(model string) bool `json:"-"`
}

// PrefersNativeActions reports whether (provider, model) should be offered an
// agent loop's actions as tools (see ProviderMeta.NativeActions). False when
// the provider is not registered, has no hook, or cannot carry tools.
func PrefersNativeActions(providerName, model string) bool {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok || !meta.SupportsTools || meta.NativeActions == nil {
		return false
	}
	return meta.NativeActions(model)
}

// FindModel returns the catalog entry whose ID or alias matches the
// given model string. Returns (zero, false) when no entry matches.
func (m ProviderMeta) FindModel(model string) (ModelEntry, bool) {
	for _, e := range m.Models {
		if e.matches(model) {
			return e, true
		}
	}
	return ModelEntry{}, false
}

// ResolveWire is the dispatch helper called by every multi-wire
// provider's Chat() method.
//
// Resolution order:
//  1. ModelEntry.Wire from the catalog (canonical ID or alias).
//  2. wireOverride from project config — user explicit, beats the
//     family-inferrer fallback.
//  3. ProviderMeta.FamilyInferrer — recognises unseen models in known
//     families by prefix.
//  4. WireUnknown + actionable error.
//
// The provider's dispatch switch is responsible for rejecting wires
// it does not implement; ResolveWire returns whichever wire the
// catalog declares regardless of provider support.
func (m ProviderMeta) ResolveWire(model string, wireOverride Wire) (Wire, error) {
	if e, ok := m.FindModel(model); ok && e.Wire != WireUnknown {
		return e.Wire, nil
	}
	if wireOverride != WireUnknown {
		return wireOverride, nil
	}
	if m.FamilyInferrer != nil {
		if w := m.FamilyInferrer(model); w != WireUnknown {
			return w, nil
		}
	}
	return WireUnknown, fmt.Errorf(
		"%s: model %q not in catalog and no llm.config.wire_override set; "+
			"set wire_override to one of: %s, %s, %s",
		m.ID, model, WireAnthropic, WireOpenAICompat, WireGoogleNative,
	)
}

// MaxOutputTokensFor returns the cap for the given model ID.
// Resolution: catalog (ID + aliases) → DefaultMaxOutputTokens →
// global DefaultMaxOutputTokens.
func (m ProviderMeta) MaxOutputTokensFor(model string) int {
	if e, ok := m.FindModel(model); ok && e.MaxOutputTokens > 0 {
		return e.MaxOutputTokens
	}
	if m.DefaultMaxOutputTokens > 0 {
		return m.DefaultMaxOutputTokens
	}
	return DefaultMaxOutputTokens
}

// DefaultMaxInputTokens is the global fallback context-window size
// returned when neither the catalog nor the provider's
// DefaultMaxInputTokens supplies one. Set to 128K — the de-facto
// context window for current-generation models — so an uncatalogued
// model on any provider budgets its prompt history against a modern
// window instead of a stale, over-conservative one.
const DefaultMaxInputTokens = 131072

// DefaultMaxOutputTokens is the global fallback output-token cap
// returned when neither the catalog nor the provider's
// DefaultMaxOutputTokens supplies one. Set to 64K (64000) so long-form
// generations on an uncatalogued model do not truncate at the old 8K
// floor. 64000 rather than 65536 because that is the hard max_tokens
// cap on current Bedrock Claude models — an unknown model routed
// through a proxy (e.g. LiteLLM → Bedrock) rejects 65536 with a 400,
// and 64000 is accepted by every 64K-class model we've seen. Providers
// whose upstream rejects even this should keep a lower per-provider
// DefaultMaxOutputTokens.
const DefaultMaxOutputTokens = 64000

// MaxInputTokensFor returns the context-window size for the given
// model ID. Resolution: catalog (ID + aliases) → ProviderMeta
// DefaultMaxInputTokens → package DefaultMaxInputTokens.
func (m ProviderMeta) MaxInputTokensFor(model string) int {
	if e, ok := m.FindModel(model); ok && e.MaxInputTokens > 0 {
		return e.MaxInputTokens
	}
	if m.DefaultMaxInputTokens > 0 {
		return m.DefaultMaxInputTokens
	}
	return DefaultMaxInputTokens
}

// EncodingFor returns the BPE encoding name declared for the given
// model, or empty when none is declared. Empty means the caller
// should not use tiktoken for this model — it has either a native
// counter (Anthropic, Vertex) or must use the approximation counter.
func (m ProviderMeta) EncodingFor(model string) string {
	if e, ok := m.FindModel(model); ok {
		return e.Encoding
	}
	return ""
}

// ImageInputFor reports the catalog's ImageInput for the given model; false
// when the model is not catalogued.
func (m ProviderMeta) ImageInputFor(model string) bool {
	e, ok := m.FindModel(model)
	return ok && e.ImageInput
}

// StructuredOutputFor reports the catalog's StructuredOutput for the given
// model; false when the model is not catalogued.
func (m ProviderMeta) StructuredOutputFor(model string) bool {
	e, ok := m.FindModel(model)
	return ok && e.StructuredOutput
}

// PricingFor returns the entry's pricing and ok=true when the model
// is in the catalog. Returns the zero TokenPricing and ok=false
// otherwise (use to gate cost-estimate UI: hide rather than show $0).
func (m ProviderMeta) PricingFor(model string) (TokenPricing, bool) {
	if e, ok := m.FindModel(model); ok {
		return e.Pricing, true
	}
	return TokenPricing{}, false
}

// CatalogModels returns the catalog as []ModelInfo for
// /api/v1/providers/llm. One row per canonical ID — aliases stay
// internal to the resolver. Sorted by ID for deterministic output.
func (m ProviderMeta) CatalogModels() []ModelInfo {
	out := make([]ModelInfo, 0, len(m.Models))
	for _, e := range m.Models {
		display := e.DisplayName
		if display == "" {
			display = e.ID
		}
		out = append(out, ModelInfo{
			ID:                    e.ID,
			DisplayName:           display,
			Wire:                  string(e.Wire),
			MaxOutputTokens:       e.MaxOutputTokens,
			MaxInputTokens:        e.MaxInputTokens,
			InputPricePerMillion:  e.Pricing.InputPerMillion,
			OutputPricePerMillion: e.Pricing.OutputPerMillion,
			Lifecycle:             e.Lifecycle,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// ConfigField describes a single configuration field.
type ConfigField struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Required    bool   `json:"required"`
	Type        string `json:"type"`
	Default     string `json:"default"`
	Placeholder string `json:"placeholder"`

	// Options, when non-empty, tells the UI to render this field as a
	// select with the given value/label pairs. Use with Type="string" for
	// a plain dropdown or with FreeText=true for a combobox.
	Options []ConfigOption `json:"options,omitempty"`

	// FreeText, when true, tells the UI to render a combobox — a text
	// input plus an autocomplete datalist built from Options (or from
	// ProviderMeta.CatalogModels() when Key=="model"). Users can pick a
	// listed value or type their own. When false and Options is non-empty
	// the UI renders a strict select.
	FreeText bool `json:"free_text,omitempty"`
}

// ConfigOption is one entry in a dropdown-style ConfigField.
type ConfigOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// AuthMethod describes an authentication option for an LLM provider.
// Each provider declares its supported auth methods in ProviderMeta.AuthMethods.
// The UI renders a selector and shows auth-method-specific fields. The
// selected method ID is stored in the project's LLM config as "auth_method".
//
// Mirrors the warehouse AuthMethod shape so the dashboard's selector
// component can be reused across warehouse, LLM, and embedding surfaces.
type AuthMethod struct {
	ID          string        `json:"id"`
	Name        string        `json:"name"`
	Description string        `json:"description"`
	Fields      []ConfigField `json:"fields"`
}

// providerMetaJSON mirrors ProviderMeta with the catalog rendered as
// CatalogModels() output. Used for JSON marshalling so the response
// shape stays "{...meta, models: [...]}", but with one row per
// canonical ID and aliases hidden.
type providerMetaJSON struct {
	ID                       string        `json:"id"`
	Name                     string        `json:"name"`
	Description              string        `json:"description"`
	ConfigFields             []ConfigField `json:"config_fields"`
	AuthMethods              []AuthMethod  `json:"auth_methods,omitempty"`
	Models                   []ModelInfo   `json:"models,omitempty"`
	DefaultMaxOutputTokens   int           `json:"default_max_output_tokens,omitempty"`
	DefaultMaxInputTokens    int           `json:"default_max_input_tokens,omitempty"`
	SupportsTools            bool          `json:"supports_tools"`
	SupportsStructuredOutput bool          `json:"supports_structured_output"`
}

// MarshalJSON renders ProviderMeta with the catalog flattened to
// ModelInfo so the dashboard sees one row per canonical ID. Without
// this hook json.Marshal would omit Models entirely (it's tagged
// json:"-") or — if we exposed it — would emit aliases too, doubling
// the combobox.
func (m ProviderMeta) MarshalJSON() ([]byte, error) {
	return json.Marshal(providerMetaJSON{
		ID:                       m.ID,
		Name:                     m.Name,
		Description:              m.Description,
		ConfigFields:             m.ConfigFields,
		AuthMethods:              m.AuthMethods,
		Models:                   m.CatalogModels(),
		DefaultMaxOutputTokens:   m.DefaultMaxOutputTokens,
		DefaultMaxInputTokens:    m.DefaultMaxInputTokens,
		SupportsTools:            m.SupportsTools,
		SupportsStructuredOutput: m.SupportsStructuredOutput,
	})
}

var (
	providersMu  sync.RWMutex
	providers    = make(map[string]ProviderFactory)
	providerMeta = make(map[string]ProviderMeta)
)

// Register makes a provider available by name.
//
// Provider packages call this in their init() function:
//
//	func init() {
//	    llm.Register("openai", func(cfg llm.ProviderConfig) (llm.Provider, error) {
//	        timeout := llm.ResolveHTTPTimeout(cfg, 5*time.Minute)
//	        return NewOpenAIProvider(cfg["api_key"], cfg["model"], cfg["base_url"], timeout), nil
//	    })
//	}
//
// Services then select the provider via project.llm.provider (or
// LLM_PROVIDER for the agent run mode).
func Register(name string, factory ProviderFactory) {
	providersMu.Lock()
	defer providersMu.Unlock()
	if factory == nil {
		panic("llm: Register factory is nil for " + name)
	}
	if _, exists := providers[name]; exists {
		panic("llm: Register called twice for " + name)
	}
	providers[name] = factory
}

// NewProvider creates a provider by name using the registered factory.
// Returns an error if the provider name is not registered.
func NewProvider(name string, cfg ProviderConfig) (Provider, error) {
	providersMu.RLock()
	factory, exists := providers[name]
	providersMu.RUnlock()

	if !exists {
		registered := make([]string, 0, len(providers))
		providersMu.RLock()
		for k := range providers {
			registered = append(registered, k)
		}
		providersMu.RUnlock()
		return nil, fmt.Errorf("llm: unknown provider %q (registered: %v)", name, registered)
	}

	return factory(cfg)
}

// RegisterWithMeta registers a provider with metadata. Validates
// every catalog entry up-front: empty ID, empty/duplicate alias,
// unknown wire, or zero MaxOutputTokens panic so a typo in a seed
// fails noisily during init() rather than at first request time.
func RegisterWithMeta(name string, factory ProviderFactory, meta ProviderMeta) {
	if name == "" {
		panic("llm: RegisterWithMeta with empty name")
	}
	validateMeta(name, meta)
	Register(name, factory)
	providersMu.Lock()
	meta.ID = name
	providerMeta[name] = meta
	providersMu.Unlock()
}

// validateMeta enforces the invariants every ProviderMeta must hold.
// Panics on violation — these are programmer errors caught at init().
func validateMeta(name string, meta ProviderMeta) {
	seenIDs := make(map[string]struct{}, len(meta.Models))
	seenAliases := make(map[string]string, len(meta.Models)) // alias -> owner ID
	for i, e := range meta.Models {
		if e.ID == "" {
			panic(fmt.Sprintf("llm: %s.Models[%d] has empty ID", name, i))
		}
		if e.Wire != WireUnknown && !e.Wire.Valid() {
			panic(fmt.Sprintf("llm: %s.Models[%q] has invalid wire %q", name, e.ID, e.Wire))
		}
		if e.MaxOutputTokens <= 0 {
			panic(fmt.Sprintf("llm: %s.Models[%q] has non-positive MaxOutputTokens %d", name, e.ID, e.MaxOutputTokens))
		}
		if _, dup := seenIDs[e.ID]; dup {
			panic(fmt.Sprintf("llm: %s.Models has duplicate ID %q", name, e.ID))
		}
		seenIDs[e.ID] = struct{}{}
		// An alias must be unique across the whole catalog and must
		// not collide with any canonical ID — both invariants the
		// resolver depends on for a deterministic FindModel.
		if owner, dup := seenAliases[e.ID]; dup {
			panic(fmt.Sprintf("llm: %s.Models — ID %q already registered as alias on %q", name, e.ID, owner))
		}
		for _, a := range e.Aliases {
			if a == "" {
				panic(fmt.Sprintf("llm: %s.Models[%q] has empty alias", name, e.ID))
			}
			if a == e.ID {
				panic(fmt.Sprintf("llm: %s.Models[%q] alias duplicates ID", name, e.ID))
			}
			if _, dup := seenIDs[a]; dup {
				panic(fmt.Sprintf("llm: %s.Models — alias %q on %q collides with another canonical ID", name, a, e.ID))
			}
			if owner, dup := seenAliases[a]; dup {
				panic(fmt.Sprintf("llm: %s.Models — alias %q registered on both %q and %q", name, a, owner, e.ID))
			}
			seenAliases[a] = e.ID
		}
	}
}

// RegisteredProviders returns the names of all registered providers.
func RegisteredProviders() []string {
	providersMu.RLock()
	defer providersMu.RUnlock()
	names := make([]string, 0, len(providers))
	for k := range providers {
		names = append(names, k)
	}
	return names
}

// RegisteredProvidersMeta returns metadata for all registered providers.
func RegisteredProvidersMeta() []ProviderMeta {
	providersMu.RLock()
	defer providersMu.RUnlock()
	metas := make([]ProviderMeta, 0, len(providerMeta))
	for _, m := range providerMeta {
		metas = append(metas, m)
	}
	sort.Slice(metas, func(i, j int) bool { return metas[i].ID < metas[j].ID })
	return metas
}

// GetProviderMeta returns metadata for a specific provider.
func GetProviderMeta(name string) (ProviderMeta, bool) {
	providersMu.RLock()
	m, ok := providerMeta[name]
	providersMu.RUnlock()
	return m, ok
}

// GetMaxOutputTokens returns the max output tokens for a (provider,
// model) combination. Resolution:
//  1. ProviderMeta.MaxOutputTokensFor — catalog (ID + aliases) →
//     DefaultMaxOutputTokens.
//  2. Global DefaultMaxOutputTokens fallback (provider not registered,
//     or no DefaultMaxOutputTokens).
func GetMaxOutputTokens(providerName, model string) int {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return DefaultMaxOutputTokens
	}
	return meta.MaxOutputTokensFor(model)
}

// GetMaxInputTokens returns the context-window size for a (provider,
// model) combination. Resolution:
//  1. ProviderMeta.MaxInputTokensFor — catalog (ID + aliases) →
//     ProviderMeta DefaultMaxInputTokens → package DefaultMaxInputTokens.
//  2. Package DefaultMaxInputTokens fallback (provider not registered).
//
// The result is raised to the model family's floor (FloorInputWindow).
func GetMaxInputTokens(providerName, model string) int {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return FloorInputWindow(providerName, model, DefaultMaxInputTokens)
	}
	return FloorInputWindow(providerName, model, meta.MaxInputTokensFor(model))
}

// GetEncoding returns the BPE encoding name declared for a
// (provider, model) combination, or empty when none is declared
// (caller should not use tiktoken — either use the provider's native
// counter or fall back to the approximation counter).
func GetEncoding(providerName, model string) string {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return ""
	}
	return meta.EncodingFor(model)
}

// IsReasoningModel reports whether the catalog row for (provider,
// model) declares the model as reasoning-capable. Returns false when
// the provider is not registered or the model does not match any
// catalog entry (including alias) — providers that hand the request
// to an upstream that defaults reasoning on still get the upstream's
// default because callers omit the per-request reasoning field when
// this returns false.
func IsReasoningModel(providerName, model string) bool {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return false
	}
	e, ok := meta.FindModel(model)
	if !ok {
		return false
	}
	return e.Reasoning
}

// ThinkingOffType returns the `thinking.type` value that switches thinking
// off for (provider, model), or "" when the model has none or is not
// catalogued (see ModelEntry.ThinkingOff).
func ThinkingOffType(providerName, model string) string {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return ""
	}
	e, ok := meta.FindModel(model)
	if !ok {
		return ""
	}
	return e.ThinkingOff
}

// IsAdaptiveThinkingModel reports whether the catalog row for (provider,
// model) declares that the model thinks only when a request needs it. False
// when the provider is not registered or the model is not catalogued.
func IsAdaptiveThinkingModel(providerName, model string) bool {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return false
	}
	e, ok := meta.FindModel(model)
	if !ok {
		return false
	}
	return e.AdaptiveThinking
}

// SupportsImages reports whether (provider, model) can be shown images on a
// tool result (ToolResult.Images) under cfg, the project's provider config.
// False when the provider is not registered or does not declare
// ImageInput, and whenever ImageInput cannot tell: an image sent to a model
// that cannot take one fails the whole request.
//
// cfg[ImageInputKey] overrides the provider's answer for a registered
// provider: "true" forces on, "false" forces off, anything else defers.
// It exists for the model DecisionBox cannot classify — a gateway alias or
// a proxied vision model — where only the operator knows.
func SupportsImages(providerName, model string, cfg ProviderConfig) bool {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(cfg[ImageInputKey])) {
	case "true":
		return true
	case "false":
		return false
	}
	if meta.ImageInput == nil {
		return false
	}
	return meta.ImageInput(model, cfg)
}

// SupportsImagesReported is SupportsImages for a model whose upstream also
// reported whether it takes images (a managed gateway's alias, which the
// catalog cannot see through). The image_input override still decides when
// set; otherwise either the catalog or the upstream saying yes is enough.
func SupportsImagesReported(providerName, model string, cfg ProviderConfig, reported bool) bool {
	switch strings.ToLower(strings.TrimSpace(cfg[ImageInputKey])) {
	case "true":
		return true
	case "false":
		return false
	}
	return reported || SupportsImages(providerName, model, cfg)
}

// ImageInputKey is the project-config key that overrides SupportsImages:
// "true" or "false"; absent or anything else leaves the provider's own
// answer. Stored in project.LLM.Config.
const ImageInputKey = "image_input"

// ImageInputConfigFields returns the dashboard config field for the
// ImageInputKey override. Providers whose models cannot all be classified
// from the catalog (OpenAI-compatible endpoints, proxies) append it to
// their ProviderMeta.ConfigFields.
func ImageInputConfigFields() []ConfigField {
	return []ConfigField{
		{
			Key:         ImageInputKey,
			Label:       "Image input",
			Type:        "string",
			Description: "Whether the model can be shown images (an attached picture, a rendered document page). Leave on auto to use what DecisionBox knows about the model; set it when a custom or proxied model's real capability differs. A model shown an image it cannot read rejects the request.",
			Options: []ConfigOption{
				{Value: "", Label: "Auto — use model catalog"},
				{Value: "true", Label: "Supported"},
				{Value: "false", Label: "Not supported"},
			},
		},
	}
}

// RejectsForcedToolChoice reports whether the catalog row for (provider,
// model) declares that the model rejects a forced tool choice. False when
// the provider is not registered or the model is not catalogued.
func RejectsForcedToolChoice(providerName, model string) bool {
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return false
	}
	e, ok := meta.FindModel(model)
	return ok && e.RejectsForcedToolChoice
}

// PromptCacheKey is the project-config key that switches provider-side
// prompt caching off for providers that implement it (the Anthropic wire:
// claude, bedrock, vertex-ai, azure-foundry). Caching is on unless the
// value is "false". Stored in project.LLM.Config.
const PromptCacheKey = "prompt_cache"

// PromptCacheEnabled reports whether cfg leaves prompt caching on. Any
// value other than a case-insensitive "false" (including absence) keeps
// it on, so existing projects get caching without a config change.
func PromptCacheEnabled(cfg ProviderConfig) bool {
	return !strings.EqualFold(strings.TrimSpace(cfg[PromptCacheKey]), "false")
}

// PromptCacheConfigFields returns the dashboard config field that switches
// prompt caching off. Providers that implement PromptCacheKey append it to
// their ProviderMeta.ConfigFields; the dashboard renders it generically.
func PromptCacheConfigFields() []ConfigField {
	return []ConfigField{
		{
			Key:         PromptCacheKey,
			Label:       "Prompt caching (Claude models)",
			Type:        "boolean",
			Default:     "true",
			Description: "Cache the repeated prefix of multi-turn calls (the system prompt and the conversation so far) so later calls read it at the provider's cache-read price. Applies to Claude models only. Turn off only if your account or region does not support prompt caching.",
		},
	}
}

// PromptCacheImplemented reports whether the named provider implements
// PromptCacheKey — whether the key reaches any provider code at all. Only the
// providers that speak the Anthropic Messages wire do: the OpenAI-compatible
// ones cache repeated prefixes server-side with no directive to send, so they
// carry no prompt-cache code and the config value is read by nothing there.
//
// Decided from the provider's own ProviderMeta.ConfigFields rather than from a
// provider list that would drift: a provider appends
// PromptCacheConfigFields() exactly when its constructor reads the key, and
// that same declaration is what makes the dashboard render the toggle. False
// for a provider that is not registered.
//
// PromptCacheEnabled answers the different question of what the config SAYS,
// and reports on for any value but "false", absence included. Anything that
// reports the setting to a human — a log line, a diagnostic — must gate on
// this first, or it asserts a setting for a provider that has none.
func PromptCacheImplemented(providerName string) bool {
	meta, ok := GetProviderMeta(providerName)
	if !ok {
		return false
	}
	for _, f := range meta.ConfigFields {
		if f.Key == PromptCacheKey {
			return true
		}
	}
	return false
}

// MaxInputTokensKey is the project-config key for a manual context-window
// override (positive integer, tokens). When set it wins over the catalog,
// the provider hook, and the global default — the operator knows the real
// window of an uncatalogued or proxied model (e.g. a LiteLLM route) that
// DecisionBox cannot infer. Stored in project.LLM.Config.
const MaxInputTokensKey = "max_input_tokens"

// MaxOutputTokensKey is the project-config key for a manual output-token
// cap (positive integer). When set, providers clamp the request's
// max_tokens to it — the operator knows the real generation limit of an
// uncatalogued or proxied model whose cap is below the default (e.g.
// qwen3-32b on Bedrock caps output at 32768, below the 64K default).
const MaxOutputTokensKey = "max_output_tokens"

// MaxOutputOverride returns the operator's manual output-token cap from
// cfg (a positive integer), or 0 when absent / not a positive integer.
// Providers read it once at construction and clamp their request's
// max_tokens to it in Chat via ClampMaxTokens, so the override reaches
// every caller — discovery, /ask, and the enterprise pack generator —
// without each threading config through.
func MaxOutputOverride(cfg ProviderConfig) int {
	if cfg == nil {
		return 0
	}
	if v, err := strconv.Atoi(strings.TrimSpace(cfg[MaxOutputTokensKey])); err == nil && v > 0 {
		return v
	}
	return 0
}

// ClampMaxTokens caps a caller's requested max_tokens to override. When
// override > 0: a requested value above it (or 0/unspecified) becomes
// override; a smaller positive request is left alone. override <= 0
// (no operator cap) leaves requested unchanged.
func ClampMaxTokens(requested, override int) int {
	if override <= 0 {
		return requested
	}
	if requested <= 0 || requested > override {
		return override
	}
	return requested
}

// MaxInputOverride returns the operator's manual context-window override from
// cfg (the max_input_tokens key, a positive integer), or 0 when absent / not a
// positive integer. Exported counterpart of MaxOutputOverride so callers that
// build their own resolution chain (e.g. the discovery agent's run-start window
// resolver) can give the operator override top priority over live
// auto-detection and the catalog.
func MaxInputOverride(cfg ProviderConfig) int {
	return parseMaxInputOverride(cfg)
}

// ReasoningEnabledKey is the project-config key for the operator's "Enable
// reasoning" opt-in (a boolean, default false = today). When true it (a) marks
// the analysis model reasoning-effective for the exploration output-headroom
// budget and (b) turns on native provider thinking where the provider wires it
// (currently Ollama, capability-gated via /api/show). Surfaced as a dashboard
// checkbox only for providers that expose a native reasoning toggle, so it does
// nothing — and is hidden — elsewhere. Stored in project.LLM.Config.
const ReasoningEnabledKey = "reasoning_enabled"

// ReasoningEnabled reports whether the operator opted into reasoning for this
// model via cfg[ReasoningEnabledKey]. Accepts the boolean-string shapes a
// dashboard checkbox produces ("true"/"1"/"on"/"yes", case-insensitive); any
// other value — including absent or nil cfg — is false, so the default matches
// today's behaviour exactly (no reasoning param, no exploration headroom).
func ReasoningEnabled(cfg ProviderConfig) bool {
	if cfg == nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(cfg[ReasoningEnabledKey])) {
	case "true", "1", "on", "yes":
		return true
	}
	return false
}

// ThinkingKey is the model-scoped config key that switches a model's
// thinking OFF. The only value it takes is ThinkingOffValue; absent means the
// model's own default, which is what every project ran before it existed.
//
// It is the counterpart "Enable reasoning" (ReasoningEnabledKey) never had.
// That toggle can only ask for thinking: leaving it off sends nothing, and a
// model that thinks by default (Qwen 3 on any route) thinks anyway, spending
// its output budget and minutes per call on reasoning the job did not need.
// Off is sent per request as ReasoningEffortOff, and each wire translates it
// to the form the model documents (see openaicompat.ApplyThinkingOff and
// anthropicwire.ThinkingOff); a model with no off switch gets the lowest
// effort it takes, or nothing.
const ThinkingKey = "thinking"

// ThinkingOffValue is the ThinkingKey value that switches thinking off.
const ThinkingOffValue = "off"

// ThinkingSwitchedOff reports whether cfg switches the model's thinking off.
// Case-insensitive; any other value, an absent key or a nil cfg is false.
func ThinkingSwitchedOff(cfg ProviderConfig) bool {
	if cfg == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(cfg[ThinkingKey]), ThinkingOffValue)
}

// GetEffectiveInputWindow returns the input-window size budgeting
// call-sites should respect for a (provider, model, project-config)
// triple. Resolution order:
//  0. cfg["max_input_tokens"] — explicit operator override (any positive
//     integer). Wins over everything below.
//  1. ProviderMeta.EffectiveInputWindow hook — providers that expose
//     a per-deployment override (currently only Ollama's `num_ctx`)
//     clamp the catalog value here.
//  2. ProviderMeta.MaxInputTokensFor — same path as GetMaxInputTokens.
//  3. Package DefaultMaxInputTokens fallback (provider not registered).
//
// cfg may be nil; providers that don't read cfg ignore it. Callers
// pass project.LLM.Config when they have one; tests pass nil when
// they only care about the catalog-driven value.
//
// Everything but the operator's override is raised to the model family's
// floor (FloorInputWindow): an operator who sets a window has said what the
// endpoint serves, and that stands.
func GetEffectiveInputWindow(providerName, model string, cfg ProviderConfig) int {
	if v := parseMaxInputOverride(cfg); v > 0 {
		return v
	}
	providersMu.RLock()
	meta, ok := providerMeta[providerName]
	providersMu.RUnlock()
	if !ok {
		return FloorInputWindow(providerName, model, DefaultMaxInputTokens)
	}
	if meta.EffectiveInputWindow != nil {
		return FloorInputWindow(providerName, model, meta.EffectiveInputWindow(model, cfg))
	}
	return FloorInputWindow(providerName, model, meta.MaxInputTokensFor(model))
}

// parseMaxInputOverride returns the operator's manual context-window
// override from cfg, or 0 when absent / not a positive integer.
func parseMaxInputOverride(cfg ProviderConfig) int {
	if cfg == nil {
		return 0
	}
	if v, err := strconv.Atoi(strings.TrimSpace(cfg[MaxInputTokensKey])); err == nil && v > 0 {
		return v
	}
	return 0
}

// ContextWindowConfigFields returns the dashboard config field for the
// manual context-window override (MaxInputTokensKey). Providers append
// it to their ProviderMeta.ConfigFields so an operator can set the real
// input window of an uncatalogued or proxied model that DecisionBox
// cannot infer. Kept here so the key and copy stay in one place.
func ContextWindowConfigFields() []ConfigField {
	return []ConfigField{
		{
			Key:         MaxInputTokensKey,
			Label:       "Context window override (tokens)",
			Type:        "string",
			Placeholder: "e.g. 131072",
			Description: "Optional. Override the model's input context window used for prompt budgeting. Leave blank to use the model's catalogued value or the default. Set this when a custom or proxied model's real window differs from what DecisionBox knows.",
		},
		{
			Key:         MaxOutputTokensKey,
			Label:       "Max output tokens override",
			Type:        "string",
			Placeholder: "e.g. 32768",
			Description: "Optional. Cap the tokens the model may generate per request. Leave blank to use the model's catalogued value or the default. Set this when a custom or proxied model's real output limit is below the default (a too-high value is rejected with a 4xx).",
		},
	}
}
