package ai

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// The exploration action's free-text key is "purpose". Claude Opus 5.5 and
// Sonnet 5.5 refuse (stop_reason "refusal", no content) any request that
// asks them for a JSON field named "thinking", and Opus 5.5 refuses a
// per-step "rationale" at random (category reasoning_extraction), so no
// engine-authored message may ask for either.

func TestParseAction_AcceptsPurposeKey(t *testing.T) {
	a, err := ParseAction(`{"purpose": "check volumes first", "query": "SELECT 1"}`, nil)
	if err != nil {
		t.Fatalf("ParseAction: %v", err)
	}
	if a.Action != "query_data" || a.Thinking != "check volumes first" {
		t.Errorf("action = %q, thinking = %q", a.Action, a.Thinking)
	}
}

// Packs written before the renames still teach "thinking" or "rationale",
// and a resumed run's own earlier turns may carry them; those replies must
// keep parsing.
func TestParseAction_AcceptsLegacyKeys(t *testing.T) {
	for _, key := range []string{"thinking", "rationale"} {
		a, err := ParseAction(`{"`+key+`": "legacy", "query": "SELECT 1"}`, nil)
		if err != nil {
			t.Fatalf("%s: ParseAction: %v", key, err)
		}
		if a.Thinking != "legacy" {
			t.Errorf("%s: thinking = %q", key, a.Thinking)
		}
	}
	a, err := ParseAction(`{"rationale": "old", "purpose": "new", "query": "SELECT 1"}`, nil)
	if err != nil {
		t.Fatalf("ParseAction: %v", err)
	}
	if a.Thinking != "new" {
		t.Errorf("thinking = %q, want the current key to win", a.Thinking)
	}
}

func TestEngineMessages_NeverAskForAnOldKey(t *testing.T) {
	engine := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, MinSteps: 5})
	msgs := map[string]string{
		"repair nudge (no JSON)":     explorationRepairNudge(errors.New("no action JSON object found in response"), false, actionMenuSource{}),
		"repair nudge (correlation)": explorationRepairNudge(errors.New("no query, lookup_schema"), true, actionMenuSource{multi: true, web: true}),
		"initial message":            engine.buildInitialMessage(ExplorationContext{}),
	}
	for _, reason := range []string{"productive", "unproven", "min_steps"} {
		nudge, _ := engine.rejectionFor(reason, 3)
		msgs["completion rejection ("+reason+")"] = nudge
	}
	corr := newCorrelationEngine(staticLookup(confirmedPairing()))
	msgs["correlation hint"] = corr.executeGetCorrelations(context.Background(), &ExplorationAction{}, &models.ExplorationStep{})
	for name, m := range msgs {
		for _, key := range []string{`"thinking"`, `"rationale"`} {
			if strings.Contains(m, key) {
				t.Errorf("%s asks for a %s key:\n%s", name, key, m)
			}
		}
	}
	for _, tool := range explorationActionTools(true, actionMenuSource{multi: true, web: true}) {
		props := tool.InputSchema["properties"].(map[string]interface{})
		for _, key := range []string{"thinking", "rationale"} {
			if _, ok := props[key]; ok {
				t.Errorf("tool %s asks for a %q parameter", tool.Name, key)
			}
		}
	}
}

// The engine, not the pack, owns the action format: the opening message
// states it, so a pack whose exploration prompt never describes it (a
// generated or hand-written custom pack) does not leave every model
// guessing and paying a reformat round-trip per guess.
func TestBuildInitialMessage_StatesTheActionFormat(t *testing.T) {
	engine := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7})
	msg := engine.buildInitialMessage(ExplorationContext{})
	for _, want := range []string{`"purpose"`, `"query"`, `"lookup_schema"`, `"search_tables"`, `"done"`, "EXACTLY ONE JSON object"} {
		if !strings.Contains(msg, want) {
			t.Errorf("initial message missing %s:\n%s", want, msg)
		}
	}
}

func TestNormalizeLegacyActionKey(t *testing.T) {
	in := "Respond with:\n{\n  \"thinking\": \"why\",\n  \"query\": \"SELECT 1\"\n}\nKeep thinking about churn; the rationale matters. {\"thinking\":\"x\"} {\"rationale\": \"y\", \"query\": \"SELECT 2\"}"
	got := NormalizeLegacyActionKey(in)
	for _, key := range []string{`"thinking"`, `"rationale"`} {
		if strings.Contains(got, key) {
			t.Errorf("legacy key %s left in place:\n%s", key, got)
		}
	}
	for _, want := range []string{"\"purpose\": \"why\"", `{"purpose":"x"}`, `{"purpose": "y", "query": "SELECT 2"}`} {
		if !strings.Contains(got, want) {
			t.Errorf("keys not renamed in place, missing %s:\n%s", want, got)
		}
	}
	if !strings.Contains(got, "Keep thinking about churn; the rationale matters.") {
		t.Errorf("prose must be left alone:\n%s", got)
	}
}

// On a multi-datasource run the action format must carry datasource_id and
// must not prescribe SQL — a secondary datasource may speak another query
// language, and a query without datasource_id goes to the primary.
func TestActionMenu_MultiDatasourceIsRoutingAware(t *testing.T) {
	engine := newCorrelationEngine(nil)
	for name, msg := range map[string]string{
		"initial message": engine.buildInitialMessage(ExplorationContext{}),
		"repair nudge":    explorationRepairNudge(errors.New("no action JSON object found in response"), engine.correlationsOffered(), engine.menuSource()),
	} {
		if !strings.Contains(msg, `"datasource_id"`) {
			t.Errorf("%s: multi-datasource menu must show datasource_id:\n%s", name, msg)
		}
		if strings.Contains(msg, "SELECT") {
			t.Errorf("%s: multi-datasource menu must not prescribe SQL:\n%s", name, msg)
		}
	}
	single := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7})
	if msg := single.buildInitialMessage(ExplorationContext{}); strings.Contains(msg, "datasource_id") {
		t.Errorf("single-datasource menu should stay unchanged:\n%s", msg)
	}
}

// When the only datasource a run can query is not SQL, the stated format
// must not prescribe SQL; when it is a cube it must not offer table
// lookups either — a cube has no tables, and its pack says lookup_schema is
// not used. The language the source declares is named instead.
func TestActionMenu_SoleNonSQLSourceIsNotTaughtSQL(t *testing.T) {
	cube := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, NonSQLLanguage: "Analytics report request", CubeSource: true})
	objects := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, NonSQLLanguage: "CRM object query"})
	cases := []struct {
		name       string
		msg        string
		lang       string
		wantLookup bool
	}{
		{"cube initial", cube.buildInitialMessage(ExplorationContext{}), "Analytics report request", false},
		{"cube nudge", explorationRepairNudge(errors.New("no action JSON object found in response"), false, cube.menuSource()), "Analytics report request", false},
		{"objects initial", objects.buildInitialMessage(ExplorationContext{}), "CRM object query", true},
	}
	for _, c := range cases {
		if strings.Contains(c.msg, "SELECT") {
			t.Errorf("%s: a non-SQL source must not be taught SQL:\n%s", c.name, c.msg)
		}
		if !strings.Contains(c.msg, c.lang) {
			t.Errorf("%s: the source's query language %q is not named:\n%s", c.name, c.lang, c.msg)
		}
		if got := strings.Contains(c.msg, `"lookup_schema"`); got != c.wantLookup {
			t.Errorf("%s: lookup_schema offered = %v, want %v:\n%s", c.name, got, c.wantLookup, c.msg)
		}
	}
	sql := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7})
	if msg := sql.buildInitialMessage(ExplorationContext{}); !strings.Contains(msg, `"query": "SELECT ..."`) {
		t.Errorf("a SQL source keeps the SQL example:\n%s", msg)
	}
}

// The engine states the query contract and the source's own format in the
// system prompt, after the domain pack, because the pack may carry a SQL
// dialect line and SQL examples and the contract must carry the same weight.
// A SQL run's system prompt is the pack, unchanged.
func TestSystemPrompt_NonSQLContract(t *testing.T) {
	ctx := ExplorationContext{InitialPrompt: "PACK"}
	src := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, NonSQLLanguage: "Hypercube request", QueryGuide: "Write one JSON object."})
	prompt := src.systemPrompt(ctx)
	for _, want := range []string{"PACK\n", "QUERY LANGUAGE: this datasource's queries are written in Hypercube request, not SQL", "How to write a query in Hypercube request:\nWrite one JSON object."} {
		if !strings.Contains(prompt, want) {
			t.Errorf("system prompt lacks %q:\n%s", want, prompt)
		}
	}
	if msg := src.buildInitialMessage(ctx); strings.Contains(msg, "QUERY LANGUAGE") {
		t.Errorf("the contract belongs in the system prompt, not the opening message:\n%s", msg)
	}
	sql := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, QueryGuide: "ignored for SQL"})
	if got := sql.systemPrompt(ctx); got != "PACK" {
		t.Errorf("a SQL run's system prompt changed: %q", got)
	}
	multi := NewExplorationEngine(ExplorationEngineOptions{MaxSteps: 7, NonSQLLanguage: "Hypercube request"})
	multi.datasourceIDs = []string{"a", "b"}
	if got := multi.systemPrompt(ctx); got != "PACK" {
		t.Errorf("a multi-datasource run must not be told one language for all: %q", got)
	}
}
