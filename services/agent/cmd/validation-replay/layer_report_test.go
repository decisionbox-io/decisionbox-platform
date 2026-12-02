package main

import (
	"encoding/json"
	"strings"
	"testing"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
)

// A project whose validation halves run on different entries from its legacy
// `llm` pair is the normal case since per-layer models, and it is exactly the
// case the old single `llm` field misreported.
func TestReplayLayerReportNamesTheHalfThatRan(t *testing.T) {
	cfg, _ := verifier.LoadConfigFromEnv()
	cfg.ApplyModelOutputCaps(128000, 128000)

	got := replayLayerReport(llmlayer.LayerSpec{
		Layer:     llmlayer.LayerValidationRefuter,
		Provider:  "bedrock",
		Model:     "us.anthropic.claude-opus-5-5",
		Reasoning: true,
	}, cfg.Refuter, true, false)

	if got.Provider != "bedrock" || got.Model != "us.anthropic.claude-opus-5-5" {
		t.Errorf("provider/model = %q/%q, want the refuter layer's own", got.Provider, got.Model)
	}
	if !got.Ran || !got.Reasoning {
		t.Errorf("ran=%v reasoning=%v, want both true", got.Ran, got.Reasoning)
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
}

// Live detection widens reasoning exactly as buildLayerSet applies it: a
// gateway alias the catalog cannot see still reports what it did.
func TestReplayLayerReportHonoursLiveReasoning(t *testing.T) {
	cfg, _ := verifier.LoadConfigFromEnv()
	cfg.ApplyModelOutputCaps(0, 0)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "openai", Model: "an-alias"}, cfg.Verifier, true, true)
	if !got.Reasoning {
		t.Error("a layer whose live probe reported reasoning must say so")
	}
	if got.OutputBoundBy != "operator" {
		t.Errorf("output_bound_by = %q, want operator — an unresolvable model cap falls back", got.OutputBoundBy)
	}
}

// A half this invocation did not exercise still reports its budget, so two
// invocations remain comparable, but must not claim to have run.
func TestReplayLayerReportMarksAHalfThatDidNotRun(t *testing.T) {
	cfg, _ := verifier.LoadConfigFromEnv()
	cfg.ApplyModelOutputCaps(128000, 128000)
	got := replayLayerReport(llmlayer.LayerSpec{Provider: "bedrock", Model: "m"}, cfg.Refuter, false, false)
	if got.Ran {
		t.Error("ran must be false for a half that was never built")
	}
	if got.MaxOutputTokens == 0 {
		t.Error("the resolved budget is still reported for a half that did not run")
	}
}

// The report is read as JSON by whoever asked for --out, so the keys are part
// of its contract, and the legacy single `llm` key must be gone rather than
// left beside the truth.
func TestMVPReportCarriesBothLayersAndNotTheLegacyKey(t *testing.T) {
	b, err := json.Marshal(MVPReport{ProjectID: "p", DiscoveryID: "d"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	s := string(b)
	for _, want := range []string{`"verifier_layer"`, `"refuter_layer"`, `"output_bound_by"`, `"min_output_tokens"`} {
		if !strings.Contains(s, want) {
			t.Errorf("report JSON is missing %s: %s", want, s)
		}
	}
	if strings.Contains(s, `"llm"`) {
		t.Errorf(`report JSON still carries the legacy "llm" key: %s`, s)
	}
}
