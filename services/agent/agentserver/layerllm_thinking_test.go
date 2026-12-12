package agentserver

import (
	"context"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
)

// "Thinking off" on a layer row reaches that layer's client, a layer with no
// row takes the default row's choice, and a layer with its own row that does
// not set it keeps the model default. It is requested per call, so it must
// not split one connection into two.
func TestThinkingOffReachesTheClientWithoutSplittingTheConnection(t *testing.T) {
	p := singleModelProject()
	def := p.LayerModels[llmlayer.DefaultLayer]
	cfg := map[string]string{}
	for k, v := range def.Config {
		cfg[k] = v
	}
	cfg[gollm.ThinkingKey] = gollm.ThinkingOffValue
	def.Config = cfg
	p.LayerModels[llmlayer.DefaultLayer] = def

	// An override on the same connection that repeats everything but thinking.
	own := map[string]string{}
	for k, v := range def.Config {
		if k != gollm.ThinkingKey {
			own[k] = v
		}
	}
	p.LayerModels[llmlayer.LayerAnalysis] = llmlayer.LayerModel{ProviderID: llmlayer.DefaultProviderID, Model: def.Model, Config: own}

	c := &counters{}
	set, err := buildLayerSet(context.Background(), layerSetInput{
		project: p, projectID: "p1",
		layers: []string{llmlayer.LayerExploration, llmlayer.LayerAnalysis},
		deps:   c.deps(),
	})
	if err != nil {
		t.Fatalf("buildLayerSet: %v", err)
	}
	if !set.For(llmlayer.LayerExploration).Client.ThinkingOff() {
		t.Error("a layer without its own row must take the default row's thinking off")
	}
	if set.For(llmlayer.LayerAnalysis).Client.ThinkingOff() {
		t.Error("a row that does not set thinking must keep the model default")
	}
	if c.providerBuilds != 1 {
		t.Errorf("built %d providers for one connection, want 1", c.providerBuilds)
	}
}
