package verifier

import (
	"testing"
)

// A thinking model's reasoning is output, so a thinking mode gets a larger
// envelope, a larger per-round ceiling and a verdict floor with room for the
// thinking. A mode whose model answers directly keeps exactly what it had.
func TestApplyThinkingEnlargesOnlyThinkingModes(t *testing.T) {
	plain := DefaultConfig()
	plain.ApplyModelOutputCaps(262144, 262144)

	cfg := DefaultConfig()
	cfg.ApplyThinking(true, false)
	cfg.ApplyModelOutputCaps(262144, 262144)

	if want := plain.Verifier.TokenCap * thinkingEnvelopeFactor; cfg.Verifier.TokenCap != want {
		t.Errorf("thinking verifier envelope = %d, want %d", cfg.Verifier.TokenCap, want)
	}
	if cfg.Verifier.MaxOutputTokens <= plain.Verifier.MaxOutputTokens {
		t.Errorf("thinking verifier ceiling = %d, want above the direct-answer %d", cfg.Verifier.MaxOutputTokens, plain.Verifier.MaxOutputTokens)
	}
	if cfg.Verifier.MinOutputTokens != thinkingVerdictFloor {
		t.Errorf("thinking verifier verdict floor = %d, want %d", cfg.Verifier.MinOutputTokens, thinkingVerdictFloor)
	}
	if !cfg.Verifier.Thinking {
		t.Error("verifier must be marked thinking")
	}

	if cfg.Refuter != plain.Refuter {
		t.Errorf("a direct-answer refuter must be unchanged: got %+v, want %+v", cfg.Refuter, plain.Refuter)
	}
}

// The verdict floor never exceeds the ceiling: a thinking model with a small
// output cap is not asked for more than it accepts.
func TestThinkingVerdictFloorBoundedByCeiling(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ApplyThinking(true, true)
	cfg.ApplyModelOutputCaps(8192, 8192)
	for name, m := range map[string]ModeConfig{"verifier": cfg.Verifier, "refuter": cfg.Refuter} {
		if m.MaxOutputTokens != 8192 {
			t.Errorf("%s ceiling = %d, want the model's 8192", name, m.MaxOutputTokens)
		}
		if m.MinOutputTokens != 8192 {
			t.Errorf("%s verdict floor = %d, want it bounded by the 8192 ceiling", name, m.MinOutputTokens)
		}
	}
}

// An envelope the deployment set is the deployment's decision.
func TestApplyThinkingLeavesAPinnedEnvelope(t *testing.T) {
	t.Setenv(EnvRefuterTokenCap, "25000")
	cfg, _ := LoadConfigFromEnv()
	cfg.ApplyThinking(true, true)
	if cfg.Refuter.TokenCap != 25000 {
		t.Errorf("pinned refuter envelope = %d, want 25000 untouched", cfg.Refuter.TokenCap)
	}
	if want := DefaultConfig().Verifier.TokenCap * thinkingEnvelopeFactor; cfg.Verifier.TokenCap != want {
		t.Errorf("unpinned verifier envelope = %d, want %d", cfg.Verifier.TokenCap, want)
	}
}

// The envelope still holds the verdict floor plus room for evidence rounds:
// a thinking floor that ate the envelope would send every document to its
// forced final with nothing gathered.
func TestThinkingEnvelopeLeavesRoomForEvidenceRounds(t *testing.T) {
	cfg := DefaultConfig()
	cfg.ApplyThinking(true, true)
	cfg.ApplyModelOutputCaps(262144, 262144)
	for name, m := range map[string]ModeConfig{"verifier": cfg.Verifier, "refuter": cfg.Refuter} {
		if m.TokenCap-m.MinOutputTokens < 3*m.MinOutputTokens {
			t.Errorf("%s envelope %d leaves too little beside its %d verdict floor", name, m.TokenCap, m.MinOutputTokens)
		}
	}
}
