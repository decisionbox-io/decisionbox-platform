package askserve

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

const (
	// routeClarifyThreshold — below this router confidence the turn asks a
	// clarifying question rather than guess a datasource.
	routeClarifyThreshold = 0.45
	// routeRetrievalTopK — candidate tables pulled from the cross-datasource
	// index to ground the routing decision.
	routeRetrievalTopK = 8
	// routeMaxOutputTokens bounds the router's reasoning output (one small JSON).
	// A router model that thinks gets llmlayer.ThinkingHeadroom on top: on
	// 512 alone, Gemini 4 Neon spent the whole budget thinking on a third of
	// its routes and returned no decision.
	routeMaxOutputTokens = 512
)

// routeDecision is the evidence-grounded router's structured verdict.
type routeDecision struct {
	Datasources []string `json:"datasources"`
	Reason      string   `json:"reason"`
	Confidence  float64  `json:"confidence"`
	Clarify     bool     `json:"clarify"`
	Question    string   `json:"question"`
	// ProjectLevel is set by the router when the question isn't about the
	// datasources' data at all — it targets the project's knowledge base
	// (documents/notes/policies) or asks to save/persist something. It only gates
	// the project-level-tool bypass; a genuine but ambiguous DATA question leaves it
	// false and still clarifies.
	ProjectLevel bool `json:"project_level"`
}

// route runs the datasource router for a multi-datasource turn. It grounds the
// decision in a cross-datasource semantic search (which datasources hold tables
// relevant to the question), asks the model to pick the datasource(s) the
// question needs, and then either:
//
//   - asks a clarifying question and finalizes the turn (returns true) when the
//     question is genuinely ambiguous or the router is not confident;
//   - pins the turn to a single confident datasource (fast path); or
//   - narrows the turn to the chosen datasources and records the decision,
//     letting the answering loop chain across them.
//
// A router error is non-fatal: the turn proceeds with the model choosing
// datasources organically (the Phase 2 behaviour).
func (r *runner) route(ctx context.Context, rt *ProjectRuntime, st *turnState) (terminated bool) {
	evidence := ""
	if rt.Schema != nil {
		if hits, err := rt.Schema.SearchAll(ctx, st.routingQuestion(), routeRetrievalTopK); err == nil {
			evidence = formatRouteEvidence(hits)
		}
	}

	// Record the ballot before asking. A router that errors, or one that never
	// picks a particular datasource, is only diagnosable against the set it was
	// offered — otherwise "the router ignored the analytics property" and "the
	// analytics property was correctly irrelevant" produce identical records.
	st.routeCandidates = datasourceIDs(st.routing.datasources)

	// Project-level tools (knowledge base; plugin tools on the native-tool path —
	// writes for a member+ caller, reads such as the conversation's attached
	// files) can answer WITHOUT a datasource. Tell the router they exist so
	// it can flag a non-data (knowledge / save) question rather than clarify.
	mutationsCallable := false
	if toolsSupported(rt) {
		st.offerTools(ctx, rt)
		mutationsCallable = len(mutationDefs(st.offered)) > 0
		// A read tool is offered (the conversation has attached files): the
		// question may be about the files rather than any datasource, which
		// the router cannot see. Leave the datasource choice to the model,
		// as when routing is off, rather than risk a clarification that ends
		// the turn before the files can be read.
		for _, mt := range st.offered {
			if mt.isRead() {
				return false
			}
		}
	}
	hasProjectLevel := rt.KnowledgeProvider != nil || mutationsCallable

	dec, err := r.decideRoute(ctx, st, evidence, hasProjectLevel)
	if err != nil {
		applog.WithError(err).WithField("turn_id", st.req.TurnID).Warn("ask-serve: router failed; letting the model choose datasources")
		return false
	}
	st.routeReason = strings.TrimSpace(dec.Reason)
	st.routeConfidence = dec.Confidence

	valid := filterKnownDatasources(rt, dec.Datasources)

	// Ambiguous / low-confidence / nothing chosen → clarify instead of guessing.
	if dec.Clarify || len(valid) == 0 || dec.Confidence < routeClarifyThreshold {
		// A question the router can map to NO datasource may be a project-level one —
		// a knowledge-base lookup ("what's our refund policy?") or a save ("save this
		// as a note") — that needs no warehouse. The router only sees datasources, so
		// when project-level tools are available, fall through and let the answering
		// loop offer them instead of dead-ending with a datasource clarification. (A
		// genuinely ambiguous DATA question — the router picked some datasources but
		// low-confidence — still clarifies here; the model can also clarify itself.)
		// Bypass the dead-end ONLY when the router itself flagged the question as
		// project-level (knowledge / save) AND such a tool is actually callable. A
		// genuinely ambiguous DATA question (project_level=false) still clarifies, so
		// the model isn't left to guess the wrong datasource.
		if len(valid) == 0 && dec.ProjectLevel && hasProjectLevel {
			return false
		}
		// The router named no datasource at all and did not ask to clarify: the
		// request needs no data (a poem, small talk). Asking "which datasource?"
		// would contradict that verdict, so the answering loop takes the turn and
		// declines it. Unknown ids filtered out above still clarify.
		if len(dec.Datasources) == 0 && !dec.Clarify && !dec.ProjectLevel && dec.Confidence >= routeClarifyThreshold {
			return false
		}
		q := strings.TrimSpace(dec.Question)
		if q == "" {
			q = routeDefaultClarify(st.routing.datasources)
		}
		st.routeClarify = true
		r.finalize(ctx, st, TurnFinal{
			Status:      commonmodels.AskTurnStatusDone,
			Disposition: commonmodels.AskTurnDispositionClarify,
			Answer:      q,
		})
		return true
	}

	// The router made a real decision — mark the turn routed so the chosen
	// datasource(s) are recorded in telemetry even on the single-datasource
	// pin path (which flips multi off).
	st.routing.routed = true
	st.routeChosen = valid

	chosen := datasourceInfosFor(rt, valid)
	if len(valid) == 1 {
		// Single-source question: pin it. Dialect + tenant scope are then
		// unambiguous and the model isn't offered a datasource choice.
		st.routing.pinned = valid[0]
		st.routing.primary = valid[0]
		st.routing.multi = false
		st.routing.datasources = chosen
		return false
	}
	// Cross-source: keep the turn multi but narrow the visible set to the routed
	// datasources; the loop chains across them.
	st.routing.datasources = chosen
	if !containsStr(valid, st.routing.primary) {
		st.routing.primary = valid[0]
	}
	return false
}

// decideRoute asks the model which datasource(s) the question needs, grounded in
// the datasource cards + the cross-datasource retrieval evidence.
func (r *runner) decideRoute(ctx context.Context, st *turnState, evidence string, hasProjectLevel bool) (routeDecision, error) {
	system := "You are a data-source router for a multi-warehouse analytics agent. " +
		"Given a QUESTION and the available DATASOURCES, decide which datasource(s) are needed to answer it. " +
		"Prefer the FEWEST datasources that can answer it; a question may need more than one (e.g. a value from one datasource filters a query on another). " +
		"If you genuinely cannot tell which datasource the question refers to, set clarify=true and give ONE short clarifying question. "
	if hasProjectLevel {
		// The project also has non-warehouse tools (a knowledge base of
		// documents/notes, and/or a way to save notes). Let the router hand those
		// questions off instead of clarifying about datasources.
		system += "This project ALSO has non-data tools: a knowledge base (documents/notes/policies) and/or a way to save notes. " +
			"If the question is NOT about the datasources' data — it asks about documents/notes/policies, or asks to save/persist something — set project_level=true, leave datasources empty, and do NOT clarify. "
	}
	system += "Respond with EXACTLY ONE JSON object and nothing else: " +
		`{"datasources":["<id>",...],"reason":"<one sentence>","confidence":<0.0-1.0>,"clarify":<true|false>,"question":"<clarifying question, or empty>","project_level":<true|false>}. ` +
		"Use the exact datasource ids. confidence is your certainty in the datasource choice."

	var b strings.Builder
	fmt.Fprintf(&b, "QUESTION:\n%s\n\nDATASOURCES:\n", st.routingQuestion())
	for _, d := range st.routing.datasources {
		fmt.Fprintf(&b, "- id: %s", d.ID)
		if d.Label != "" {
			fmt.Fprintf(&b, " (%s)", d.Label)
		}
		b.WriteByte('\n')
		if d.Description != "" {
			fmt.Fprintf(&b, "  holds: %s\n", d.Description)
		}
		if d.Card != nil {
			if len(d.Card.SubjectAreas) > 0 {
				fmt.Fprintf(&b, "  subject areas: %s\n", strings.Join(d.Card.SubjectAreas, ", "))
			}
			if len(d.Card.KeyEntities) > 0 {
				fmt.Fprintf(&b, "  key entities: %s\n", strings.Join(d.Card.KeyEntities, ", "))
			}
			if len(d.Card.KeyMetrics) > 0 {
				fmt.Fprintf(&b, "  key metrics: %s\n", strings.Join(d.Card.KeyMetrics, ", "))
			}
		}
	}
	if evidence != "" {
		fmt.Fprintf(&b, "\nRELEVANT TABLES (semantic search across datasources):\n%s\n", evidence)
	}

	// Clamped to the router layer's own ceiling: the reservation is a product
	// decision about how much JSON a route needs, and a model that accepts
	// less rejects the call outright — which costs the turn its routing.
	budget := routeMaxOutputTokens
	if st.routerThinks {
		budget += llmlayer.ThinkingHeadroom
	}
	if cap := st.routerOutputCap; cap > 0 && cap < budget {
		budget = cap
	}
	resp, err := st.routerClientOrAnswer().CreateMessage(ctx, []gollm.Message{{Role: "user", Content: b.String()}}, system, budget)
	if err != nil {
		return routeDecision{}, err
	}
	st.tokensIn += resp.Usage.InputTokens
	st.tokensOut += resp.Usage.OutputTokens
	return parseRouteDecision(resp.Content)
}

// parseRouteDecision extracts the router's JSON verdict from a possibly-noisy
// model response, preferring the last balanced object that carries a decision.
func parseRouteDecision(text string) (routeDecision, error) {
	candidates := balancedJSONObjects(text)
	for i := len(candidates) - 1; i >= 0; i-- {
		var d routeDecision
		if err := json.Unmarshal([]byte(candidates[i]), &d); err == nil && (len(d.Datasources) > 0 || d.Clarify || d.ProjectLevel) {
			return d, nil
		}
	}
	// Fall back to the whole trimmed response.
	var d routeDecision
	if err := json.Unmarshal([]byte(strings.TrimSpace(text)), &d); err == nil {
		return d, nil
	}
	return routeDecision{}, fmt.Errorf("router: no JSON decision found in response")
}

// filterKnownDatasources keeps only the ids that are real datasources of the
// project, deduped and in order — the model could name an id that doesn't exist.
func filterKnownDatasources(rt *ProjectRuntime, ids []string) []string {
	seen := make(map[string]bool, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		if _, ok := rt.datasource(id); ok {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// datasourceIDs projects a datasource list to its ids, preserving order.
func datasourceIDs(ds []DatasourceInfo) []string {
	if len(ds) == 0 {
		return nil
	}
	out := make([]string, 0, len(ds))
	for _, d := range ds {
		out = append(out, d.ID)
	}
	return out
}

func datasourceInfosFor(rt *ProjectRuntime, ids []string) []DatasourceInfo {
	out := make([]DatasourceInfo, 0, len(ids))
	for _, id := range ids {
		if d, ok := rt.datasource(id); ok {
			out = append(out, d)
		}
	}
	return out
}

func formatRouteEvidence(hits []TaggedHit) string {
	var b strings.Builder
	for _, h := range hits {
		// Say what each ref is. Routing evidence is what the model reads to
		// pick a datasource, and a metric listed as a bare ref reads as a
		// table — which biases it toward whichever source looks table-shaped
		// and hides why the other one matched.
		if h.Kind != "" {
			fmt.Fprintf(&b, "- [%s] %s (%s)\n", h.DatasourceID, h.Table, h.Kind)
			continue
		}
		fmt.Fprintf(&b, "- [%s] %s\n", h.DatasourceID, h.Table)
	}
	return strings.TrimRight(b.String(), "\n")
}

func routeDefaultClarify(ds []DatasourceInfo) string {
	names := make([]string, 0, len(ds))
	for _, d := range ds {
		if d.Label != "" {
			names = append(names, d.Label)
		} else {
			names = append(names, d.ID)
		}
	}
	return "This project has multiple datasources (" + strings.Join(names, ", ") + "). Which one should I use for this question?"
}

func containsStr(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// routerClientOrAnswer is the client the routing call goes through: the
// ask_router layer's own, or the answer client for a turn whose runtime did
// not resolve one.
func (st *turnState) routerClientOrAnswer() *ai.Client {
	if st.routerClient != nil {
		return st.routerClient
	}
	return st.client
}
