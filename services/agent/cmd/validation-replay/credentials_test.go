package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gosecrets "github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
	"go.mongodb.org/mongo-driver/bson"
)

// The replay judges with the project's own LLM, so it needs the project's
// API key the way the agent gets it. Without it every call to an API-key
// provider (LiteLLM, OpenAI-compatible hosts) failed with 401.
func TestReplayProviderConfigCarriesTheCredential(t *testing.T) {
	project := &ProjectDoc{}
	project.LLM.Provider = "litellm"
	project.LLM.Model = "some/model"
	project.LLM.Config = map[string]string{"base_url": "https://example.test/v1/openai"}

	spec, err := project.llmLayerConfig().SpecUnchecked(llmlayer.LayerValidationVerifier)
	if err != nil {
		t.Fatalf("resolve the verifier layer: %v", err)
	}
	cfg := llmlayer.ProviderConfig(spec, llmlayer.Credential{Value: "sk-test"}, llmlayer.BuildOptions{})
	if cfg["credentials_json"] != "sk-test" {
		t.Errorf("credentials_json = %q, want the resolved key", cfg["credentials_json"])
	}
	if cfg["base_url"] != "https://example.test/v1/openai" || cfg["model"] != "some/model" {
		t.Errorf("project settings lost: %v", cfg)
	}
	// An ambient-auth provider must not be handed an empty string that looks
	// like a key — the option that governs it is the caller's choice, so pin
	// the one the replay would use.
	empty := llmlayer.ProviderConfig(spec, llmlayer.Credential{}, llmlayer.BuildOptions{OmitEmptyCredential: true})
	if _, set := empty["credentials_json"]; set {
		t.Error("no credential resolved: the key must be absent, not empty")
	}
}

// The replay must resolve the SAME per-layer target the run did, which means
// its narrow project document has to decode the per-layer fields. A missing
// bson tag here would silently replay on the project's analysis model.
func TestReplayDecodesThePerLayerConfiguration(t *testing.T) {
	raw := bson.M{
		"llm": bson.M{"provider": "bedrock", "model": "opus"},
		"llm_providers": bson.A{
			bson.M{"id": "default", "provider": "bedrock"},
			bson.M{"id": "cheap", "provider": "litellm", "config": bson.M{"base_url": "http://cheap"}},
		},
		"layer_models": bson.M{
			"default":            bson.M{"provider_id": "default", "model": "opus"},
			"validation_refuter": bson.M{"provider_id": "cheap", "model": "haiku"},
		},
		"llm_config_version":   llmlayer.ConfigVersion,
		"reasoning_enabled":    true,
		"prompt_cache_enabled": false,
	}
	data, err := bson.Marshal(raw)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var doc ProjectDoc
	if err := bson.Unmarshal(data, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	cfg := doc.llmLayerConfig()
	if !cfg.Configured() {
		t.Error("llm_config_version did not decode")
	}
	ver, err := cfg.Spec(llmlayer.LayerValidationVerifier)
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}
	ref, err := cfg.Spec(llmlayer.LayerValidationRefuter)
	if err != nil {
		t.Fatalf("refuter: %v", err)
	}
	if ver.Model != "opus" || ver.Provider != "bedrock" {
		t.Errorf("verifier resolved to %s/%s, want bedrock/opus", ver.Provider, ver.Model)
	}
	if ref.Model != "haiku" || ref.Provider != "litellm" {
		t.Errorf("refuter resolved to %s/%s, want litellm/haiku — the replay would otherwise judge with the wrong model", ref.Provider, ref.Model)
	}
	if ref.Target() == ver.Target() {
		t.Error("the two layers must be distinct targets so the replay opens a client for each")
	}
	if !ver.Reasoning {
		t.Error("reasoning_enabled did not reach the layer")
	}
	// Caching has always been opt-out, and the project field can turn it off
	// over a legacy "true". A replay that cached when the run did not would
	// not be reproducing the run.
	if ver.PromptCache {
		t.Error("prompt_cache_enabled=false did not reach the layer")
	}
}

// The agent reads secrets from whichever store SECRET_PROVIDER names; the
// replay links the same stores, so a cloud-stored key resolves too.
func TestSecretProvidersRegistered(t *testing.T) {
	got := gosecrets.RegisteredProviders()
	for _, want := range []string{"aws", "azure", "gcp"} {
		if !slices.Contains(got, want) {
			t.Errorf("secret provider %q not linked into the replay (registered: %v)", want, got)
		}
	}
}

type stubProvider struct{ err error }

func (s stubProvider) Chat(context.Context, gollm.ChatRequest) (*gollm.ChatResponse, error) {
	if s.err != nil {
		return nil, s.err
	}
	return &gollm.ChatResponse{Content: "{}"}, nil // no usage reported, as some proxies do
}
func (stubProvider) Validate(context.Context) error { return nil }

// A replay whose every LLM call failed produced no verdicts, only
// "unverifiable" placeholders; it must not pass. A successful call counts
// even when the upstream reports no token usage.
func TestCountingProvider(t *testing.T) {
	failing := &countingProvider{Provider: stubProvider{err: errors.New("401 missing API key")}}
	_, _ = failing.Chat(context.Background(), gollm.ChatRequest{})
	_, _ = failing.Chat(context.Background(), gollm.ChatRequest{})
	if !failing.everyCallFailed() {
		t.Error("two failed calls: want everyCallFailed")
	}
	working := &countingProvider{Provider: stubProvider{}}
	_, _ = working.Chat(context.Background(), gollm.ChatRequest{})
	if working.everyCallFailed() {
		t.Error("a successful call without usage counts as success")
	}
	if (&countingProvider{Provider: stubProvider{}}).everyCallFailed() {
		t.Error("no calls made: not a failure")
	}
}

// Two validation layers on one connection that differ only by reasoning
// need two CLIENTS, because the client is what carries the setting.
//
// Target deliberately excludes reasoning — it is requested per call and
// does not change the connection — so sharing on Target alone made the
// refuter send the verifier's reasoning setting, and a replay that does not
// reproduce the run's requests is worse than no replay.
func TestSameReplayClientSeparatesLayersThatDifferOnlyByReasoning(t *testing.T) {
	base := llmlayer.LayerSpec{
		ProviderID: llmlayer.DefaultProviderID, Provider: "bedrock", Model: "opus",
		Config: map[string]string{"region": "us-east-1"},
	}
	thinking := base
	thinking.Reasoning = true

	if sameReplayClient(base, thinking) {
		t.Error("two layers with different reasoning settings shared one client")
	}
	// The connection itself is still shared: same target.
	if base.Target() != thinking.Target() {
		t.Error("reasoning changed the connection identity; it is a per-request setting")
	}
	// And identical layers still share, so an unmixed project opens one.
	same := base
	if !sameReplayClient(base, same) {
		t.Error("two identical layers were split into two clients")
	}
}

// Building a provider reads a credential and opens a connection, so a layer
// whose client is never called must not be built: a broken refuter override
// used to abort a verifier-only replay, and — until this pair was derived
// together — missing VERIFIER credentials aborted `--mode=refute` with a
// perfectly good refuter configured.
func TestReplayLayers_OnlyTheLayersThatWillBeCalled(t *testing.T) {
	for _, tc := range []struct {
		mode           string
		refuterEnabled bool
		verifier       bool
		refuter        bool
	}{
		{"both", true, true, true},
		{"both", false, true, false},
		{"verify", true, true, false},
		{"verify", false, true, false},
		{"refute", true, false, true},
		// Nothing to run: the report says so rather than the replay dying
		// on a credential for a layer it would never have called.
		{"refute", false, false, false},
	} {
		t.Run(fmt.Sprintf("%s/refuter=%v", tc.mode, tc.refuterEnabled), func(t *testing.T) {
			v, r := replayLayers(tc.mode, tc.refuterEnabled)
			if v != tc.verifier || r != tc.refuter {
				t.Errorf("replayLayers(%q, %v) = (%v, %v), want (%v, %v)",
					tc.mode, tc.refuterEnabled, v, r, tc.verifier, tc.refuter)
			}
		})
	}
}

// reportingProvider answers the live model-info probe, as a LiteLLM gateway
// or Ollama does.
type reportingProvider struct {
	stubProvider
	out       int
	reasoning bool
	err       error
}

func (p reportingProvider) ResolveModelInfo(context.Context, string) (gollm.ModelCapabilities, error) {
	if p.err != nil {
		return gollm.ModelCapabilities{}, p.err
	}
	return gollm.ModelCapabilities{MaxOutputTokens: p.out, Reasoning: p.reasoning}, nil
}

// Production resolves each validation half's ceiling from the model that half
// runs on — preferring what the ENDPOINT reports over the catalogue, then
// clamping by the layer's own override — and only then applies the deployment
// value. A replay that resolved it differently is not reproducing the run: an
// uncatalogued gateway model announcing 1024 made production ask for 1024
// while the replay asked for the validation default, and the replay returned
// a rejection, or `unverifiable`, for a verdict production had produced.
//
// Asserted through the same composition production uses
// (replayModelOutputCap -> Config.ApplyModelOutputCaps) rather than against
// the cap alone, because the final budget is what the run actually sends.
func TestReplayOutputBudget_FollowsWhatTheEndpointReports(t *testing.T) {
	// Uncatalogued, so the catalogue ceiling cannot lower anything.
	spec := llmlayer.LayerSpec{
		ProviderID: llmlayer.DefaultProviderID, Provider: "litellm",
		Model:  "some-gateway-only-model",
		Config: map[string]string{"base_url": "https://gw/v1"},
	}
	// The deployment value the replay starts from, as LoadConfigFromEnv would
	// leave it when VALIDATION_VERIFIER_MAX_OUTPUT is set.
	budget := func(p *countingProvider, sp llmlayer.LayerSpec, configured int) int {
		cfg := verifier.DefaultConfig()
		cfg.Verifier.MaxOutputTokens = configured
		cap, _, _ := replayModelCaps(context.Background(), p, sp)
		cfg.ApplyModelOutputCaps(cap, 0)
		return cfg.Verifier.MaxOutputTokens
	}

	t.Run("the endpoint's lower ceiling wins", func(t *testing.T) {
		p := &countingProvider{Provider: reportingProvider{out: 1024}}
		if got := budget(p, spec, 4000); got != 1024 {
			t.Errorf("budget = %d, want the 1024 the endpoint reports — production asks for that", got)
		}
	})

	t.Run("a higher one does not raise the configured budget", func(t *testing.T) {
		p := &countingProvider{Provider: reportingProvider{out: 32000}}
		if got := budget(p, spec, 4000); got != 4000 {
			t.Errorf("budget = %d, want the configured 4000 — the endpoint accepting more is not a reason to ask for more", got)
		}
	})

	t.Run("an operator override still lowers it", func(t *testing.T) {
		capped := spec
		capped.Config = map[string]string{"base_url": "https://gw/v1", "max_output_tokens": "2048"}
		p := &countingProvider{Provider: reportingProvider{out: 32000}}
		if got := budget(p, capped, 4000); got != 2048 {
			t.Errorf("budget = %d, want the operator's 2048", got)
		}
	})

	t.Run("with no deployment value the model's cap is used, not a fallback", func(t *testing.T) {
		// The regression this guards: with the env overrides unset the
		// deployment value is zero, and a replay that passed zero through
		// ended up on the hard-coded fallback — asking for 4,000 where
		// production asked for the 1,024 the endpoint announced.
		p := &countingProvider{Provider: reportingProvider{out: 1024}}
		if got := budget(p, spec, 0); got != 1024 {
			t.Errorf("budget = %d, want the endpoint's 1024", got)
		}
	})

	t.Run("a provider that cannot say leaves the ceiling alone", func(t *testing.T) {
		p := &countingProvider{Provider: stubProvider{}}
		if got := budget(p, spec, 4000); got != 4000 {
			t.Errorf("budget = %d, want the configured 4000", got)
		}
	})
}

// The replay must reproduce production's reasoning decision too, not just its
// token budget. Production widens a layer's reasoning from live metadata, so
// an uncatalogued gateway alias reporting reasoning makes production request
// an effort even with the project toggle off — and a replay that did not
// would send a different request than the run it is reproducing.
func TestReplayModelCaps_CarriesLiveReasoning(t *testing.T) {
	spec := llmlayer.LayerSpec{
		ProviderID: llmlayer.DefaultProviderID, Provider: "litellm",
		Model:  "some-gateway-only-model",
		Config: map[string]string{"base_url": "https://gw/v1"},
	}

	t.Run("a reporting endpoint's reasoning flag is carried", func(t *testing.T) {
		p := &countingProvider{Provider: reportingProvider{out: 64000, reasoning: true}}
		if _, reasoning, _ := replayModelCaps(context.Background(), p, spec); !reasoning {
			t.Error("live reasoning was not carried through")
		}
	})

	t.Run("an endpoint that cannot say reports nothing", func(t *testing.T) {
		p := &countingProvider{Provider: stubProvider{}}
		if _, reasoning, _ := replayModelCaps(context.Background(), p, spec); reasoning {
			t.Error("reasoning claimed for a provider that cannot answer")
		}
	})
}

// The catalog cap must be the starting point, clamped by the override — the
// order production uses. LayerSpec.OutputCeiling prefers the override, which
// would have the replay ask for more than production: an 8,000 override on a
// model whose catalogue cap is 4,096 made the replay request 8,000 and
// collect a rejection for a run that succeeded.
func TestReplayModelCaps_ClampsTheOverrideToTheCatalogue(t *testing.T) {
	// A catalogued Bedrock model whose output cap is below the override.
	spec := llmlayer.LayerSpec{
		ProviderID: llmlayer.DefaultProviderID, Provider: "bedrock",
		Model:  "mistral.mistral-large-2407-v1:0",
		Config: map[string]string{"max_output_tokens": "8000"},
	}
	// GetMaxOutputTokens answers with a provider- or package-level fallback
	// for a model it has never heard of, so a positive result does not mean
	// the fixture is catalogued — the premise has to be checked against the
	// catalog entry itself, and a missing fixture is a failure rather than a
	// skip.
	meta, ok := gollm.GetProviderMeta(spec.Provider)
	if !ok {
		t.Fatalf("premise: provider %q is not registered", spec.Provider)
	}
	entry, found := meta.FindModel(spec.Model)
	if !found || entry.MaxOutputTokens <= 0 {
		t.Fatalf("premise: %q has no catalogued output cap; pick a fixture that does", spec.Model)
	}
	catalogCap := entry.MaxOutputTokens
	if catalogCap >= 8000 {
		t.Fatalf("premise: %q's cap is %d, which the 8000 override does not exceed; pick a smaller fixture", spec.Model, catalogCap)
	}
	// No live metadata (Bedrock does not report any), so the catalogue answers.
	p := &countingProvider{Provider: stubProvider{}}
	got, _, source := replayModelCaps(context.Background(), p, spec)
	if got != catalogCap {
		t.Errorf("cap = %d, want the catalogue's %d — production would not ask for the 8000 override", got, catalogCap)
	}
	// The override did not lower this one (it is higher than the catalogue),
	// so the catalogue is what set it and must be what is reported.
	if source != capSourceCatalog {
		t.Errorf("source = %q, want %q", source, capSourceCatalog)
	}
}

// Where a cap came from is reported, not assumed. A guess from the registry's
// generic default and a figure the endpoint actually stated are different
// facts, and an operator reading a ceiling needs to know which one they have —
// so this asserts the source out of replayModelCaps itself. The report tests
// pass the string in, which would pass even if this function returned
// `catalog` for everything.
func TestReplayModelCaps_ReportsWhereTheCapCameFrom(t *testing.T) {
	const catalogued = "mistral.mistral-large-2407-v1:0"
	// Checked against the catalog ENTRY, not GetMaxOutputTokens, which
	// answers with a fallback for a model it has never heard of — so a
	// positive result proves nothing about the fixture. Same reason the
	// clamp test above does it this way, and the repository's guide
	// disallows skipping a unit test regardless.
	meta, ok := gollm.GetProviderMeta("bedrock")
	if !ok {
		t.Fatal("premise: the bedrock provider is not registered")
	}
	entry, found := meta.FindModel(catalogued)
	if !found || entry.MaxOutputTokens <= 0 {
		t.Fatalf("premise: %q has no catalogued output cap; pick a fixture that does", catalogued)
	}
	catalogCap := entry.MaxOutputTokens

	t.Run("a live reading wins and is named", func(t *testing.T) {
		p := &countingProvider{Provider: reportingProvider{out: 9999}}
		got, _, source := replayModelCaps(context.Background(), p,
			llmlayer.LayerSpec{Provider: "bedrock", Model: catalogued})
		if got != 9999 || source != capSourceLive {
			t.Errorf("cap/source = %d/%q, want 9999/%q", got, source, capSourceLive)
		}
	})

	t.Run("the catalogue answers when the endpoint cannot", func(t *testing.T) {
		p := &countingProvider{Provider: stubProvider{}}
		got, _, source := replayModelCaps(context.Background(), p,
			llmlayer.LayerSpec{Provider: "bedrock", Model: catalogued})
		if got != catalogCap || source != capSourceCatalog {
			t.Errorf("cap/source = %d/%q, want %d/%q", got, source, catalogCap, capSourceCatalog)
		}
	})

	t.Run("an uncatalogued model is a generic guess, and says so", func(t *testing.T) {
		p := &countingProvider{Provider: stubProvider{}}
		got, _, source := replayModelCaps(context.Background(), p,
			llmlayer.LayerSpec{Provider: "bedrock", Model: "nobody-catalogued-this-alias"})
		if source != capSourceGenericDefault {
			t.Errorf("source = %q for an uncatalogued model, want %q (cap was %d)", source, capSourceGenericDefault, got)
		}
	})

	t.Run("an override that lowers the cap is what binds", func(t *testing.T) {
		p := &countingProvider{Provider: reportingProvider{out: 9999}}
		got, _, source := replayModelCaps(context.Background(), p, llmlayer.LayerSpec{
			Provider: "bedrock", Model: catalogued,
			Config: map[string]string{"max_output_tokens": "1024"},
		})
		if got != 1024 || source != capSourceLayerOverride {
			t.Errorf("cap/source = %d/%q, want 1024/%q", got, source, capSourceLayerOverride)
		}
	})
}
