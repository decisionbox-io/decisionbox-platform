package llm

import (
	"context"
	"net/http"
	"strings"
)

// CallAttribution says who and what an LLM call is for: the person it is
// spent on, the product feature that made it, and the question, run or bot
// it belongs to. It rides on the request context from where the work starts
// (an Ask turn, a bot's run, a discovery run) down to the provider, which
// passes it on only to the DecisionBox AI gateway — see
// SetCallAttributionHeaders.
//
// It is attribution, not authorization: nothing grants or refuses access on
// it. The gateway records it on the call's usage row, which is what lets a
// call's cost be charged to a person and split exactly between the features
// that share a model layer.
type CallAttribution struct {
	// Subject is the auth subject of the person the call is spent on: the
	// person who asked, or the owner of the bot that made the call. Empty
	// for work no person started (a discovery run, a schedule).
	Subject string
	// Feature is the product feature that made the call (Feature*).
	Feature string
	// Ref identifies the unit of work: "turn:<id>", "run:<id>", "bot:<id>".
	Ref string
}

// Features a call can be attributed to.
const (
	// FeatureAsk — answering a question the person asked.
	FeatureAsk = "ask"
	// FeatureAskAssist — help around Ask that the person did not ask for:
	// suggested questions, completions while typing. Kept apart from
	// FeatureAsk because the person does not decide when it runs, so it
	// can be left out of what counts against their own allowance.
	FeatureAskAssist = "ask_assist"
	// FeatureBot — a person's bot at work, for that person.
	FeatureBot = "bot"
	// FeatureDiscovery — a discovery run.
	FeatureDiscovery = "discovery"
)

// The request headers the attribution travels in to the DecisionBox AI
// gateway.
const (
	HeaderCallSubject = "X-DecisionBox-Subject"
	HeaderCallFeature = "X-DecisionBox-Feature"
	HeaderCallRef     = "X-DecisionBox-Ref"
)

// DecisionBoxAIKeyPrefix is the prefix of every DecisionBox AI gateway API
// key. A request authenticated with such a key is going to the DecisionBox AI
// gateway, and that is the only place attribution is sent.
const DecisionBoxAIKeyPrefix = "dbx-live-"

// maxAttributionValueLen bounds each attribution value sent on the wire. The
// values are ids, never prose; anything longer is not one of ours.
const maxAttributionValueLen = 256

type callAttributionKey struct{}

// WithCallAttribution returns a context carrying a, replacing any attribution
// already on ctx. Use it where a unit of work starts and the caller knows
// whom it is for.
func WithCallAttribution(ctx context.Context, a CallAttribution) context.Context {
	return context.WithValue(ctx, callAttributionKey{}, a)
}

// DefaultCallAttribution returns a context carrying a only when ctx carries
// no attribution yet. Use it in shared plumbing that knows a fallback (the
// agent's run id) but must not override what the work's starter said.
func DefaultCallAttribution(ctx context.Context, a CallAttribution) context.Context {
	if _, ok := CallAttributionFrom(ctx); ok {
		return ctx
	}
	return WithCallAttribution(ctx, a)
}

// CallAttributionFrom returns the attribution carried by ctx, if any.
func CallAttributionFrom(ctx context.Context) (CallAttribution, bool) {
	if ctx == nil {
		return CallAttribution{}, false
	}
	a, ok := ctx.Value(callAttributionKey{}).(CallAttribution)
	return a, ok
}

// SetCallAttributionHeaders writes the attribution on ctx into h — but only
// when apiKey is a DecisionBox AI gateway key. A self-hosted deployment
// pointing the same provider at a third-party API with that API's own key
// sends exactly what it sent before. Values that are not plain single-line
// ids are left out rather than sent mangled.
//
// The key decides, not the URL. A deployment that points a DecisionBox AI
// key at some other endpoint is already sending that endpoint the key
// itself, the credential that matters; the ids next to it add nothing worth
// a second guard.
func SetCallAttributionHeaders(ctx context.Context, h http.Header, apiKey string) {
	if !strings.HasPrefix(apiKey, DecisionBoxAIKeyPrefix) {
		return
	}
	a, ok := CallAttributionFrom(ctx)
	if !ok {
		return
	}
	for header, v := range map[string]string{
		HeaderCallSubject: a.Subject,
		HeaderCallFeature: a.Feature,
		HeaderCallRef:     a.Ref,
	} {
		if attributionValueOK(v) {
			h.Set(header, v)
		}
	}
}

// attributionValueOK reports whether v can travel as a header value: present,
// bounded, and printable ASCII with no spaces at the ends.
func attributionValueOK(v string) bool {
	if v == "" || len(v) > maxAttributionValueLen || strings.TrimSpace(v) != v {
		return false
	}
	for i := 0; i < len(v); i++ {
		if c := v[i]; c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}
