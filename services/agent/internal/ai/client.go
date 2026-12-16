package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/debug"
	logger "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

// Client provides LLM operations for the discovery agent.
// ErrModelRefused is returned when the model declines a request
// (gollm.StopReasonRefusal). The request should not be re-sent as-is. It is
// the providers' sentinel, so errors.Is matches a refusal reported either way.
var ErrModelRefused = gollm.ErrModelRefused

type Client struct {
	provider     gollm.Provider
	providerName string
	model        string
	projectID    string
	runID        string
	debugLogger  *debug.Logger
	testMode     bool
	currentStep  int
	currentPhase string

	// policyChecker is captured once per Client so the hot LLM path
	// does not re-acquire the policy registry RWMutex on every call.
	// Nil until the first emitLLMUsage call — lazy init avoids a
	// package-init ordering problem with the cloud policy plugin
	// which registers itself in its own init().
	policyChecker policy.Checker

	// contextWindowObserver, when set, is invoked with (model, window)
	// whenever a context-overflow 400 reveals the model's true context
	// window. The orchestrator uses it to self-calibrate: re-budget the
	// rest of the run and persist the learned window per project+model
	// so a later run for the same model does not repeat the overflow.
	// Nil for callers that don't self-calibrate (tests, non-discovery).
	contextWindowObserver func(model string, window int)

	// reasoning, when true, sets ReasoningEffort=on on every LLM request so a
	// provider that wires native thinking (currently Ollama, capability-gated)
	// produces hidden chain-of-thought. Set from the operator's "Enable
	// reasoning" opt-in (SetReasoning). Default false = today: the request
	// carries ReasoningEffortDefault, which every provider ignores, so big
	// models are byte-identical.
	reasoning bool

	// thinkingOff, when true, sends ReasoningEffortOff on every request: the
	// layer's "thinking off" setting (gollm.ThinkingKey). It wins over
	// reasoning, which may have been widened by live detection rather than
	// chosen. Set by SetThinkingOff.
	thinkingOff bool
}

// New creates a new AI client backed by an llm.Provider.
func New(provider gollm.Provider, model string) (*Client, error) {
	logger.WithField("model", model).Info("LLM client initialized")

	return &Client{
		provider: provider,
		model:    model,
	}, nil
}

// SetProvenance records the project/run/provider that will be attached
// to each LLM observability event emitted from this client. Callers
// that do not set this still get structured logs but the control-plane
// attribution falls back to empty values.
//
// SetProvenance also primes the policy checker cache so the first
// LLM call doesn't pay the registry lookup cost.
func (c *Client) SetProvenance(projectID, runID, providerName string) {
	c.projectID = projectID
	c.runID = runID
	c.providerName = providerName
	c.policyChecker = policy.GetChecker()
}

// ChatResult holds the full result of an LLM call (for storage/fine-tuning).
type ChatResult struct {
	Content    string
	TokensIn   int
	TokensOut  int
	DurationMs int64

	// StopReason is why generation ended, as the provider reported it
	// ("end_turn", "max_tokens", "tool_use", "refusal", ...; "length" on an
	// OpenAI-compatible wire). Carried because a response cut off at the
	// output ceiling is otherwise indistinguishable from a model that wrote
	// malformed output, and the two need opposite fixes — raise the cap vs.
	// repair the prompt. Callers that parse the content should check
	// Truncated() before blaming the model.
	StopReason string

	// MaxTokensAsked is the output budget the call actually requested, which
	// is not always the one the caller passed: the adaptive
	// context-overflow retry lowers it mid-call. A caller diagnosing a
	// truncation against its own number would name a ceiling that was never
	// in force, and therefore the wrong remedy.
	MaxTokensAsked int

	// BudgetReducedBy names the limit that made the adaptive retry lower
	// MaxTokensAsked, or OverflowNone when no retry happened. The two causes
	// have different remedies — a larger context window versus a larger
	// output cap — and the reduced budget alone cannot tell them apart.
	BudgetReducedBy OverflowCause
}

// Truncated reports whether generation stopped because it hit the output
// ceiling, rather than because the model finished.
//
// Both spellings are accepted: the Anthropic wire says "max_tokens", the
// OpenAI-compatible wire (and the managed gateway, which translates for it)
// says "length".
func (r *ChatResult) Truncated() bool {
	if r == nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(r.StopReason)) {
	case "max_tokens", "length":
		return true
	}
	return false
}

// Chat sends a user prompt with an optional system prompt and returns the full result.
func (c *Client) Chat(ctx context.Context, userPrompt string, systemPrompt string, maxTokens int) (*ChatResult, error) {
	start := time.Now()
	messages := []gollm.Message{{Role: "user", Content: userPrompt}}
	resp, effectiveMax, reducedBy, err := c.createMessage(ctx, messages, systemPrompt, maxTokens, nil, "", nil)
	if err != nil {
		return nil, err
	}
	return &ChatResult{
		Content:         resp.Content,
		TokensIn:        resp.Usage.InputTokens,
		TokensOut:       resp.Usage.OutputTokens,
		DurationMs:      time.Since(start).Milliseconds(),
		StopReason:      resp.StopReason,
		MaxTokensAsked:  effectiveMax,
		BudgetReducedBy: reducedBy,
	}, nil
}

// CreateMessage sends a message to the LLM and returns the full response.
func (c *Client) CreateMessage(ctx context.Context, messages []gollm.Message, systemPrompt string, maxTokens int) (*gollm.ChatResponse, error) {
	return c.CreateMessageWithTools(ctx, messages, systemPrompt, maxTokens, nil, "")
}

// CreateActionMessage is CreateMessage for an agent loop that reads one JSON
// action from the reply (discovery exploration). actions describes those
// actions as tools, their parameters named exactly as the JSON keys.
//
// On a model that prefers them (gollm.PrefersNativeActions) the actions are
// offered as tools and one must be called; the call then comes back as the
// reply's Content, the JSON action the loop already parses, and ToolCalls is
// cleared. The conversation therefore stays plain text on every provider,
// and the loop's parser, repair nudge and history are untouched. Everywhere
// else this is CreateMessage.
func (c *Client) CreateActionMessage(ctx context.Context, messages []gollm.Message, systemPrompt string, maxTokens int, actions []gollm.ToolDefinition) (*gollm.ChatResponse, error) {
	if len(actions) == 0 || !gollm.PrefersNativeActions(c.providerName, c.model) {
		return c.CreateMessage(ctx, messages, systemPrompt, maxTokens)
	}
	resp, err := c.CreateMessageWithTools(ctx, messages, systemPrompt, maxTokens, actions, "any")
	if err != nil {
		return nil, err
	}
	foldActionCall(resp)
	return resp, nil
}

// ActionDoneName is the action tool that ends a loop. Its call folds to
// {"done": true, ...}, the text protocol's shape for it.
const ActionDoneName = "done"

// foldActionCall turns the first tool call of resp into its JSON action text:
// the call's arguments, keyed as the text protocol keys them, plus
// "done": true for the done action. Further calls are dropped — a loop takes
// one action per turn.
func foldActionCall(resp *gollm.ChatResponse) {
	if resp == nil || len(resp.ToolCalls) == 0 {
		return
	}
	call := resp.ToolCalls[0]
	obj := make(map[string]interface{}, len(call.Input)+1)
	for k, v := range call.Input {
		obj[k] = v
	}
	if call.Name == ActionDoneName {
		obj["done"] = true
	}
	if b, err := json.Marshal(obj); err == nil {
		resp.Content = string(b)
	}
	resp.ToolCalls = nil
}

// CreateMessageWithTools is CreateMessage with native tool-calling: tools is the
// set of tools the model may call and toolChoice forces the decision ("" / "auto"
// = model decides, "any" / "required" = must call a tool, "none" = must not, or a
// specific tool name). The returned ChatResponse carries ToolCalls when the model
// invoked tools (StopReason "tool_use"). Providers whose ProviderMeta.SupportsTools
// is false reject a non-empty tools slice with gollm.ErrToolsNotSupported, so
// callers must gate on tool support before passing tools.
func (c *Client) CreateMessageWithTools(ctx context.Context, messages []gollm.Message, systemPrompt string, maxTokens int, tools []gollm.ToolDefinition, toolChoice string) (*gollm.ChatResponse, error) {
	resp, _, _, err := c.createMessage(ctx, messages, systemPrompt, maxTokens, tools, toolChoice, nil)
	return resp, err
}

// createMessage is the single low-level LLM call: it builds the request
// (optionally carrying a ResponseFormat for structured output), retries on
// transient upstream failures, and records observability. All public Chat /
// CreateMessage* helpers funnel through here so retry, usage accounting, and
// debug logging behave identically regardless of tools or structured output.
// Returns the budget it actually requested alongside the response: the
// adaptive context-overflow retry lowers max_tokens mid-call, and a caller
// diagnosing a truncation against the budget it ASKED for would name the
// wrong ceiling — and so the wrong remedy.
func (c *Client) createMessage(ctx context.Context, messages []gollm.Message, systemPrompt string, maxTokens int, tools []gollm.ToolDefinition, toolChoice string, format *gollm.ResponseFormat) (*gollm.ChatResponse, int, OverflowCause, error) {
	// Which limit, if any, made the adaptive retry lower the budget. Recorded
	// before the retry re-issues, because the error that explains it is the
	// one we are retrying — the retry's own error, if it fails again, may
	// name a different limit.
	budgetReducedBy := OverflowNone
	startTime := time.Now()

	// A run's calls are attributed to the run, unless whoever started the
	// work already said whom it is for (an Ask turn sets the person who
	// asked). Only the DecisionBox AI gateway ever receives it.
	if c.runID != "" {
		ctx = gollm.DefaultCallAttribution(ctx, gollm.CallAttribution{
			Feature: gollm.FeatureDiscovery,
			Ref:     "run:" + c.runID,
		})
	}

	if c.testMode {
		c.savePrompt(messages, systemPrompt)
	}

	// No budget from the caller means "as much as this model allows", not a
	// fixed number: a literal default here is invisible to every caller and
	// silently truncates whichever model outgrows it. Providers clamp this
	// to the real ceiling, and the adaptive context-overflow retry is the net
	// if the window cannot hold prompt + output.
	if maxTokens <= 0 {
		maxTokens = gollm.GetMaxOutputTokens(c.providerName, c.model)
	}

	// Reasoning is opt-in: default leaves ReasoningEffortDefault (""), which
	// every provider ignores.
	//
	// When this layer's model does reason, resolve the effort to a CONCRETE
	// level here rather than sending the "on" sentinel. "on" means "reason, I
	// don't mind how much", which each provider resolves for itself — but the
	// OpenAI-compatible wire has no way to express it and omits the field, so
	// behind a managed gateway the deployment's override never left this
	// process and the gateway applied its own default instead. A named level
	// travels.
	reasoningEffort := gollm.ReasoningEffortDefault
	switch {
	case c.thinkingOff || minimalThinking(ctx):
		// The layer switched thinking off, or the caller marked this call as
		// a small mechanical job (WithMinimalThinking). Each wire turns the
		// sentinel into the model's own off switch or its lowest effort, and
		// drops it for a model that has neither.
		reasoningEffort = gollm.ReasoningEffortOff
	case c.reasoning:
		reasoningEffort = gollm.ResolveReasoningEffort(gollm.ReasoningEffortOn)
	}

	req := gollm.ChatRequest{
		Model:           c.model,
		SystemPrompt:    systemPrompt,
		Messages:        messages,
		MaxTokens:       maxTokens,
		Tools:           tools,
		ToolChoice:      toolChoice,
		ResponseFormat:  format,
		ReasoningEffort: reasoningEffort,
	}

	logger.WithFields(logger.Fields{
		"model":         req.Model,
		"max_tokens":    req.MaxTokens,
		"message_count": len(messages),
	}).Debug("Sending LLM request")

	// chatWithRetry wraps provider.Chat with bounded exponential
	// backoff on transient upstream failures (499 / 429 / 5xx /
	// network). Without this, a single Vertex shared-serving
	// cancellation in mid-discovery killed the whole run.
	resp, err := chatWithRetry(ctx, c.provider, req)

	// Adaptive context-overflow retry. A "maximum context length" 400 is
	// deterministic (chatWithRetry returns it immediately, no backoff), but
	// the error states the model's true window + input size, so a single
	// re-issue with a correctly-reduced max_tokens fits. Bounded to one extra
	// call; every other 4xx is untouched. When the error reveals the model's
	// real window, notify the observer so the run can self-calibrate.
	if err != nil && isContextLengthError(err) {
		c.maybeLearnWindow(req.Model, err)
		if nm, ok := reducedMaxTokensForContextOverflow(req.MaxTokens, estimateRequestInputTokens(req), err); ok {
			logger.WithFields(logger.Fields{
				"model":          req.Model,
				"old_max_tokens": req.MaxTokens,
				"new_max_tokens": nm,
			}).Warn("LLM context-length overflow; retrying once with reduced max_tokens")
			req.MaxTokens = nm
			budgetReducedBy = overflowCauseFor(err)
			resp, err = chatWithRetry(ctx, c.provider, req)
			// The retry may fail with a *different* over-limit shape that finally
			// names the true window — e.g. an output-cap-only first 400 whose
			// retry then reports the total context window. Learn from it too so
			// later areas budget correctly, even though we don't issue a third call.
			if err != nil {
				c.maybeLearnWindow(req.Model, err)
			}
		}
	}

	latencyMs := time.Since(startTime).Milliseconds()

	promptContent := ""
	for _, msg := range messages {
		promptContent += fmt.Sprintf("[%s]: %s\n", msg.Role, msg.Content)
	}

	if err != nil {
		// Observability: record the failed call. A refusal carries the
		// call's usage (its input is still billed); report what we have.
		var usage gollm.Usage
		stop := ""
		var refused *gollm.RefusedError
		if errors.As(err, &refused) {
			usage, stop = refused.Usage, gollm.StopReasonRefusal
		}
		c.emitLLMUsage(ctx, usage, stop, latencyMs, err)
		if c.debugLogger != nil {
			c.debugLogger.LogLLM(ctx, c.currentStep, c.currentPhase, c.model,
				systemPrompt, promptContent, "", usage.InputTokens, usage.OutputTokens,
				latencyMs, err)
		}
		return nil, req.MaxTokens, budgetReducedBy, err
	}

	logger.WithFields(logger.Fields{
		"input_tokens":  resp.Usage.InputTokens,
		"output_tokens": resp.Usage.OutputTokens,
		"stop_reason":   resp.StopReason,
	}).Debug("LLM response received")

	c.emitLLMUsage(ctx, resp.Usage, resp.StopReason, latencyMs, nil)

	if c.debugLogger != nil {
		c.debugLogger.LogLLM(ctx, c.currentStep, c.currentPhase, c.model,
			systemPrompt, promptContent, resp.Content,
			resp.Usage.InputTokens, resp.Usage.OutputTokens,
			latencyMs, nil)
	}

	// A safety refusal carries no usable content, and re-sending the same
	// conversation is refused again, so surface it as an error instead of
	// an empty reply the caller would re-ask or try to parse.
	if resp.StopReason == gollm.StopReasonRefusal {
		return nil, req.MaxTokens, budgetReducedBy, fmt.Errorf("%w (model %s, phase %q)", ErrModelRefused, c.model, c.currentPhase)
	}

	return resp, req.MaxTokens, budgetReducedBy, nil
}

// SupportsStructuredOutput reports whether the active provider honours
// ChatRequest.ResponseFormat by constraining output to a JSON Schema
// (platform#340). Callers gate on this before building a schema so an
// unsupported provider (e.g. vertex-ai, azure-foundry) transparently falls
// back to plain prompting + tolerant parsing. Returns false when the provider
// name is unknown or SetProvenance was never called.
func (c *Client) SupportsStructuredOutput() bool {
	meta, ok := gollm.GetProviderMeta(c.providerName)
	return ok && meta.SupportsStructuredOutput
}

// CreateMessageWithFormat is CreateMessage with structured output: format
// constrains the reply to a JSON Schema on providers that support it. The
// format is attached only when SupportsStructuredOutput() is true, so passing a
// non-nil format to an unsupported provider is a safe no-op (identical wire to
// a plain call). The reply's Content still carries the JSON object, so callers
// parse it exactly as they would an unconstrained response.
func (c *Client) CreateMessageWithFormat(ctx context.Context, messages []gollm.Message, systemPrompt string, maxTokens int, format *gollm.ResponseFormat) (*gollm.ChatResponse, error) {
	if format != nil && !c.SupportsStructuredOutput() {
		format = nil
	}
	resp, _, _, err := c.createMessage(ctx, messages, systemPrompt, maxTokens, nil, "", format)
	return resp, err
}

// ChatWithFormat is Chat with structured output — the single-prompt convenience
// wrapper over CreateMessageWithFormat, mirroring Chat's ChatResult return.
func (c *Client) ChatWithFormat(ctx context.Context, userPrompt string, systemPrompt string, maxTokens int, format *gollm.ResponseFormat) (*ChatResult, error) {
	start := time.Now()
	messages := []gollm.Message{{Role: "user", Content: userPrompt}}
	if format != nil && !c.SupportsStructuredOutput() {
		format = nil
	}
	resp, effectiveMax, reducedBy, err := c.createMessage(ctx, messages, systemPrompt, maxTokens, nil, "", format)
	if err != nil {
		return nil, err
	}
	return &ChatResult{
		Content:         resp.Content,
		TokensIn:        resp.Usage.InputTokens,
		TokensOut:       resp.Usage.OutputTokens,
		DurationMs:      time.Since(start).Milliseconds(),
		StopReason:      resp.StopReason,
		MaxTokensAsked:  effectiveMax,
		BudgetReducedBy: reducedBy,
	}, nil
}

// emitLLMUsage is the single observability sink for every LLM call.
// Writes a structured log event (always, self-hosted and cloud alike)
// and fires the policy ObserveLLMTokens hook (a no-op on self-hosted
// via the Noop checker; on cloud, the policy plugin batches events
// and flushes to the control plane).
func (c *Client) emitLLMUsage(ctx context.Context, usage gollm.Usage, stopReason string, latencyMs int64, callErr error) {
	fields := logger.Fields{
		"provider":           c.providerName,
		"model":              c.model,
		"project_id":         c.projectID,
		"run_id":             c.runID,
		"input_tokens":       usage.InputTokens,
		"output_tokens":      usage.OutputTokens,
		"cache_read_tokens":  usage.CacheReadTokens,
		"cache_write_tokens": usage.CacheWriteTokens,
		"reasoning_tokens":   usage.ReasoningTokens,
		"stop_reason":        stopReason,
		"latency_ms":         latencyMs,
		"phase":              c.currentPhase,
		"step":               c.currentStep,
	}
	if callErr != nil {
		fields["error"] = callErr.Error()
		logger.WithFields(fields).Warn("LLM call failed")
	} else {
		logger.WithFields(fields).Info("LLM call usage")
	}

	checker := c.policyChecker
	if checker == nil {
		checker = policy.GetChecker()
	}
	checker.ObserveLLMTokens(ctx, "", policy.LLMUsageEvent{
		ProjectID:        c.projectID,
		RunID:            c.runID,
		Provider:         c.providerName,
		Model:            c.model,
		InputTokens:      usage.InputTokens,
		OutputTokens:     usage.OutputTokens,
		CacheReadTokens:  usage.CacheReadTokens,
		CacheWriteTokens: usage.CacheWriteTokens,
		ReasoningTokens:  usage.ReasoningTokens,
		Phase:            c.currentPhase,
		LatencyMs:        int(latencyMs),
		OccurredAt:       time.Now().UTC(),
	})
}

// ExtractText returns the text content from a response.
func (c *Client) ExtractText(resp *gollm.ChatResponse) string {
	if resp == nil {
		return ""
	}
	return resp.Content
}

func (c *Client) ModelName() string { return c.model }

// ProviderName returns the registered provider ID (e.g. "ollama",
// "openai", "bedrock") set via SetProvenance. Empty when SetProvenance
// was never called. Callers that need to look up catalog metadata for
// the active (provider, model) pair — e.g. the SQL fixer resolving
// MaxOutputTokens against the central registry — read it through here.
func (c *Client) ProviderName() string { return c.providerName }

func (c *Client) SetTestMode(enabled bool) { c.testMode = enabled }

// TestMode and Phase expose what was set on this client.
//
// They exist because a run now holds one client PER LAYER, and the thing that
// has to be verifiable is that every one of them received the run-wide
// settings — test mode, the debug logger, the phase tag. A feature that
// reached only the default layer's client would be off for sixteen others and
// show up as missing attribution, not as an error.
func (c *Client) TestMode() bool { return c.testMode }

// Phase returns the discovery phase this client's calls are attributed to.
func (c *Client) Phase() string { return c.currentPhase }

// DebugLoggerAttached reports whether a debug logger reached this client.
func (c *Client) DebugLoggerAttached() bool       { return c.debugLogger != nil }
func (c *Client) SetDebugLogger(dl *debug.Logger) { c.debugLogger = dl }

// SetReasoning enables or disables native reasoning (hidden chain-of-thought)
// for every LLM call this client makes. When true, requests carry
// ReasoningEffort=on; providers that don't wire reasoning ignore it, and Ollama
// enables native thinking only after confirming the model supports it. Default
// false = today. Set from the operator's "Enable reasoning" opt-in.
func (c *Client) SetReasoning(enabled bool) { c.reasoning = enabled }

// SetThinkingOff applies the layer's "thinking off" setting
// (gollm.ThinkingSwitchedOff on the layer's merged config): every request
// asks the model not to think. It takes precedence over SetReasoning.
func (c *Client) SetThinkingOff(off bool) { c.thinkingOff = off }

// ThinkingOff reports whether the layer switched thinking off.
func (c *Client) ThinkingOff() bool { return c.thinkingOff }

type minimalThinkingKey struct{}

// WithMinimalThinking marks ctx so every LLM call made under it asks the
// model for as little thinking as it allows (ReasoningEffortOff).
//
// For small mechanical calls — fixing a column name in a failed query,
// re-emitting an answer as valid JSON — where a model that thinks by default
// otherwise reasons for minutes: on Qwen 3.8 27B, 48 SQL fixes took 2 h 43 m
// of an 8 h 52 m discovery run. A model with no way to stop thinking gets its
// lowest effort; a model that does not think is unaffected.
func WithMinimalThinking(ctx context.Context) context.Context {
	return context.WithValue(ctx, minimalThinkingKey{}, true)
}

func minimalThinking(ctx context.Context) bool {
	v, _ := ctx.Value(minimalThinkingKey{}).(bool)
	return v
}

// SetContextWindowObserver registers a callback invoked with (model, window)
// whenever a context-overflow 400 reveals the model's true context window.
// Nil (the default) disables self-calibration for callers that don't need it.
func (c *Client) SetContextWindowObserver(fn func(model string, window int)) {
	c.contextWindowObserver = fn
}

// maybeLearnWindow notifies the context-window observer when err reveals the
// model's true context window. Safe to call on any error (no-op when the error
// carries no window or no observer is set).
func (c *Client) maybeLearnWindow(model string, err error) {
	if c.contextWindowObserver == nil {
		return
	}
	if learned := windowFromContextLengthError(err); learned > 0 {
		c.contextWindowObserver(model, learned)
	}
}
func (c *Client) SetStep(step int)      { c.currentStep = step }
func (c *Client) SetPhase(phase string) { c.currentPhase = phase }

// promptCaptureSeq numbers test-mode prompt captures for the whole process.
//
// Per-client it would collide: every LLM layer has its own Client, each would
// start at 1, and the capture filename's other component is a
// seconds-resolution timestamp — so two layers calling within the same second
// overwrote each other's capture. A process-wide counter also makes the
// numbering the run's real call order, which is what someone reading a
// directory of captures wants.
var promptCaptureSeq atomic.Int64

func (c *Client) savePrompt(messages []gollm.Message, systemPrompt string) {
	seq := promptCaptureSeq.Add(1)
	promptDir := "test-prompts"
	if err := os.MkdirAll(promptDir, 0750); err != nil {
		logger.WithField("error", err).Debug("failed to create prompt dir")
		return
	}

	timestamp := time.Now().Format("20060102-150405")
	// The phase names which layer's client wrote this, so a seventeen-layer
	// run's captures can be read without opening them.
	filename := fmt.Sprintf("%03d-%s-prompt.txt", seq, timestamp)
	if phase := promptCaptureTag(c.currentPhase); phase != "" {
		filename = fmt.Sprintf("%03d-%s-%s-prompt.txt", seq, timestamp, phase)
	}

	var content string
	content += fmt.Sprintf("=== PROMPT #%d ===\n", seq)
	if systemPrompt != "" {
		content += "SYSTEM:\n" + systemPrompt + "\n---\n"
	}
	for i, msg := range messages {
		content += fmt.Sprintf("[Message %d - %s]\n%s\n", i+1, msg.Role, msg.Content)
	}

	if err := os.WriteFile(filepath.Join(promptDir, filename), []byte(content), 0600); err != nil {
		logger.WithField("error", err).Debug("failed to write prompt file")
	}
}

// promptCaptureTag reduces a phase tag to something safe in a filename.
// Phase tags are internal constants ([a-z_]), so this only has to refuse a
// surprise rather than sanitise hostile input.
func promptCaptureTag(phase string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(phase)) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '_' || r == '-':
			b.WriteByte('-')
		}
	}
	return b.String()
}
