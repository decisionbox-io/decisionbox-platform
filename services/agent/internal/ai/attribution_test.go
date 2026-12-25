package ai

import (
	"context"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// attributionProvider records the call attribution each Chat call carries.
type attributionProvider struct {
	seen []gollm.CallAttribution
}

func (p *attributionProvider) Chat(ctx context.Context, _ gollm.ChatRequest) (*gollm.ChatResponse, error) {
	a, _ := gollm.CallAttributionFrom(ctx)
	p.seen = append(p.seen, a)
	return &gollm.ChatResponse{Content: "ok", StopReason: "end_turn"}, nil
}

func (p *attributionProvider) Validate(context.Context) error { return nil }

// A run's calls are attributed to the run; a call whose starter already said
// whom it is for (an Ask turn) keeps that; a client with no run sends none.
func TestClient_CallAttribution(t *testing.T) {
	prov := &attributionProvider{}
	c, err := New(prov, "test-model")
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if _, err := c.Chat(context.Background(), "hi", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got := prov.seen[0]; got != (gollm.CallAttribution{}) {
		t.Errorf("no run: attribution = %+v, want none", got)
	}

	c.SetProvenance("p1", "r1", "openai")
	if _, err := c.Chat(context.Background(), "hi", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got, want := prov.seen[1], (gollm.CallAttribution{Feature: gollm.FeatureDiscovery, Ref: "run:r1"}); got != want {
		t.Errorf("run: attribution = %+v, want %+v", got, want)
	}

	asked := gollm.CallAttribution{Subject: "user-1", Feature: gollm.FeatureAsk, Ref: "turn:t1"}
	if _, err := c.Chat(gollm.WithCallAttribution(context.Background(), asked), "hi", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got := prov.seen[2]; got != asked {
		t.Errorf("ask turn: attribution = %+v, want the turn's %+v", got, asked)
	}
}
