package askserve

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

func externalTool(name string, run func(ctx context.Context, in MutationInput) (MutationOutput, error)) MutationTool {
	return MutationTool{
		Name:        name,
		Description: "Search the public web.",
		InputSchema: map[string]any{"type": "object"},
		Kind:        ToolExternal,
		Run:         run,
	}
}

var webFetched = time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)

func webResult(in MutationInput) (MutationOutput, error) {
	return MutationOutput{
		Output:    "1. Eurozone retail sales rose 0.4% in October.",
		Citations: []Citation{{URL: "https://example.org/retail", Title: "Retail trade", FetchedAt: webFetched, Excerpt: "rose 0.4%"}},
	}, nil
}

// An external tool is offered to a viewer, its success lets the turn answer
// WITHOUT counting as evidence about the project's data, the model's own
// wording stands, and the page it rests on becomes a web citation.
func TestLoopTools_ExternalToolAnswersAsOutsideSource(t *testing.T) {
	wh := testutil.NewMockWarehouseProvider("ds")
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall("web_search", map[string]any{"query": "eurozone retail sales October"}),
		toolCall(string(actAnswer), map[string]any{"text": "Eurozone retail sales rose 0.4% in October (source: Retail trade)."}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{externalTool("web_search", func(ctx context.Context, in MutationInput) (MutationOutput, error) { return webResult(in) })}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "how did eurozone retail do in October?", CallerRole: "viewer"})

	if !hasTool(p.reqs[0].Tools, "web_search") {
		t.Fatal("an external tool must be offered to a viewer")
	}
	if !hasTool(p.reqs[1].Tools, string(actAnswer)) {
		t.Fatal("a successful external call must unlock answer")
	}
	if store.final == nil || store.final.Status != commonmodels.AskTurnStatusDone {
		t.Fatalf("final = %+v", store.final)
	}
	if !strings.Contains(store.final.Answer, "0.4%") {
		t.Fatalf("the model's answer must stand, got %q", store.final.Answer)
	}
	if !strings.HasPrefix(store.final.Answer, outsideOnlyNote) {
		t.Fatalf("an answer resting only on outside sources must say so, got %q", store.final.Answer)
	}
	if len(store.final.Sources) != 1 {
		t.Fatalf("sources = %+v", store.final.Sources)
	}
	src := store.final.Sources[0]
	if src.Type != commonmodels.AskSourceTypeWeb || src.URL != "https://example.org/retail" || src.ID != src.URL || src.Name != "Retail trade" || src.FetchedAt == nil || !src.FetchedAt.Equal(webFetched) {
		t.Fatalf("web source = %+v", src)
	}
	if len(store.events) != 1 || store.events[0].Name != "web_search" || store.events[0].Error != "" {
		t.Fatalf("events = %+v", store.events)
	}
}

// An external call is never evidence about the project's data.
func TestExecExternal_NeverGrounds(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{req: TurnRequest{TurnID: "t1", ProjectID: "p1"}}
	obs := r.execExternal(context.Background(), st, externalTool("web_search", func(ctx context.Context, in MutationInput) (MutationOutput, error) { return webResult(in) }), gollm.ToolCall{ID: "c1", Name: "web_search"})
	if st.groundedEvents != 0 {
		t.Fatal("an external call must never count as evidence about the project's data")
	}
	if st.externalDone != 1 || !st.canAnswer() || !st.evidenced() {
		t.Fatalf("a successful external call lets the turn answer: %+v", st)
	}
	if !strings.Contains(obs, "0.4%") || len(st.citations) != 1 {
		t.Fatalf("obs = %q citations = %+v", obs, st.citations)
	}
}

// A failed external call neither grounds nor unlocks the answer.
func TestExecExternal_FailureUnlocksNothing(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{req: TurnRequest{TurnID: "t1", ProjectID: "p1"}}
	obs := r.execExternal(context.Background(), st, externalTool("web_search", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		return MutationOutput{}, errors.New("refused: the query repeats the project's data")
	}), gollm.ToolCall{ID: "c1", Name: "web_search"})
	if st.canAnswer() || st.externalDone != 0 || len(st.citations) != 0 {
		t.Fatalf("a failed external call must unlock nothing: %+v", st)
	}
	if !strings.Contains(obs, "refused") || len(store.events) != 1 || store.events[0].Error == "" {
		t.Fatalf("obs = %q events = %+v", obs, store.events)
	}
}

// The tool sees what the turn observed — query rows, knowledge passages and
// insight text — so it can refuse outbound text that repeats them.
func TestExecExternal_ReceivesWhatTheTurnObserved(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{
		req:           TurnRequest{TurnID: "t1", ProjectID: "p1"},
		queryRows:     []TurnQueryResult{{Step: "q1", Columns: []string{"city"}, Rows: []map[string]any{{"city": "Izmir"}}}},
		knowledgeHits: []KnowledgeChunk{{SourceID: "s", Text: "a passage"}},
		insightHits:   []ai.InsightHit{{ID: "i1", Name: "Footfall drop", Description: "fell 12%"}},
	}
	var got MutationInput
	r.execExternal(context.Background(), st, externalTool("web_search", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		got = in
		return MutationOutput{Output: "ok"}, nil
	}), gollm.ToolCall{ID: "c1", Name: "web_search"})
	if len(got.QueryResults) != 1 || got.QueryResults[0].Step != "q1" {
		t.Fatalf("query results = %+v", got.QueryResults)
	}
	want := []string{"a passage", "Footfall drop", "fell 12%"}
	if strings.Join(got.Observed, "|") != strings.Join(want, "|") {
		t.Fatalf("observed = %q, want %q", got.Observed, want)
	}
}

// A turn that wrote something AND looked something up outside keeps the
// model's wording: the deterministic write acknowledgement is only for a turn
// with nothing to stand on.
func TestFinishTerminal_ExternalAndWriteKeepsAnswer(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{req: TurnRequest{TurnID: "t1", ProjectID: "p1"}, mutationsDone: 1, writesSaved: 1, externalDone: 1}
	r.finishTerminal(context.Background(), st, &turnAction{Kind: actAnswer, Text: "Rates rose; I saved a note."})
	if store.final.Answer != outsideOnlyNote+"\n\nRates rose; I saved a note." {
		t.Fatalf("answer = %q", store.final.Answer)
	}
}

// An answer with the project's data behind it carries no outside-only note,
// even when it also used an outside source.
func TestFinishTerminal_DataAndOutsideHasNoNote(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{req: TurnRequest{TurnID: "t1", ProjectID: "p1"}, groundedEvents: 1, externalDone: 1}
	r.finishTerminal(context.Background(), st, &turnAction{Kind: actAnswer, Text: "Sales fell 3% while the market fell 1%."})
	if store.final.Answer != "Sales fell 3% while the market fell 1%." {
		t.Fatalf("answer = %q", store.final.Answer)
	}
}

// The prompt lists an external tool, explains that its facts are outside
// sources, and does not call the turn writable because of it.
func TestBuildSystemPromptForTools_ExternalTools(t *testing.T) {
	rt := &ProjectRuntime{}
	ext := externalTool("web_search", nil)
	prompt := buildSystemPromptForTools(rt, turnRouting{}, readCfg(), false, []MutationTool{ext}, nil, "", "", nil)
	if !strings.Contains(prompt, "- web_search: Search the public web.") {
		t.Fatal("the external tool must be listed")
	}
	if !strings.Contains(prompt, "OUTSIDE SOURCES: web_search") || !strings.Contains(prompt, "NEVER the project's data") {
		t.Fatal("the prompt must say an outside fact is never the project's data")
	}
	if strings.Contains(prompt, "You are NOT read-only") {
		t.Fatal("an external tool is not a write")
	}
}

// A turn keeps its citations on the turn itself, so the poll that delivers
// the answer can deliver them with it.
func TestFinalizeUpdate_KeepsSourcesOnTheTurn(t *testing.T) {
	src := []commonmodels.AskSessionSource{{ID: "https://example.org/r", Type: commonmodels.AskSourceTypeWeb, URL: "https://example.org/r"}}
	set := finalizeUpdate(TurnFinal{Status: commonmodels.AskTurnStatusDone, Sources: src}, time.Now())
	got, ok := set["sources"].([]commonmodels.AskSessionSource)
	if !ok || len(got) != 1 || got[0].URL != "https://example.org/r" {
		t.Fatalf("sources = %#v", set["sources"])
	}
	if _, ok := finalizeUpdate(TurnFinal{Status: commonmodels.AskTurnStatusDone}, time.Now())["sources"]; ok {
		t.Fatal("a turn with no citations writes no sources field")
	}
}
