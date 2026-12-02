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
	}, cfg.Refuter, true, true, true)

	if got.ProviderID != "bedrock-reasoning" || got.Provider != "bedrock" || got.Model != "us.anthropic.claude-opus-5-5" {
		t.Errorf("entry/provider/model = %q/%q/%q, want the refuter layer's own", got.ProviderID, got.Provider, got.Model)
	}
	if !got.Ran || !got.Reasoning || !got.BudgetResolved {
		t.Errorf("ran=%v reasoning=%v budget_resolved=%v, want all true", got.Ran, got.Reasoning, got.BudgetResolved)
	}
	// The budget a reader needs to tell a truncation's cause: on a
	// 128K-output model the envelope binds, and the forced final floors on
	// the reserve.
	if got.TokenCap != 20000 || got.MaxOutputTokens != 5000 || got.MinOutputTokens != 3000 {
		t.Errorf("budget = cap:%d max:%d min:%d, want 20000/5000/3000",
			got.TokenCap, got.MaxOutputTokens, got.MinOutputTokens)
	}
	if got.OutputBoundBy != "envelope" {
		t.Errorf("output_bound_by = %q, want envelope — the model's cap is far above the share", got.OutputBoundBy)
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
	}, cfg.Verifier, true, false, true)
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

// The reported reasoning setting is the one the client was given, which a
// shared client makes a decision about both halves rather than one.
func TestReplayLayerReportReportsTheEffectiveReasoning(t *testing.T) {
	cfg := resolvedConfig(t, 0)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "openai", Model: "an-alias"}, cfg.Verifier, true, true, true)
	if !got.Reasoning {
		t.Error("a layer whose client was set to reason must say so")
	}
	if got.OutputBoundBy != "operator" {
		t.Errorf("output_bound_by = %q, want operator — an unresolvable model cap falls back", got.OutputBoundBy)
	}
}

// A half this invocation did not exercise still reports its budget, so two
// invocations remain comparable — but it must not claim to have run, and a
// budget that was never resolved from a model must not read as one that was.
func TestReplayLayerReportMarksAHalfThatDidNotRun(t *testing.T) {
	cfg := resolvedConfig(t, 128000)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "bedrock", Model: "m"}, cfg.Refuter, false, false, false)
	if got.Ran {
		t.Error("ran must be false for a half that was never built")
	}
	if got.BudgetResolved {
		t.Error("budget_resolved must be false when the model cap was never looked up")
	}
	if got.MaxOutputTokens == 0 {
		t.Error("the resolved budget is still reported for a half that did not run")
	}
}

// The report is read as JSON by whoever asked for --out, so the keys are part
// of its contract — and the values have to belong to the layer they are filed
// under. A key-presence check would pass a report that filed the verifier's
// metadata under both layers, which is the exact failure the single `llm`
// field used to have.
func TestMVPReportRoundTripsEachLayerSeparately(t *testing.T) {
	in := MVPReport{
		ProjectID:   "p",
		DiscoveryID: "d",
		VerifierLayer: LayerReport{
			ProviderID: "entry-v", Provider: "bedrock", Model: "verifier-model",
			Ran: true, Reasoning: true, BudgetResolved: true,
			TokenCap: 30000, MaxOutputTokens: 7500, MinOutputTokens: 4000,
			MaxRounds: 8, OutputBoundBy: "envelope",
		},
		RefuterLayer: LayerReport{
			ProviderID: "entry-r", Provider: "vertex-ai", EndpointID: "ep-9",
			Ran: false, Reasoning: false, BudgetResolved: false,
			TokenCap: 20000, MaxOutputTokens: 3000, MinOutputTokens: 3000,
			MaxRounds: 6, OutputBoundBy: "operator",
		},
	}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(b), `"llm"`) {
		t.Errorf(`report JSON still carries the legacy "llm" key: %s`, b)
	}

	var out MVPReport
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out.VerifierLayer != in.VerifierLayer {
		t.Errorf("verifier_layer round-tripped as %+v, want %+v", out.VerifierLayer, in.VerifierLayer)
	}
	if out.RefuterLayer != in.RefuterLayer {
		t.Errorf("refuter_layer round-tripped as %+v, want %+v", out.RefuterLayer, in.RefuterLayer)
	}
	// And the two are genuinely distinct in the wire form, so a report that
	// filed one layer's values under both keys would fail here.
	if out.VerifierLayer == out.RefuterLayer {
		t.Error("both layers decoded to the same value; the fixture no longer distinguishes them")
	}
	if out.RefuterLayer.Model != "" {
		t.Errorf("an endpoint-backed layer reported model %q; it names none", out.RefuterLayer.Model)
	}
	if out.VerifierLayer.EndpointID != "" {
		t.Errorf("a model-named layer reported endpoint_id %q", out.VerifierLayer.EndpointID)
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
