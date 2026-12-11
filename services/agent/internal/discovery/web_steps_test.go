package discovery

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/agentplugin"
	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

func webStep(n int, urls ...string) *models.ExplorationStep {
	s := &models.ExplorationStep{Step: n, Action: "web_search", WebInput: "eurozone retail sales", WebResult: "Retail rose 0.4%."}
	for _, u := range urls {
		s.WebSources = append(s.WebSources, gomodels.WebSource{URL: u, FetchedAt: time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)})
	}
	return s
}

// A finding's outside sources are the web pages among the steps it cites,
// derived like Quality — never authored, deduped, in citation order.
func TestAttachExternalSources(t *testing.T) {
	steps := map[int]*models.ExplorationStep{
		1: {Step: 1, Action: "query_data", Query: "SELECT 1"},
		2: webStep(2, "https://a.example/1", "https://b.example/2"),
		3: webStep(3, "https://a.example/1", "https://c.example/3"),
	}
	insights := []models.Insight{
		{Name: "rests on the web", SourceSteps: []int{1, 3, 2}},
		{Name: "data only", SourceSteps: []int{1}},
		{Name: "cites a missing step", SourceSteps: []int{9}},
	}
	attachExternalSources(insights, steps)
	var got []string
	for _, s := range insights[0].ExternalSources {
		got = append(got, s.URL)
	}
	if strings.Join(got, ",") != "https://a.example/1,https://c.example/3,https://b.example/2" {
		t.Fatalf("sources = %v", got)
	}
	if insights[1].ExternalSources != nil || insights[2].ExternalSources != nil {
		t.Fatal("a finding that cites no web step has no outside sources")
	}
}

// The analysis prompt shows a web step as an outside source, and a prompt
// with no web steps is unchanged.
func TestRenderCompactedSteps_WebStep(t *testing.T) {
	plain := RenderCompactedSteps([]models.ExplorationStep{{Step: 1, Action: "query_data", Query: "SELECT 1"}})
	if strings.Contains(plain, `"web"`) {
		t.Fatalf("a data step must render as before: %s", plain)
	}
	out := RenderCompactedSteps([]models.ExplorationStep{*webStep(2, "https://a.example/1")})
	for _, want := range []string{`"web"`, "OUTSIDE SOURCE", `"asked": "eurozone retail sales"`, "https://a.example/1"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in %s", want, out)
		}
	}
}

func TestEmbedTextForStep_WebStep(t *testing.T) {
	if got := embedTextForStep(*webStep(2)); !strings.Contains(got, "[WEB]: eurozone retail sales") {
		t.Fatalf("got %q", got)
	}
}

func TestClassifyExplorationStep_WebSteps(t *testing.T) {
	typ, msg := classifyExplorationStep("web_search", 4, "check the weather", "")
	if typ != "web_search" || !strings.Contains(msg, "Step 4 (web search)") {
		t.Fatalf("got %q %q", typ, msg)
	}
	typ, msg = classifyExplorationStep("web_fetch", 5, "", "")
	if typ != "web_fetch" || msg != "Step 5 (web page)" {
		t.Fatalf("got %q %q", typ, msg)
	}
}

// fakeLookup is a build's web lookup.
type fakeLookup struct {
	offered bool
	reqs    []agentplugin.WebRequest
}

func (f *fakeLookup) Offered(context.Context, string) bool { return f.offered }
func (f *fakeLookup) Search(_ context.Context, r agentplugin.WebRequest) (agentplugin.WebResponse, error) {
	f.reqs = append(f.reqs, r)
	return agentplugin.WebResponse{Text: "searched", Sources: []gomodels.WebSource{{URL: "https://a.example/s"}}}, nil
}
func (f *fakeLookup) Fetch(_ context.Context, r agentplugin.WebRequest) (agentplugin.WebResponse, error) {
	f.reqs = append(f.reqs, r)
	if r.Input == "bad" {
		return agentplugin.WebResponse{}, errors.New("refused")
	}
	return agentplugin.WebResponse{Text: "read", Sources: []gomodels.WebSource{{URL: r.Input}}}, nil
}

// The run gets the web actions only when the build has a lookup and the
// project may reach the web; each call carries the run and what it observed.
func TestOrchestratorWebAction(t *testing.T) {
	agentplugin.ResetWebLookupForTest()
	t.Cleanup(agentplugin.ResetWebLookupForTest)
	o := &Orchestrator{projectID: "p1", runID: "r1"}
	if o.webAction(context.Background(), false) != nil {
		t.Fatal("no lookup registered: no web action")
	}

	lookup := &fakeLookup{}
	agentplugin.RegisterWebLookup(lookup)
	if o.webAction(context.Background(), false) != nil {
		t.Fatal("a project that may not reach the web gets no web action")
	}

	lookup.offered = true
	search := o.webAction(context.Background(), false)
	fetch := o.webAction(context.Background(), true)
	text, sources, err := search(context.Background(), "eurozone retail", []string{"rows"})
	if err != nil || text != "searched" || len(sources) != 1 {
		t.Fatalf("search = %q %v %v", text, sources, err)
	}
	if text, _, err = fetch(context.Background(), "https://a.example/s", nil); err != nil || text != "read" {
		t.Fatalf("fetch = %q %v", text, err)
	}
	if _, _, err = fetch(context.Background(), "bad", nil); err == nil {
		t.Fatal("a refusal must reach the engine as an error")
	}
	if r := lookup.reqs[0]; r.ProjectID != "p1" || r.RunID != "r1" || r.Input != "eurozone retail" || len(r.Observed) != 1 {
		t.Fatalf("request = %+v", r)
	}
}

// A web step reaches every area's analysis even when its words share
// nothing with the area's, so a finding can cite it; a failed one does not.
func TestAnalysisStepPicker_CarriesOutsideSteps(t *testing.T) {
	failed := *webStep(4, "https://c.example")
	failed.Error = "refused"
	steps := []models.ExplorationStep{
		{Step: 1, Action: "query_data", Query: "SELECT 1"},
		*webStep(2, "https://a.example"),
		failed,
	}
	picker := NewAnalysisStepPicker(func(context.Context, string, RunStepIndexSearchOpts) ([]RunStepIndexHit, error) {
		return []RunStepIndexHit{{Step: 1, Score: 0.9}}, nil
	})
	res, err := picker.Pick(context.Background(), AnalysisArea{ID: "revenue", Name: "Revenue"}, steps)
	if err != nil {
		t.Fatal(err)
	}
	got := map[int]PickSource{}
	for _, p := range res.Picked {
		got[p.Step.Step] = p.Source
	}
	if got[2] != PickSourceOutside {
		t.Fatalf("the web step must be carried in: %v", got)
	}
	if _, ok := got[4]; ok {
		t.Fatal("a failed web step carries nothing to cite")
	}
	if got[1] != PickSourceVector {
		t.Fatalf("data steps are picked as before: %v", got)
	}
}
