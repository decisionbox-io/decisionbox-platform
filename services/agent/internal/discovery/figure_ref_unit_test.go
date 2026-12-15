package discovery

import (
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// The live failure: every reference declared `plain` over percentages and counts, every
// one was refused, and the recommendation was dropped for references that resolved to
// nothing. Each now takes its insight figure's unit, resolves, and renders.
func TestRecommendationFigures_PlainReferencesTakeTheInsightsUnit(t *testing.T) {
	ins := models.Insight{
		ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
		Figures: []models.Figure{
			{ID: "rate", Value: 54.24, Unit: models.UnitPercent, Decimals: 1},
			{ID: "subs", Value: 1250, Unit: models.UnitCount},
		},
		FigureVerdicts: []models.FigureVerdict{
			{ID: "rate", Status: models.FigureHolds},
			{ID: "subs", Status: models.FigureHolds},
		},
	}
	recs := []models.Recommendation{{
		Title:       "Retain the {{subs}} subscribers churning at {{rate}}",
		Description: "{{rate}} of {{subs}} subscribers churn.",
		Figures: []models.Figure{
			{ID: "rate", Unit: models.UnitPlain, Decimals: 1, Kind: models.FigureRefKind, Refs: []models.FigureRef{ref(ins.ID, "rate")}},
			{ID: "subs", Unit: models.UnitPlain, Kind: models.FigureRefKind, Refs: []models.FigureRef{ref(ins.ID, "subs")}},
		},
	}}
	usWriter.attachRecommendationFigureVerdicts(recs, []models.Insight{ins})
	usWriter.renderRecommendationFigures(recs)

	for _, v := range recs[0].FigureVerdicts {
		if !v.Resolved || v.Status != models.FigureHolds {
			t.Errorf("figure %s: resolved=%v status=%q (%s), want resolved and holds", v.ID, v.Resolved, v.Status, v.Reason)
		}
	}
	if want := "54.2% of 1,250 subscribers churn."; recs[0].Description != want {
		t.Errorf("description = %q, want %q", recs[0].Description, want)
	}
	if strings.Contains(recs[0].Title, "{{") {
		t.Errorf("title still carries a reference: %q", recs[0].Title)
	}
}

// A sum that declared no unit takes its operands' when they agree, and stays refused
// when they do not.
func TestRecommendationFigures_SumTakesAnAgreedUnitOnly(t *testing.T) {
	ins := bandInsight()
	agree := []models.Recommendation{{
		Description: "{{total}} buyers.",
		Figures: []models.Figure{{ID: "total", Kind: models.FigureSum,
			Refs: []models.FigureRef{ref(ins.ID, "f1"), ref(ins.ID, "f2")}}},
	}}
	usWriter.attachRecommendationFigureVerdicts(agree, []models.Insight{ins})
	if agree[0].Figures[0].Unit != models.UnitCount || !agree[0].FigureVerdicts[0].Resolved {
		t.Fatalf("sum = %+v verdict %+v, want it to take count and resolve", agree[0].Figures[0], agree[0].FigureVerdicts[0])
	}

	mixed := ins
	mixed.Figures = []models.Figure{
		{ID: "f1", Value: 52134, Unit: models.UnitCount},
		{ID: "f2", Value: 12.5, Unit: models.UnitPercent},
	}
	disagree := []models.Recommendation{{
		Description: "{{total}}.",
		Figures: []models.Figure{{ID: "total", Kind: models.FigureSum,
			Refs: []models.FigureRef{ref(ins.ID, "f1"), ref(ins.ID, "f2")}}},
	}}
	usWriter.attachRecommendationFigureVerdicts(disagree, []models.Insight{mixed})
	if disagree[0].FigureVerdicts[0].Status != models.FigureUndecidable {
		t.Fatalf("a sum across notations must stay refused, got %q", disagree[0].FigureVerdicts[0].Status)
	}
}
