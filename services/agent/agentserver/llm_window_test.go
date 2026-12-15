package agentserver

import (
	"context"
	"errors"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// fakeResolverProvider implements gollm.Provider + gollm.ModelInfoResolver so
// the resolver's live-detection branch can be exercised deterministically.
type fakeResolverProvider struct {
	caps gollm.ModelCapabilities
	err  error
}

func (f *fakeResolverProvider) Chat(context.Context, gollm.ChatRequest) (*gollm.ChatResponse, error) {
	return nil, errors.New("not used")
}
func (f *fakeResolverProvider) Validate(context.Context) error { return nil }
func (f *fakeResolverProvider) ResolveModelInfo(context.Context, string) (gollm.ModelCapabilities, error) {
	if f.err != nil {
		return gollm.ModelCapabilities{}, f.err
	}
	return f.caps, nil
}

// plainProvider implements only gollm.Provider (no live detection).
type plainProvider struct{}

func (plainProvider) Chat(context.Context, gollm.ChatRequest) (*gollm.ChatResponse, error) {
	return nil, errors.New("not used")
}
func (plainProvider) Validate(context.Context) error { return nil }

// The provider name is intentionally not a registered catalog provider, so the
// catalog/default rung resolves to the package defaults (128K input, 64K
// output) and the test is independent of which providers are imported.
const unregistered = "unregistered-test-provider"

func TestResolveModelBudget_OperatorOverrideWins(t *testing.T) {
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 262144, MaxOutputTokens: 16384}}
	cfg := gollm.ProviderConfig{gollm.MaxInputTokensKey: "202752"}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", cfg, 300000)
	if window != 202752 {
		t.Fatalf("operator override must win: window=%d, want 202752", window)
	}
}

func TestResolveModelBudget_PersistedBeatsLive(t *testing.T) {
	// Persisted wins when it does not exceed the current live-detected window.
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 262144}}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", nil, 200000)
	if window != 200000 {
		t.Fatalf("persisted (≤ live) must be used: window=%d, want 200000", window)
	}
}

func TestResolveModelBudget_StalePersistedCappedByLive(t *testing.T) {
	// A stale large calibration (128K learned before num_ctx was lowered) must
	// be capped by the current, smaller live-detected window (Ollama num_ctx=8K),
	// or budgeting would exceed what Chat actually sends.
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 8192}}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", nil, 131072)
	if window != 8192 {
		t.Fatalf("stale persisted must be capped by live: window=%d, want 8192", window)
	}
}

func TestResolveModelBudget_StaleOverrideCappedByLive(t *testing.T) {
	// A stale/prefilled operator override larger than the current live-detected
	// window is capped by live — the endpoint won't accept more than it reports,
	// and this is what prevents a once-prefilled window from freezing after the
	// gateway lowers it.
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 8192}}
	cfg := gollm.ProviderConfig{gollm.MaxInputTokensKey: "200000"}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", cfg, 0)
	if window != 8192 {
		t.Fatalf("stale override must be capped by live: window=%d, want 8192", window)
	}
}

func TestResolveModelBudget_OverrideUncappedWithoutLive(t *testing.T) {
	// With no live detection (e.g. Bedrock), the operator override stands — it is
	// the best signal available and may exceed the conservative default.
	window, _, _ := resolveModelBudget(context.Background(), plainProvider{}, unregistered, "m",
		gollm.ProviderConfig{gollm.MaxInputTokensKey: "200000"}, 0)
	if window != 200000 {
		t.Fatalf("override without live detection must stand: window=%d, want 200000", window)
	}
}

func TestResolveModelBudget_LiveBeatsCatalogDefault(t *testing.T) {
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 262144, MaxOutputTokens: 16384}}
	window, outCap, _ := resolveModelBudget(context.Background(), p, unregistered, "m", nil, 0)
	if window != 262144 {
		t.Fatalf("live must beat catalog/default: window=%d, want 262144", window)
	}
	if outCap != 16384 {
		t.Fatalf("live output cap should be used: outCap=%d, want 16384", outCap)
	}
}

func TestResolveModelBudget_FallsBackToDefault(t *testing.T) {
	// Plain provider (no live), no override, no persisted → catalog/default.
	window, outCap, _ := resolveModelBudget(context.Background(), plainProvider{}, unregistered, "m", nil, 0)
	if window != gollm.DefaultMaxInputTokens {
		t.Fatalf("expected default window %d, got %d", gollm.DefaultMaxInputTokens, window)
	}
	if outCap != gollm.DefaultMaxOutputTokens {
		t.Fatalf("expected default output %d, got %d", gollm.DefaultMaxOutputTokens, outCap)
	}
}

func TestResolveModelBudget_LiveErrorFallsThrough(t *testing.T) {
	p := &fakeResolverProvider{err: errors.New("gateway down")}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", nil, 0)
	if window != gollm.DefaultMaxInputTokens {
		t.Fatalf("live error must fall through to default: window=%d, want %d", window, gollm.DefaultMaxInputTokens)
	}
}

func TestResolveModelBudget_OutputOverrideCapsLive(t *testing.T) {
	// Live says 100000 output, operator caps at 32768 → 32768.
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxOutputTokens: 100000}}
	cfg := gollm.ProviderConfig{gollm.MaxOutputTokensKey: "32768"}
	_, outCap, _ := resolveModelBudget(context.Background(), p, unregistered, "m", cfg, 0)
	if outCap != 32768 {
		t.Fatalf("operator output override must cap live: outCap=%d, want 32768", outCap)
	}
}

// A gateway route annotated for an older, smaller Qwen deployment must not
// budget the run below the Qwen floor.
func TestResolveModelBudget_QwenLiveWindowRaisedToFloor(t *testing.T) {
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 32768, MaxOutputTokens: 8192}}
	window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "qwen3.5-27b", nil, 0)
	if window != gollm.QwenMinInputWindow {
		t.Fatalf("qwen live window must be raised to the floor: window=%d, want %d", window, gollm.QwenMinInputWindow)
	}
}

// The floor never overrides what describes the endpoint itself: the
// operator's number, or a window learned from a real overflow.
func TestResolveModelBudget_QwenFloorYieldsToOperatorAndCalibration(t *testing.T) {
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 32768}}
	cfg := gollm.ProviderConfig{gollm.MaxInputTokensKey: "65536"}
	if window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "qwen3.5-27b", cfg, 0); window != 65536 {
		t.Fatalf("operator override caps the floor: window=%d, want 65536", window)
	}
	if window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "qwen3.5-27b", nil, 40000); window != 40000 {
		t.Fatalf("persisted calibration caps the floor: window=%d, want 40000", window)
	}
	if window, _, _ := resolveModelBudget(context.Background(), plainProvider{}, unregistered, "qwen3.5-27b", gollm.ProviderConfig{gollm.MaxInputTokensKey: "32768"}, 0); window != 32768 {
		t.Fatalf("operator override stands: window=%d, want 32768", window)
	}
}

// Other models are unaffected.
func TestResolveModelBudget_NonQwenLiveWindowNotFloored(t *testing.T) {
	p := &fakeResolverProvider{caps: gollm.ModelCapabilities{MaxInputTokens: 32768}}
	if window, _, _ := resolveModelBudget(context.Background(), p, unregistered, "m", nil, 0); window != 32768 {
		t.Fatalf("non-qwen live window must stand: window=%d, want 32768", window)
	}
}
