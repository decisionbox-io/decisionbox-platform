package openai

import (
	"context"
	"net/http"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// A chat call to the DecisionBox AI gateway carries who and what it is for;
// the same call with any other key carries nothing extra.
func TestChat_CallAttributionOnlyToTheGateway(t *testing.T) {
	var got http.Header
	server := mockOpenAIServer(t, func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		defaultHandler(t)(w, r)
	})
	defer server.Close()

	ctx := gollm.WithCallAttribution(context.Background(),
		gollm.CallAttribution{Subject: "user-1", Feature: gollm.FeatureAsk, Ref: "turn:t1"})
	req := gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "hello"}}}

	gateway := NewOpenAIProvider(gollm.DecisionBoxAIKeyPrefix+"abc", "decisionbox-ask-model", server.URL, 0)
	if _, err := gateway.Chat(ctx, req); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got.Get(gollm.HeaderCallSubject) != "user-1" || got.Get(gollm.HeaderCallFeature) != gollm.FeatureAsk ||
		got.Get(gollm.HeaderCallRef) != "turn:t1" {
		t.Errorf("gateway call headers = %v, want the attribution", got)
	}

	thirdParty := NewOpenAIProvider("sk-proj-abc", "gpt-4o", server.URL, 0)
	if _, err := thirdParty.Chat(ctx, req); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	for _, h := range []string{gollm.HeaderCallSubject, gollm.HeaderCallFeature, gollm.HeaderCallRef} {
		if v := got.Get(h); v != "" {
			t.Errorf("third-party call sent %s = %q", h, v)
		}
	}
}
