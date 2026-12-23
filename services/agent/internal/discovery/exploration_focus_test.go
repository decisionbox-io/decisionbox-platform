package discovery

import (
	"os"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

// explorationTemplate is shaped like a pack's exploration prompt around the
// slot: the task heading, the areas, then the action format.
const explorationTemplate = "## Your Task\n\nExplore the data systematically to find insights across these areas:\n\n{{ANALYSIS_AREAS}}\n\n## How To Explore\n\nReply with one JSON action per turn.\n"

func focusTestAreas() []AnalysisArea {
	return []AnalysisArea{
		{ID: "churn", Name: "Churn Risk", Description: "Customers who stop ordering", Keywords: []string{"churn", "lapsed"}},
		{ID: "pricing", Name: "Pricing", Description: "Price changes and margins", Keywords: []string{"price", " ", "discount"}},
		{ID: "retention", Name: "Retention", Description: "Repeat purchase behaviour", Keywords: []string{"repeat"}},
	}
}

func focusTestPrompts() map[string]string {
	return map[string]string{
		"churn": "# Churn Analysis\n\nLook at `users.last_seen_at` in {{DATASET}}.\n\n## Query Results\n\n{{QUERY_RESULTS}}\n",
		"pricing": "# Pricing Analysis\n\nCompare `orders.unit_price` with `products.list_price` in {{REF:orders}}.\n\n" +
			"## Required Output Format\n\n```json\n{\"insights\": []}\n```\n\n" +
			"**Exploration Queries**: {{TOTAL_QUERIES}}\n\n## Query Results\n\n{{QUERY_RESULTS}}\n\nNow analyze the data above and respond with valid JSON.\n",
		"retention": "# Retention Analysis\n\nCount repeat orders per user in `orders`.\n",
	}
}

func renderAreasSlot(desc string) string {
	return strings.ReplaceAll(explorationTemplate, "{{ANALYSIS_AREAS}}", desc)
}

// TestFocusExploration_PartialRunExploresOnlyTheSelectedArea is the reported
// bug: a run started for one area was told about every area, never told the
// run was about one of them, and never shown that area's own prompt — so its
// exploration went to the other areas' tables.
func TestFocusExploration_PartialRunExploresOnlyTheSelectedArea(t *testing.T) {
	o := &Orchestrator{}
	areas := focusTestAreas()
	f := o.focusExploration(areas, []string{"pricing"}, focusTestPrompts(), "analytics")

	if len(f.areas) != 1 || f.areas[0].ID != "pricing" {
		t.Fatalf("exploration areas = %+v, want only pricing", f.areas)
	}

	got := renderAreasSlot(f.desc)
	for _, want := range []string{
		"1. **Pricing** - Price changes and margins\n",
		"**This run covers only the area above.** Spend all of your exploration steps on it: the tables and fields it needs",
		"**Brief for Pricing**\nKeywords: price, discount\n",
		"Compare `orders.unit_price` with `products.list_price` in {{REF:orders}}.",
		"do not follow its output format here",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("partial-run exploration prompt is missing %q:\n%s", want, got)
		}
	}
	for _, unwanted := range []string{
		"Churn Risk", "Customers who stop ordering", "last_seen_at", "lapsed",
		"Retention", "Repeat purchase behaviour", "repeat orders",
	} {
		if strings.Contains(got, unwanted) {
			t.Errorf("partial-run exploration prompt names an unselected area (%q):\n%s", unwanted, got)
		}
	}
	// The action format still comes after the areas, so the last instruction
	// the model reads about its reply is exploration's, not the brief's.
	if strings.LastIndex(got, "## How To Explore") < strings.LastIndex(got, "respond with valid JSON") {
		t.Error("the brief ends after the exploration action format")
	}
}

// TestFocusExploration_BriefIsQuotedAndItsSlotsAreFilled — a brief is written
// for the analysis step. Its own code blocks must not end the quote, and the
// slots that only analysis can fill must not reach exploration as raw
// placeholders.
func TestFocusExploration_BriefIsQuotedAndItsSlotsAreFilled(t *testing.T) {
	o := &Orchestrator{}
	f := o.focusExploration(focusTestAreas(), []string{"churn", "pricing"}, focusTestPrompts(), "analytics")

	if ids := []string{f.areas[0].ID, f.areas[1].ID}; !reflect.DeepEqual(ids, []string{"churn", "pricing"}) {
		t.Fatalf("exploration areas = %v, want churn and pricing in pack order", ids)
	}
	got := f.desc
	if !strings.Contains(got, "**This run covers only the areas above.** Spend all of your exploration steps on them: the tables and fields they need") {
		t.Errorf("two selected areas should get the plural instruction:\n%s", got)
	}
	if !strings.Contains(got, "Look at `users.last_seen_at` in analytics.") {
		t.Errorf("{{DATASET}} in a brief should become the run's datasets:\n%s", got)
	}
	for _, raw := range []string{"{{DATASET}}", "{{QUERY_RESULTS}}", "{{TOTAL_QUERIES}}"} {
		if strings.Contains(got, raw) {
			t.Errorf("brief still carries %s:\n%s", raw, got)
		}
	}
	if !strings.Contains(got, pendingAnalysisInput) {
		t.Errorf("analysis-only slots should say they are filled in later:\n%s", got)
	}
	// Each brief sits inside a tilde fence, and the brief's own ``` block is
	// inside it.
	if n := strings.Count(got, "\n~~~~\n"); n != 4 {
		t.Errorf("want 2 fenced briefs (4 fence lines), got %d fence lines:\n%s", n, got)
	}
	open := strings.Index(got, "**Brief for Pricing**")
	inner := strings.Index(got, "```json")
	closeFence := strings.LastIndex(got, "\n~~~~\n")
	if open < 0 || inner < open || inner > closeFence {
		t.Errorf("the brief's own code block is not inside its quote:\n%s", got)
	}

	// A brief that itself contains the fence gets a longer one.
	o2 := &Orchestrator{}
	tricky := map[string]string{"pricing": "before\n~~~~\nnot the end\n~~~~\nafter"}
	got2 := o2.focusExploration(focusTestAreas(), []string{"pricing"}, tricky, "analytics").desc
	if !strings.Contains(got2, "\n~~~~~\nbefore\n~~~~\nnot the end\n~~~~\nafter\n~~~~~\n") {
		t.Errorf("a brief containing the fence should be quoted with a longer one:\n%s", got2)
	}
}

// TestFocusExploration_AreaWithoutBrief — a custom area may have no prompt
// text. It is still listed and still gets its keywords; an area with neither
// adds no empty brief.
func TestFocusExploration_AreaWithoutBrief(t *testing.T) {
	o := &Orchestrator{}
	areas := focusTestAreas()
	areas[2].Keywords = nil
	prompts := map[string]string{} // no area has a prompt

	got := o.focusExploration(areas, []string{"pricing", "retention"}, prompts, "analytics").desc
	if !strings.Contains(got, "**Brief for Pricing**\nKeywords: price, discount\n") {
		t.Errorf("keywords should be given even without a brief:\n%s", got)
	}
	if strings.Contains(got, "Brief for Retention") {
		t.Errorf("an area with no brief and no keywords should add nothing:\n%s", got)
	}
	if strings.Contains(got, "~~~~") {
		t.Errorf("no brief text, so nothing should be fenced:\n%s", got)
	}
	if !strings.Contains(got, "2. **Retention** - Repeat purchase behaviour\n") {
		t.Errorf("the area is still listed:\n%s", got)
	}

	// Neither area has anything to quote: no briefs introduction either.
	areas[1].Keywords = nil
	got = o.focusExploration(areas, []string{"pricing", "retention"}, prompts, "analytics").desc
	if strings.Contains(got, "Each area's brief below") {
		t.Errorf("no briefs, so no introduction to them:\n%s", got)
	}
}

// TestFocusExploration_FullRunRendersAsBefore pins that a full run — no
// selection, a selection that matches nothing, or one that matches every
// area — renders {{ANALYSIS_AREAS}} byte for byte as it did before partial
// runs were focused, and explores for every area.
func TestFocusExploration_FullRunRendersAsBefore(t *testing.T) {
	o := &Orchestrator{}
	areas := focusTestAreas()
	before := "1. **Churn Risk** - Customers who stop ordering\n" +
		"2. **Pricing** - Price changes and margins\n" +
		"3. **Retention** - Repeat purchase behaviour\n"
	if got := o.buildAnalysisAreasDescription(areas); got != before {
		t.Fatalf("the full-run list itself changed:\n got %q\nwant %q", got, before)
	}

	for name, requested := range map[string][]string{
		"no selection":    nil,
		"empty selection": {},
		"nothing matches": {"no-such-area"},
		"every area":      {"retention", "churn", "pricing"},
	} {
		t.Run(name, func(t *testing.T) {
			f := o.focusExploration(areas, requested, focusTestPrompts(), "analytics")
			if f.desc != before {
				t.Errorf("full-run {{ANALYSIS_AREAS}} changed:\n got %q\nwant %q", f.desc, before)
			}
			if !reflect.DeepEqual(f.areas, areas) {
				t.Errorf("full run should explore for every area, got %+v", f.areas)
			}
			if got, want := renderAreasSlot(f.desc), renderAreasSlot(before); got != want {
				t.Errorf("full-run exploration prompt changed:\n got %q\nwant %q", got, want)
			}
		})
	}

	// A project with no areas renders the empty slot it always did.
	if f := o.focusExploration(nil, []string{"churn"}, nil, "analytics"); f.desc != "" || len(f.areas) != 0 {
		t.Errorf("no areas: got desc %q areas %+v, want both empty", f.desc, f.areas)
	}
}

// TestFocusExploration_BriefsAreBounded — the briefs go into the exploration
// system prompt, which every step resends. However many areas are selected,
// together they stay within maxAreaBriefRunes, and each keeps its opening,
// which is where a brief says what it looks at.
func TestFocusExploration_BriefsAreBounded(t *testing.T) {
	o := &Orchestrator{}
	var areas []AnalysisArea
	prompts := map[string]string{}
	filler := strings.Repeat("Break the metric down by week and by segment.\n", 500) // ~23,000 runes
	for _, id := range []string{"a1", "a2", "a3", "a4", "a5"} {
		areas = append(areas, AnalysisArea{ID: id, Name: "Area " + id, Description: "d"})
		prompts[id] = "Start from the `" + id + "_events` table.\n" + filler
	}

	f := o.focusExploration(areas, []string{"a1", "a2", "a3", "a4"}, prompts, "analytics")
	briefRunes := 0
	for _, id := range []string{"a1", "a2", "a3", "a4"} {
		start := strings.Index(f.desc, "Start from the `"+id+"_events` table.")
		if start < 0 {
			t.Fatalf("brief for %s lost its opening:\n%s", id, f.desc)
		}
		end := strings.Index(f.desc[start:], "\n~~~~\n")
		if end < 0 {
			t.Fatalf("brief for %s is not closed", id)
		}
		brief := f.desc[start : start+end]
		if !strings.HasSuffix(brief, "left out to keep the prompt within its budget]") {
			t.Errorf("a clipped brief should say so; %s ends %q", id, brief[len(brief)-60:])
		}
		briefRunes += utf8.RuneCountInString(brief)
	}
	// Each brief is cut to its share and then gains the one-line marker.
	marker := utf8.RuneCountInString("\n[… the rest of this brief is left out to keep the prompt within its budget]")
	if limit := maxAreaBriefRunes + 4*marker; briefRunes > limit {
		t.Errorf("four briefs total %d runes, want at most %d", briefRunes, limit)
	}
	if strings.Contains(f.desc, "a5_events") {
		t.Error("the unselected area's brief leaked in")
	}

	// One area whose brief fits is carried whole.
	whole := "Start from the `a1_events` table.\n" + strings.Repeat("x", maxAreaBriefRunes/2)
	f = o.focusExploration(areas, []string{"a1"}, map[string]string{"a1": whole}, "analytics")
	if !strings.Contains(f.desc, whole+"\n~~~~\n") || strings.Contains(f.desc, "left out") {
		t.Error("a brief within the bound should be carried whole")
	}
}

func TestClipBrief(t *testing.T) {
	if got := clipBrief("short", 10); got != "short" {
		t.Errorf("under the limit: got %q", got)
	}
	// Cut at the last line end in the second half of what is kept.
	got := clipBrief("line one\nline two\nline three", 22)
	if want := "line one\nline two\n[… the rest of this brief is left out to keep the prompt within its budget]"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
	// No line end late enough: cut at the limit, on a rune boundary.
	got = clipBrief("ééééééééééé", 4)
	if !strings.HasPrefix(got, "éééé\n[") || !utf8.ValidString(got) {
		t.Errorf("got %q, want four runes then the marker", got)
	}
}

// TestRunDiscovery_ExplorationUsesTheFocus pins the wiring inside
// RunDiscovery: every area-driven input to exploration — the catalog's keyword
// hints, {{ANALYSIS_AREAS}} and the budget's count of it, the saturation
// reading and the knowledge query — reads the focus, not the full area list.
//
// Asserted against the source because driving RunDiscovery needs a live
// warehouse, an LLM and Mongo; the same approach as TestOwnershipGates.
func TestRunDiscovery_ExplorationUsesTheFocus(t *testing.T) {
	src, err := os.ReadFile("orchestrator.go")
	if err != nil {
		t.Fatalf("read orchestrator.go: %v", err)
	}
	text := string(src)
	for _, want := range []string{
		"focus := o.focusExploration(analysisAreas, opts.SelectedAreas, prompts.AnalysisAreas, datasetsStr)",
		"keywords := o.collectAreaKeywords(focus.areas)",
		"areasDesc := focus.desc",
		"Datasets: datasetsStr, AreasDesc: areasDesc,",
		`strings.ReplaceAll(explorationPrompt, "{{ANALYSIS_AREAS}}", areasDesc)`,
		"renderDatasourcesPromptSection(dc, guidance, partialAreaIDs(analysisAreas, focus.areas))",
		"renderDatasourcesPromptSection(dc, correlationGuidance{}, partialAreaIDs(analysisAreas, focus.areas))",
		"o.previousContextFrame(projectCtx, prevRecs, feedbackSummaries, lrc, focus.areas)",
		"o.areaNamesCSV(focus.areas)",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("RunDiscovery no longer has %q", want)
		}
	}
	for _, gone := range []string{
		"o.collectAreaKeywords(analysisAreas)",
		"o.buildAnalysisAreasDescription(analysisAreas)",
		"o.areaNamesCSV(analysisAreas)",
	} {
		if strings.Contains(text, gone) {
			t.Errorf("RunDiscovery still has %q, which ignores the run's selected areas", gone)
		}
	}
}
