package llm

import (
	"context"
	"net/http"
	"strings"
	"testing"
)

const gatewayKey = DecisionBoxAIKeyPrefix + "0123456789abcdef"

func TestCallAttribution_RoundTrip(t *testing.T) {
	if _, ok := CallAttributionFrom(context.Background()); ok {
		t.Fatal("an empty context must carry no attribution")
	}
	a := CallAttribution{Subject: "user-1", Feature: FeatureAsk, Ref: "turn:t1"}
	got, ok := CallAttributionFrom(WithCallAttribution(context.Background(), a))
	if !ok || got != a {
		t.Fatalf("got %+v ok=%v, want %+v", got, ok, a)
	}
}

// The starter of a unit of work names whom it is for; shared plumbing only
// fills the gap when nobody did.
func TestDefaultCallAttribution_DoesNotOverrideTheStarter(t *testing.T) {
	asked := CallAttribution{Subject: "user-1", Feature: FeatureAsk, Ref: "turn:t1"}
	ctx := DefaultCallAttribution(WithCallAttribution(context.Background(), asked),
		CallAttribution{Feature: FeatureDiscovery, Ref: "run:r1"})
	if got, _ := CallAttributionFrom(ctx); got != asked {
		t.Errorf("got %+v, want the starter's %+v", got, asked)
	}

	run := CallAttribution{Feature: FeatureDiscovery, Ref: "run:r1"}
	if got, _ := CallAttributionFrom(DefaultCallAttribution(context.Background(), run)); got != run {
		t.Errorf("got %+v, want the default %+v", got, run)
	}
}

func TestSetCallAttributionHeaders_OnlyToTheGateway(t *testing.T) {
	ctx := WithCallAttribution(context.Background(),
		CallAttribution{Subject: "user-1", Feature: FeatureBot, Ref: "bot:b1"})

	h := http.Header{}
	SetCallAttributionHeaders(ctx, h, gatewayKey)
	if h.Get(HeaderCallSubject) != "user-1" || h.Get(HeaderCallFeature) != FeatureBot || h.Get(HeaderCallRef) != "bot:b1" {
		t.Errorf("gateway key: headers = %v, want all three set", h)
	}

	// Any other credential — a third-party API key, an empty key — gets
	// nothing: who a call is for never leaves for anyone but the gateway.
	for _, key := range []string{"sk-proj-abc", "", "dbx-test-abc", " " + gatewayKey} {
		h := http.Header{}
		SetCallAttributionHeaders(ctx, h, key)
		if len(h) != 0 {
			t.Errorf("key %q: headers = %v, want none", key, h)
		}
	}
}

func TestSetCallAttributionHeaders_NoAttributionNoHeaders(t *testing.T) {
	h := http.Header{}
	SetCallAttributionHeaders(context.Background(), h, gatewayKey)
	if len(h) != 0 {
		t.Errorf("headers = %v, want none", h)
	}
}

// Values that are not plain single-line ids are left out, one by one, rather
// than sent mangled; the rest of the attribution still goes.
func TestSetCallAttributionHeaders_DropsValuesThatAreNotIDs(t *testing.T) {
	for name, bad := range map[string]string{
		"newline":       "user-1\r\nX-Injected: yes",
		"non-ascii":     "üser",
		"padded":        " user-1",
		"too long":      strings.Repeat("a", maxAttributionValueLen+1),
		"control char":  "user\x00",
		"empty subject": "",
	} {
		t.Run(name, func(t *testing.T) {
			ctx := WithCallAttribution(context.Background(),
				CallAttribution{Subject: bad, Feature: FeatureAsk, Ref: "turn:t1"})
			h := http.Header{}
			SetCallAttributionHeaders(ctx, h, gatewayKey)
			if len(h.Values(HeaderCallSubject)) > 0 {
				t.Errorf("subject %q was sent", bad)
			}
			if h.Get(HeaderCallFeature) != FeatureAsk || h.Get(HeaderCallRef) != "turn:t1" {
				t.Errorf("the valid values must still be sent, got %v", h)
			}
		})
	}
	// At the bound is fine.
	ok := strings.Repeat("a", maxAttributionValueLen)
	h := http.Header{}
	SetCallAttributionHeaders(WithCallAttribution(context.Background(), CallAttribution{Subject: ok}), h, gatewayKey)
	if h.Get(HeaderCallSubject) != ok {
		t.Error("a value at the length bound must be sent")
	}
}
