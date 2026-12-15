package main

import (
	"encoding/json"
	"strings"
	"testing"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
)

// resolvedConfig is the budget a run resolves for a given model cap, built
// from DefaultConfig rather than LoadConfigFromEnv so that a deployment's own
// VALIDATION_* settings — which are present in any shell where someone
// debugs a real project — cannot move these fixtures. With
// VALIDATION_REFUTER_TOKEN_CAP=40000 the envelope share is 10,000 and every
// number below changes.
func resolvedConfig(t *testing.T, modelCap int) verifier.Config {
	t.Helper()
	cfg := verifier.DefaultConfig()
	cfg.ApplyModelOutputCaps(modelCap, modelCap)
	return cfg
}

// A project whose validation halves run on different entries from its legacy
// `llm` pair is the normal case since per-layer models, and it is exactly the
// case the old single `llm` field misreported.
func TestReplayLayerReportNamesTheHalfThatRan(t *testing.T) {
	cfg := resolvedConfig(t, 128000)

	got := replayLayerReport(llmlayer.LayerSpec{
		Layer:      llmlayer.LayerValidationRefuter,
		ProviderID: "bedrock-reasoning",
		Provider:   "bedrock",
		Model:      "us.anthropic.claude-opus-5-5",
		Reasoning:  true,
	}, cfg.Refuter, true, true, false, capSourceCatalog)

	if got.ProviderID != "bedrock-reasoning" || got.Provider != "bedrock" || got.Model != "us.anthropic.claude-opus-5-5" {
		t.Errorf("entry/provider/model = %q/%q/%q, want the refuter layer's own", got.ProviderID, got.Provider, got.Model)
	}
	if !got.Ran || got.ClientReasoningOptIn == nil || !*got.ClientReasoningOptIn {
		t.Errorf("ran=%v client_reasoning_opt_in=%v, want both true", got.Ran, got.ClientReasoningOptIn)
	}
	if got.OutputCapSource != capSourceCatalog {
		t.Errorf("output_cap_source = %q, want %q", got.OutputCapSource, capSourceCatalog)
	}
	// The budget a reader needs to tell a truncation's cause: on a
	// 128K-output model the envelope binds, and the forced final floors on
	// the reserve.
	if got.TokenCap != 20000 || got.MaxOutputTokens != 5000 || got.MinOutputTokens != 3000 {
		t.Errorf("budget = cap:%d max:%d min:%d, want 20000/5000/3000",
			got.TokenCap, got.MaxOutputTokens, got.MinOutputTokens)
	}
	if got.ConfiguredOutputBoundBy != "envelope" {
		t.Errorf("configured_output_bound_by = %q, want envelope — the model's cap is far above the share", got.ConfiguredOutputBoundBy)
	}
	if got.EndpointID != "" {
		t.Errorf("endpoint_id = %q, want empty for a model-named layer", got.EndpointID)
	}
}

// An endpoint-backed layer names no model, because the deployed endpoint
// selects it. Two such layers would otherwise serialise identically.
func TestReplayLayerReportIdentifiesAnEndpoint(t *testing.T) {
	cfg := resolvedConfig(t, 0)
	got := replayLayerReport(llmlayer.LayerSpec{
		ProviderID: "vertex-b",
		Provider:   "vertex-ai",
		Config:     map[string]string{llmlayer.EndpointIDConfigKey: " 4815162342 ", "base_url": "https://private"},
	}, cfg.Verifier, true, false, false, capSourceGenericDefault)
	if got.EndpointID != "4815162342" {
		t.Errorf("endpoint_id = %q, want the trimmed endpoint id", got.EndpointID)
	}
	if got.ProviderID != "vertex-b" {
		t.Errorf("provider_id = %q, want the entry that tells two endpoints apart", got.ProviderID)
	}
	// The rest of the connection config carries credentials and base URLs
	// and must not ride along.
	if _, err := json.Marshal(got); err != nil {
		t.Fatalf("marshal: %v", err)
	}
	b, _ := json.Marshal(got)
	if strings.Contains(string(b), "https://private") {
		t.Errorf("the connection config leaked into the report: %s", b)
	}
}

// The reported opt-in is the one the client was given, which a shared client
// makes a decision about both halves rather than one. The field is named for
// the opt-in and not for "reasoning" because false does not mean the provider
// did none: an empty effort on the Anthropic wire resolves to the deployment
// default.
func TestReplayLayerReportReportsTheEffectiveOptIn(t *testing.T) {
	cfg := resolvedConfig(t, 0)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "openai", Model: "an-alias"}, cfg.Verifier, true, true, false, capSourceNone)
	if got.ClientReasoningOptIn == nil || !*got.ClientReasoningOptIn {
		t.Error("a layer whose client was set to reason must say so")
	}
	if got.ConfiguredOutputBoundBy != "fallback" {
		t.Errorf("configured_output_bound_by = %q, want fallback — nothing resolvable and no operator value", got.ConfiguredOutputBoundBy)
	}
	if got.OutputCapSource != capSourceNone {
		t.Errorf("output_cap_source = %q, want %q", got.OutputCapSource, capSourceNone)
	}
}

// A half this invocation did not exercise still reports its budget, so two
// invocations remain comparable — but it must not claim to have run, and a
// budget that was never resolved from a model must not read as one that was.
func TestReplayLayerReportMarksAHalfThatDidNotRun(t *testing.T) {
	cfg := resolvedConfig(t, 128000)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "bedrock", Model: "m"}, cfg.Refuter, false, false, false, capSourceNone)
	if got.Ran {
		t.Error("ran must be false for a half that was never built")
	}
	if got.OutputCapSource != capSourceNone {
		t.Errorf("output_cap_source = %q; a half that was never looked up must say so", got.OutputCapSource)
	}
	if got.MaxOutputTokens == 0 {
		t.Error("the resolved budget is still reported for a half that did not run")
	}
	// There was no client to ask, so the report must not claim a request was
	// made — in either direction. The field is absent, not false.
	if got.ClientReasoningOptIn != nil {
		t.Errorf("client_reasoning_opt_in = %v for a half with no client; want absent", *got.ClientReasoningOptIn)
	}
	b, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(b), "client_reasoning_opt_in") {
		t.Errorf("the key is on the wire for a half that never ran: %s", b)
	}
}

// `endpoint_id` is reported only where the provider dispatches on it. The API
// accepts the key on any entry, so a stray one on an OpenAI or LiteLLM layer
// would otherwise have the report claim a deployed endpoint served calls it
// never saw.
func TestReplayLayerReportOnlyNamesARoutedEndpoint(t *testing.T) {
	cfg := resolvedConfig(t, 0)
	cfgMap := map[string]string{llmlayer.EndpointIDConfigKey: "ep-1"}
	if got := replayLayerReport(llmlayer.LayerSpec{Provider: "vertex-ai", Config: cfgMap}, cfg.Verifier, true, false, false, capSourceCatalog); got.EndpointID != "ep-1" {
		t.Errorf("vertex-ai endpoint_id = %q, want ep-1 — it routes on it", got.EndpointID)
	}
	for _, provider := range []string{"openai", "litellm", "bedrock", "claude"} {
		got := replayLayerReport(llmlayer.LayerSpec{Provider: provider, Model: "m", Config: cfgMap}, cfg.Verifier, true, false, false, capSourceCatalog)
		if got.EndpointID != "" {
			t.Errorf("%s reported endpoint_id %q; it dispatches to its base URL and never reads the key", provider, got.EndpointID)
		}
	}
}

// A blank model is legitimate for an endpoint-backed layer and a
// misconfiguration anywhere else — and the two look identical in the report
// unless it says which. The flag states the configuration, not what the
// provider then does with it: OpenAI falls back to its own default while
// LiteLLM and Bedrock reject the call, so naming a consequence would name the
// wrong one for most providers.
func TestReplayLayerReportFlagsAnUnconfiguredModel(t *testing.T) {
	cfg := resolvedConfig(t, 0)
	endpointCfg := map[string]string{llmlayer.EndpointIDConfigKey: "ep-1"}

	// Endpoint-backed on a provider that routes on it: the endpoint selects
	// the model, so a blank one is expected and not flagged.
	vertex := replayLayerReport(llmlayer.LayerSpec{Provider: "vertex-ai", Config: endpointCfg}, cfg.Verifier, true, false, false, capSourceCatalog)
	if vertex.ModelNotConfigured {
		t.Error("an endpoint-backed layer's blank model is the endpoint's choice, and correct")
	}
	// Same stray key on providers that ignore it: nobody named a model, and
	// the flag says exactly that whatever each provider does next.
	for _, provider := range []string{"openai", "litellm", "bedrock"} {
		got := replayLayerReport(llmlayer.LayerSpec{Provider: provider, Config: endpointCfg}, cfg.Verifier, true, false, false, capSourceGenericDefault)
		if !got.ModelNotConfigured {
			t.Errorf("%s: a blank model on a provider that ignores endpoint_id must be flagged", provider)
		}
	}
	// A named model is never flagged.
	named := replayLayerReport(llmlayer.LayerSpec{Provider: "openai", Model: "gpt-4o"}, cfg.Verifier, true, false, false, capSourceCatalog)
	if named.ModelNotConfigured {
		t.Error("a layer that named its model must not be flagged")
	}
}

// A ceiling nobody configured is not an operator override. outputConstraintFor
// answers `operator` for the fallback too — right for the remedy message,
// where that knob is what would replace it, wrong for a field claiming to say
// what SET the ceiling.
func TestReplayLayerReportDistinguishesTheFallback(t *testing.T) {
	// Nothing resolvable and no override: the documented fallback applies,
	// and ceiling == reserve is its signature.
	cfg := resolvedConfig(t, 0)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "litellm", Model: "an-alias"}, cfg.Refuter, false, false, false, capSourceNone)
	if got.ConfiguredOutputBoundBy != "fallback" {
		t.Errorf("configured_output_bound_by = %q, want fallback — nobody configured 3,000", got.ConfiguredOutputBoundBy)
	}
	// An operator value that really was set still reports as the operator's.
	//
	// The envelope is pinned alongside it, deliberately: with a
	// VALIDATION_REFUTER_TOKEN_CAP of 3,200 in the shell, the quarter-share
	// correctly clips a configured 900 to 800 and the answer becomes
	// `envelope` — a true result for that configuration and a fixture that
	// moves with the environment. This is the same trap an earlier round
	// found in these tests; a test about one knob has to pin the others.
	t.Setenv("VALIDATION_REFUTER_MAX_OUTPUT", "900")
	t.Setenv("VALIDATION_REFUTER_TOKEN_CAP", "20000")
	opCfg, _ := verifier.LoadConfigFromEnv()
	operatorSet := opCfg.Refuter.MaxOutputTokens > 0
	if !operatorSet {
		t.Fatal("premise: the env value should have reached the config")
	}
	opCfg.ApplyModelOutputCaps(0, 0)
	op := replayLayerReport(llmlayer.LayerSpec{Provider: "litellm", Model: "an-alias"}, opCfg.Refuter, true, false, operatorSet, capSourceNone)
	if op.ConfiguredOutputBoundBy != "operator" {
		t.Errorf("configured_output_bound_by = %q for a configured 900, want operator", op.ConfiguredOutputBoundBy)
	}
}

// Two halves on one client share its reasoning setting, so either probe
// opting in opts both in — and two probes of the same target can disagree
// when one times out, which is exactly when a per-half answer would have the
// report contradict the request that went out.
func TestEffectiveOptInsMergeOnASharedClient(t *testing.T) {
	plain := llmlayer.LayerSpec{Provider: "bedrock", Model: "m"}
	opted := llmlayer.LayerSpec{Provider: "bedrock", Model: "m", Reasoning: true}

	// The case that matters: one probe answered, the other did not, one
	// client. Both halves reasoned, so both must say so.
	v, r := effectiveOptIns(plain, plain, true, false, true)
	if !v || !r {
		t.Errorf("shared client with one probe reporting: got verifier=%v refuter=%v, want both true", v, r)
	}
	v, r = effectiveOptIns(plain, plain, false, true, true)
	if !v || !r {
		t.Errorf("shared client, the other probe reporting: got verifier=%v refuter=%v, want both true", v, r)
	}
	// Separate clients keep their own answers.
	if v, r = effectiveOptIns(plain, plain, true, false, false); !v || r {
		t.Errorf("separate clients: got verifier=%v refuter=%v, want true/false", v, r)
	}
	// The layer's own setting still counts, with or without a probe.
	if v, r = effectiveOptIns(opted, plain, false, false, false); !v || r {
		t.Errorf("layer setting: got verifier=%v refuter=%v, want true/false", v, r)
	}
	// And nothing anywhere stays nothing.
	if v, r = effectiveOptIns(plain, plain, false, false, true); v || r {
		t.Errorf("no setting and no probe: got verifier=%v refuter=%v, want both false", v, r)
	}
}

// A layer override below the model's cap is what binds, so it is what the
// report must name — not the catalogue of a model that would have allowed
// more.
func TestReplayLayerReportAttributesALayerOverride(t *testing.T) {
	cfg := resolvedConfig(t, 2048)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "bedrock", Model: "m"}, cfg.Refuter, true, false, false, capSourceLayerOverride)
	if got.OutputCapSource != capSourceLayerOverride {
		t.Errorf("output_cap_source = %q, want %q", got.OutputCapSource, capSourceLayerOverride)
	}
	if got.ConfiguredOutputBoundBy != "model" {
		t.Errorf("configured_output_bound_by = %q; the clamped cap is still what bounded the ceiling", got.ConfiguredOutputBoundBy)
	}
}

// catalogedModel is what separates a cap from a guess, so it must not call a
// generic default a catalog answer.
func TestCatalogedModel(t *testing.T) {
	if !catalogedModel("bedrock", "us.anthropic.claude-opus-5-5") {
		t.Error("a model with its own catalog entry must report as catalogued")
	}
	if catalogedModel("bedrock", "some-alias-nobody-catalogued") {
		t.Error("an uncatalogued model must not borrow the provider's default as its own cap")
	}
	if catalogedModel("a-provider-that-is-not-registered", "m") {
		t.Error("an unregistered provider cannot have catalogued anything")
	}
}

// The report is read as JSON by whoever asked for --out, so the keys are part
// of its contract — and the values have to belong to the layer they are filed
// under.
//
// Asserted against the LITERAL keys, decoded into a map, deliberately.
// Round-tripping through MVPReport cannot catch a layer mix-up: swapping the
// two struct tags makes marshal and unmarshal apply the same swap and undo
// the error, so the test would pass while every reader of the file saw the
// refuter's model under `verifier_layer`. This is the external behaviour.
func TestMVPReportFilesEachLayerUnderItsOwnKey(t *testing.T) {
	in := MVPReport{
		ProjectID:   "p",
		DiscoveryID: "d",
		VerifierLayer: LayerReport{
			ProviderID: "entry-v", Provider: "bedrock", Model: "verifier-model",
			Ran: true, ClientReasoningOptIn: boolPtr(true), OutputCapSource: capSourceCatalog,
			TokenCap: 30000, MaxOutputTokens: 7500, MinOutputTokens: 4000,
			MaxRounds: 8, ConfiguredOutputBoundBy: "envelope",
		},
		RefuterLayer: LayerReport{
			ProviderID: "entry-r", Provider: "vertex-ai", EndpointID: "ep-9",
			Ran: false, OutputCapSource: capSourceNone,
			TokenCap: 20000, MaxOutputTokens: 3000, MinOutputTokens: 3000,
			MaxRounds: 6, ConfiguredOutputBoundBy: "operator",
		},
	}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(b), `"llm"`) {
		t.Errorf(`report JSON still carries the legacy "llm" key: %s`, b)
	}

	var top map[string]json.RawMessage
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("unmarshal into a map: %v", err)
	}
	wire := map[string]map[string]any{}
	for _, key := range []string{"verifier_layer", "refuter_layer"} {
		raw, ok := top[key]
		if !ok {
			t.Fatalf("report JSON has no %q key: %s", key, b)
		}
		layer := map[string]any{}
		if err := json.Unmarshal(raw, &layer); err != nil {
			t.Fatalf("unmarshal %s: %v", key, err)
		}
		wire[key] = layer
	}
	for key, want := range map[string]struct{ entry, model, endpoint, bound, capSrc string }{
		"verifier_layer": {"entry-v", "verifier-model", "", "envelope", capSourceCatalog},
		"refuter_layer":  {"entry-r", "", "ep-9", "operator", capSourceNone},
	} {
		got, ok := wire[key]
		if !ok {
			t.Fatalf("report JSON has no %q key: %s", key, b)
		}
		if got["provider_id"] != want.entry {
			t.Errorf("%s.provider_id = %v, want %q", key, got["provider_id"], want.entry)
		}
		if want.model == "" {
			if _, present := got["model"]; present {
				t.Errorf("%s carries model %v; an endpoint-backed layer names none", key, got["model"])
			}
		} else if got["model"] != want.model {
			t.Errorf("%s.model = %v, want %q", key, got["model"], want.model)
		}
		if want.endpoint == "" {
			if _, present := got["endpoint_id"]; present {
				t.Errorf("%s carries endpoint_id %v for a model-named layer", key, got["endpoint_id"])
			}
		} else if got["endpoint_id"] != want.endpoint {
			t.Errorf("%s.endpoint_id = %v, want %q", key, got["endpoint_id"], want.endpoint)
		}
		if got["configured_output_bound_by"] != want.bound {
			t.Errorf("%s.configured_output_bound_by = %v, want %q", key, got["configured_output_bound_by"], want.bound)
		}
		if got["output_cap_source"] != want.capSrc {
			t.Errorf("%s.output_cap_source = %v, want %q", key, got["output_cap_source"], want.capSrc)
		}
	}
	// A half that never ran carries no opt-in key at all.
	if _, present := wire["refuter_layer"]["client_reasoning_opt_in"]; present {
		t.Error("refuter_layer carries client_reasoning_opt_in for a half that never ran")
	}
	// The old field names must be gone from the wire, not merely renamed in Go:
	// a reader following the previous shape would silently see nothing.
	for _, gone := range []string{"reasoning", "budget_resolved", "output_bound_by"} {
		if _, present := wire["verifier_layer"][gone]; present {
			t.Errorf("verifier_layer still carries the old key %q", gone)
		}
	}
}

// validReplayMode is the gate that stops a typo producing a report of a
// replay that never happened.
func TestValidReplayMode(t *testing.T) {
	for _, ok := range []string{"verify", "refute", "both"} {
		if !validReplayMode(ok) {
			t.Errorf("validReplayMode(%q) = false, want true", ok)
		}
	}
	for _, bad := range []string{"verfiy", "", "BOTH", "verify,refute", "all"} {
		if validReplayMode(bad) {
			t.Errorf("validReplayMode(%q) = true; a typo must be rejected before clients are built", bad)
		}
	}
}

// boolPtr is the fixture helper for the optional opt-in field.
func boolPtr(b bool) *bool { return &b }
