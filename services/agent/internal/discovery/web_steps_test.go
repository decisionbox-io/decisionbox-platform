package discovery

import (
	"strings"
	"testing"
	"time"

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
