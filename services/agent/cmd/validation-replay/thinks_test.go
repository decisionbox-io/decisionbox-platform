package main

import (
	"testing"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
)

// The replay must size validation for thinking by the same rule production
// uses, or it reproduces a different run.
func TestReplayThinks(t *testing.T) {
	cases := []struct {
		name string
		spec llmlayer.LayerSpec
		live bool
		want bool
	}{
		{"reasoning setting on", llmlayer.LayerSpec{Provider: "litellm", Model: "some-gateway-alias", Reasoning: true}, false, true},
		{"upstream reported reasoning", llmlayer.LayerSpec{Provider: "litellm", Model: "some-gateway-alias"}, true, true},
		{"qwen 3 thinks by default", llmlayer.LayerSpec{Provider: "litellm", Model: "deepinfra/Qwen/Qwen3.8-27B"}, false, true},
		{"nothing says it thinks", llmlayer.LayerSpec{Provider: "litellm", Model: "some-gateway-alias"}, false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := replayThinks(c.spec, c.live); got != c.want {
				t.Errorf("replayThinks() = %v, want %v", got, c.want)
			}
		})
	}
}
