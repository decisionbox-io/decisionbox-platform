package discovery

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// maxAreaBriefRunes bounds the area briefs a partial run's exploration prompt
// carries, all of them together, so the prompt does not grow with the number
// of areas selected. About two pack area prompts' worth (a few thousand
// tokens): a one- or two-area run, the usual partial run, carries its briefs
// whole, and a wider selection gets the opening of each, which is where a
// brief says what it looks at. The briefs land in {{ANALYSIS_AREAS}}, which
// the context budget counts as part of the exploration prompt, so what they
// cost is taken from the prior-knowledge block rather than pushed past the
// window.
const maxAreaBriefRunes = 16000

// pendingAnalysisInput stands in for the analysis-only placeholders of an area
// brief, which have no value while exploration is still running.
const pendingAnalysisInput = "(filled in once exploration has finished)"

// explorationFocus is what the exploration phase is told about the analysis
// areas.
type explorationFocus struct {
	// areas are the ones exploration works for: the selected areas on a
	// partial run, every enabled area otherwise. Their keywords tag the
	// catalog, the saturation reading names them, and the knowledge query
	// asks about them.
	areas []AnalysisArea
	// desc is what {{ANALYSIS_AREAS}} renders to.
	desc string
}

// focusExploration decides what exploration is told about the areas.
//
// A partial run used to explore for every area: {{ANALYSIS_AREAS}} listed all
// of them, nothing said the run was about a subset, and the selected area's
// own prompt, which is where a playbook names the tables and fields it needs,
// never reached exploration. So a one-area run spent its steps on the other
// areas' tables and its analysis had nothing to read. A partial run now lists
// only its areas, says it covers only them, and quotes each one's brief.
//
// A run with no selection, a selection that matches no area, or one that
// matches every area is a full run and renders exactly what it always did.
func (o *Orchestrator) focusExploration(areas []AnalysisArea, requested []string, areaPrompts map[string]string, datasets string) explorationFocus {
	selected := selectAreas(areas, requested)
	if len(selected) == 0 || len(selected) == len(areas) {
		return explorationFocus{areas: areas, desc: o.buildAnalysisAreasDescription(areas)}
	}
	return explorationFocus{areas: selected, desc: o.buildFocusedAreasDescription(selected, areaPrompts, datasets)}
}

// buildFocusedAreasDescription renders {{ANALYSIS_AREAS}} for a partial run:
// the selected areas in the usual list, the instruction to spend the run on
// them, and each one's brief and keywords.
//
// A brief is the area's analysis prompt, quoted rather than inlined, because
// it is written for the analysis step: it has its own headings, its own output
// format and a slot for results that do not exist yet. The model is told to
// read it for what matters and keep answering with exploration actions.
func (o *Orchestrator) buildFocusedAreasDescription(areas []AnalysisArea, areaPrompts map[string]string, datasets string) string {
	var sb strings.Builder
	sb.WriteString(o.buildAnalysisAreasDescription(areas))
	sb.WriteString("\n")
	if len(areas) == 1 {
		sb.WriteString("**This run covers only the area above.** Spend all of your exploration steps on it: the tables and fields it needs, cut deeper rather than wider. Other areas, and open threads from earlier runs that are about them, are left to a later run.\n")
	} else {
		sb.WriteString("**This run covers only the areas above.** Spend all of your exploration steps on them: the tables and fields they need, cut deeper rather than wider. Other areas, and open threads from earlier runs that are about them, are left to a later run.\n")
	}

	share := maxAreaBriefRunes / len(areas)
	introduced := false
	for _, a := range areas {
		brief := strings.TrimSpace(areaPrompts[a.ID])
		keywords := nonEmpty(a.Keywords)
		if brief == "" && len(keywords) == 0 {
			continue
		}
		if !introduced {
			sb.WriteString("\nEach area's brief below is what the analysis step will read once exploration has finished. Use it to see which tables, fields and questions this run needs, and query those. It is quoted for reference: do not follow its output format here — every reply is still one exploration action.\n")
			introduced = true
		}
		fmt.Fprintf(&sb, "\n**Brief for %s**\n", areaLabel(a))
		if len(keywords) > 0 {
			fmt.Fprintf(&sb, "Keywords: %s\n", strings.Join(keywords, ", "))
		}
		if brief == "" {
			continue
		}
		brief = strings.ReplaceAll(brief, "{{DATASET}}", datasets)
		brief = strings.ReplaceAll(brief, "{{TOTAL_QUERIES}}", pendingAnalysisInput)
		brief = strings.ReplaceAll(brief, "{{QUERY_RESULTS}}", pendingAnalysisInput)
		brief = clipBrief(brief, share)
		// A tilde fence longer than any run of tildes in the brief, so a brief
		// with its own code blocks cannot close the quote early.
		fence := "~~~~"
		for strings.Contains(brief, fence) {
			fence += "~"
		}
		fmt.Fprintf(&sb, "\n%s\n%s\n%s\n", fence, brief, fence)
	}
	return sb.String()
}

// clipBrief keeps at most limit runes of a brief, cut at a line end when one
// is in the second half of what is kept, and says that the rest was left out.
func clipBrief(brief string, limit int) string {
	if utf8.RuneCountInString(brief) <= limit {
		return brief
	}
	kept := string([]rune(brief)[:limit])
	if i := strings.LastIndex(kept, "\n"); i > len(kept)/2 {
		kept = kept[:i]
	}
	return strings.TrimRight(kept, " \t\n") + "\n[… the rest of this brief is left out to keep the prompt within its budget]"
}

// areaLabel is the area's name, or its id when it has none.
func areaLabel(a AnalysisArea) string {
	if name := strings.TrimSpace(a.Name); name != "" {
		return name
	}
	return a.ID
}

// nonEmpty drops blank entries.
func nonEmpty(values []string) []string {
	out := make([]string, 0, len(values))
	for _, v := range values {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}
