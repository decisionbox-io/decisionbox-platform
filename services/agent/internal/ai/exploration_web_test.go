package ai

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// fakeWeb records what reached the build's web lookup.
type fakeWeb struct {
	inputs   []string
	observed [][]string
	err      error
}

func (f *fakeWeb) fn() WebActionFunc {
	return func(_ context.Context, input string, observed []string) (string, []gomodels.WebSource, error) {
		f.inputs = append(f.inputs, input)
		f.observed = append(f.observed, observed)
		if f.err != nil {
			return "", nil, f.err
		}
		return "1. Retail rose 0.4% in October.", []gomodels.WebSource{{URL: "https://stats.example/retail", Title: "Retail", FetchedAt: time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)}}, nil
	}
}

// The web actions have keys of their own: in this vocabulary a bare "query"
// is SQL and is matched first, so neither can be dispatched as the other.
func TestParseAction_WebActionsNeverRunAsSQL(t *testing.T) {
	cases := map[string]struct{ action, web string }{
		`{"rationale":"r","web_search":"eurozone retail sales"}`:          {ActionWebSearch, "eurozone retail sales"},
		`{"rationale":"r","web_fetch":"https://stats.example/retail"}`:    {ActionWebFetch, "https://stats.example/retail"},
		`{"name":"web_search","input":{"query":"eurozone retail sales"}}`: {ActionWebSearch, "eurozone retail sales"},
		`{"name":"web_fetch","input":{"url":"https://stats.example/r"}}`:  {ActionWebFetch, "https://stats.example/r"},
		`{"rationale":"r","query":"SELECT 1 FROM t"}`:                     {"query_data", ""},
	}
	for in, want := range cases {
		a, err := ParseAction(in, nil)
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if a.Action != want.action {
			t.Errorf("%s: action %q, want %q", in, a.Action, want.action)
		}
		got := a.WebSearch + a.WebFetch
		if got != want.web {
			t.Errorf("%s: web input %q, want %q", in, got, want.web)
		}
		if isWebAction(a.Action) && a.Query != "" {
			t.Errorf("%s: a web action must never carry SQL", in)
		}
	}
	// The verifier's allow-list never includes the web actions.
	if _, err := ParseAction(`{"web_search":"x"}`, []string{"lookup_schema", "query_data"}); err == nil {
		t.Fatal("a web action must be refused where it is not allowed")
	}
}

// On a run that may not reach the web the action is not offered, and a model
// that emits it anyway is sent back to the repair nudge rather than spending
// a step on a refusal.
func TestEngineParseAction_WebOnlyWhenOffered(t *testing.T) {
	off, _ := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 3}, nil)
	if off.webOffered() {
		t.Fatal("no lookup wired: not offered")
	}
	if _, err := off.parseAction(`{"web_search":"retail"}`); err == nil || !strings.Contains(err.Error(), "not available") {
		t.Fatalf("err = %v", err)
	}
	nudge := explorationRepairNudge(errors.New("x"), false, off.menuSource())
	if strings.Contains(nudge, "web_search") {
		t.Fatal("a run without web tools must never be taught them")
	}
	if strings.Contains(off.buildInitialMessage(ExplorationContext{}), "web_search") {
		t.Fatal("the opening message must not mention the web actions")
	}

	w := &fakeWeb{}
	on, _ := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 3, WebSearch: w.fn(), WebFetch: w.fn()}, nil)
	if a, err := on.parseAction(`{"web_search":"retail"}`); err != nil || a.Action != ActionWebSearch {
		t.Fatalf("a = %+v err = %v", a, err)
	}
	menu, carried := explorationActionMenu(false, on.menuSource())
	if !strings.Contains(menu, `"web_search"`) || !strings.Contains(menu, `"web_fetch"`) || !strings.Contains(carried, "web_search, web_fetch") {
		t.Fatalf("menu = %s\ncarried = %s", menu, carried)
	}
	if msg := on.buildInitialMessage(ExplorationContext{}); !strings.Contains(msg, "never put a figure") {
		t.Fatalf("the opening message must say what never goes into a query: %s", msg)
	}
}

// A web step keeps what it asked and what came back in its own fields — never
// Query or QueryResult — and the lookup sees what the run has observed.
func TestExecuteWeb_RecordsAnOutsideStep(t *testing.T) {
	w := &fakeWeb{}
	e, _ := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 3, WebSearch: w.fn(), WebFetch: w.fn()}, nil)
	e.observeStep(models.ExplorationStep{Step: 1, Action: "query_data", QueryResult: []map[string]interface{}{{"revenue": 48213.75}}})
	e.observeStep(models.ExplorationStep{Step: 2, Action: "lookup_schema"})

	step := &models.ExplorationStep{Step: 3, Action: ActionWebSearch}
	obs := e.executeWeb(context.Background(), &ExplorationAction{Action: ActionWebSearch, WebSearch: "eurozone retail sales"}, step)

	if step.Query != "" || len(step.QueryResult) != 0 {
		t.Fatalf("a web step must never look like a warehouse query: %+v", step)
	}
	if step.WebInput != "eurozone retail sales" || !strings.Contains(step.WebResult, "0.4%") || len(step.WebSources) != 1 || step.WebSources[0].URL != "https://stats.example/retail" {
		t.Fatalf("step = %+v", step)
	}
	if !strings.Contains(obs, "outside source, not the project's data") {
		t.Fatalf("obs = %q", obs)
	}
	if len(w.observed) != 1 || len(w.observed[0]) != 1 || !strings.Contains(w.observed[0][0], "48213.75") {
		t.Fatalf("the lookup must see the run's query results: %v", w.observed)
	}
}

func TestExecuteWeb_RefusalIsAStepError(t *testing.T) {
	w := &fakeWeb{err: errors.New("refused: it repeats a figure from the project's data")}
	e, _ := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 3, WebSearch: w.fn(), WebFetch: w.fn()}, nil)
	step := &models.ExplorationStep{Step: 1, Action: ActionWebFetch}
	obs := e.executeWeb(context.Background(), &ExplorationAction{Action: ActionWebFetch, WebFetch: "https://a.example"}, step)
	if step.Error == "" || len(step.WebSources) != 0 || !strings.Contains(obs, "refused") {
		t.Fatalf("step = %+v obs = %q", step, obs)
	}
}

// A resumed run replays a web step from what the step kept: the assistant
// turn names the action, and nothing is sent outside again.
func TestReplayedActionJSON_WebStep(t *testing.T) {
	got := replayedActionJSON(models.ExplorationCheckpoint{Step: models.ExplorationStep{Action: ActionWebSearch, Thinking: "t", WebInput: "eurozone retail sales"}})
	if !strings.Contains(got, `"web_search":"eurozone retail sales"`) || strings.Contains(got, `"query"`) {
		t.Fatalf("replayed = %s", got)
	}
}

// A resumed run rebuilds a web step's turn from what the step kept and never
// sends it outside again — a success and a refusal alike.
func TestReplayStep_WebStepIsNotResent(t *testing.T) {
	w := &fakeWeb{}
	e, _ := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 3, WebSearch: w.fn(), WebFetch: w.fn()}, nil)
	conv := NewConversation(ConversationOptions{SystemPrompt: "sys", MaxMessages: 100})

	ok := models.ExplorationCheckpoint{Step: models.ExplorationStep{Step: 1, Action: ActionWebSearch, WebInput: "eurozone retail", WebResult: "Retail rose 0.4%."}}
	if _, terminal := e.replayStep(context.Background(), conv, ok); terminal {
		t.Fatal("a web step does not end the run")
	}
	refused := models.ExplorationCheckpoint{Step: models.ExplorationStep{Step: 2, Action: ActionWebFetch, WebInput: "https://a.example", Error: "refused: composed URL"}}
	e.replayStep(context.Background(), conv, refused)

	if len(w.inputs) != 0 {
		t.Fatalf("a replayed web step must not be sent again: %v", w.inputs)
	}
	var user []string
	for _, m := range conv.GetMessages() {
		if m.Role == "user" {
			user = append(user, m.Content)
		}
	}
	joined := strings.Join(user, "\n")
	if !strings.Contains(joined, "Retail rose 0.4%.") || !strings.Contains(joined, "web_fetch did not run: refused") {
		t.Fatalf("replayed results = %q", joined)
	}
}
