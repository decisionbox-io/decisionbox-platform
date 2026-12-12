package discovery

import (
	"testing"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
)

// validationLayers puts the verifier and the refuter on the given models, both
// with a large output cap so the cap is not what sizes them.
func validationLayers(verifierModel, refuterModel string) *fakeLayerSet {
	deflt := layerLLM(llmlayer.DefaultLayer, llmlayer.DefaultProviderID, "litellm", "some-gateway-alias", 262144, 262144)
	return &fakeLayerSet{
		byLayer: map[string]*ai.LayerLLM{
			llmlayer.DefaultLayer:            deflt,
			llmlayer.LayerValidationVerifier: layerLLM(llmlayer.LayerValidationVerifier, "v", "litellm", verifierModel, 262144, 262144),
			llmlayer.LayerValidationRefuter:  layerLLM(llmlayer.LayerValidationRefuter, "r", "litellm", refuterModel, 262144, 262144),
		},
		fallback: deflt,
	}
}

// Each half is sized for the model it runs on: a thinking verifier gets the
// larger envelope and the verdict floor, while a refuter on a model that
// answers directly keeps the plain budget.
func TestSizeValidationBudgets_SizesEachHalfForItsOwnModel(t *testing.T) {
	o := &Orchestrator{
		layers:        validationLayers("deepinfra/Qwen/Qwen3.8-27B", "some-gateway-alias"),
		validationCfg: verifier.DefaultConfig(),
	}
	o.sizeValidationBudgets()

	plain := verifier.DefaultConfig()
	plain.ApplyModelOutputCaps(262144, 262144)

	v, r := o.validationCfg.Verifier, o.validationCfg.Refuter
	if !v.Thinking {
		t.Error("the verifier runs on a thinking model and must be sized for it")
	}
	if v.TokenCap <= plain.Verifier.TokenCap {
		t.Errorf("thinking verifier envelope = %d, want above the direct-answer %d", v.TokenCap, plain.Verifier.TokenCap)
	}
	if v.MaxOutputTokens <= plain.Verifier.MaxOutputTokens {
		t.Errorf("thinking verifier ceiling = %d, want above the direct-answer %d", v.MaxOutputTokens, plain.Verifier.MaxOutputTokens)
	}
	if r != plain.Refuter {
		t.Errorf("a refuter on a direct-answer model must keep the plain budget: got %+v, want %+v", r, plain.Refuter)
	}
}

// A refuter that will not run is not sized, whatever its model.
func TestSizeValidationBudgets_SkipsADisabledRefuter(t *testing.T) {
	cfg := verifier.DefaultConfig()
	cfg.RefuterEnabled = false
	o := &Orchestrator{
		layers:        validationLayers("some-gateway-alias", "deepinfra/Qwen/Qwen3.8-27B"),
		validationCfg: cfg,
	}
	o.sizeValidationBudgets()

	if r := o.validationCfg.Refuter; r.Thinking || r.TokenCap != verifier.DefaultConfig().Refuter.TokenCap {
		t.Errorf("a disabled refuter must be left as loaded: got %+v", r)
	}
	if o.validationCfg.Verifier.Thinking {
		t.Error("the verifier runs on a direct-answer model and must not be sized for thinking")
	}
}
