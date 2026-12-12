package ai

import "testing"

// Thinks decides whether a layer's output budgets are sized for a model that
// spends them on thinking first. Any one of its three signals is enough.
func TestLayerLLM_Thinks(t *testing.T) {
	cases := []struct {
		name  string
		layer *LayerLLM
		want  bool
	}{
		{"nil layer", nil, false},
		{"reasoning setting on", &LayerLLM{Provider: "litellm", Model: "some-gateway-alias", Reasoning: true}, true},
		{"qwen 3 thinks by default on any route", &LayerLLM{Provider: "litellm", Model: "deepinfra/Qwen/Qwen3.8-27B"}, true},
		{"qwen 3 instruct does not", &LayerLLM{Provider: "litellm", Model: "Qwen/Qwen3-235B-A22B-Instruct-2507"}, false},
		{"plain model, setting off", &LayerLLM{Provider: "litellm", Model: "some-gateway-alias"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := c.layer.Thinks(); got != c.want {
				t.Errorf("Thinks() = %v, want %v", got, c.want)
			}
		})
	}
}
