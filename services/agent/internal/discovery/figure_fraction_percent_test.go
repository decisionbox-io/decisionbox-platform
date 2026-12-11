package discovery

import (
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// A percentage declared with the fraction's value over a fraction column held at x1 and
// rendered a hundred times too small. It is restated in percent, holds, and the change is
// recorded as a correction.
func TestFractionPercent_CellOverFractionColumnIsRestated(t *testing.T) {
	ins := []models.Insight{{
		Name:        "Top-brand share reaches {{f1}} in the narrowest bucket",
		SourceSteps: []int{45},
		Figures: []models.Figure{{
			ID: "f1", Value: 0.5816, Unit: models.UnitPercent, Decimals: 1, Step: 45,
			Kind: models.FigureCell, Column: "avg_top_brand_share", Row: "loyalty_bucket = '1-3_brands'",
		}},
	}}
	usWriter.attachFigureVerdicts(ins, stepIndex(45, step45Rows()))

	f := ins[0].Figures[0]
	if f.Value != 58.16 {
		t.Fatalf("value = %v, want 58.16", f.Value)
	}
	if got := usWriter.renderFigure(f); got != "58.2%" {
		t.Fatalf("rendered = %q, want 58.2%%", got)
	}
	v := ins[0].FigureVerdicts[0]
	if v.Status != models.FigureHolds || v.Claimed != 58.16 || v.Display != "58.2%" {
		t.Fatalf("verdict = %+v, want holds at 58.16 displayed 58.2%%", v)
	}
	if len(ins[0].FigureCorrections) != 1 || ins[0].FigureCorrections[0].Text != "0.6% -> 58.2%" {
		t.Fatalf("corrections = %+v, want one 0.6%% -> 58.2%%", ins[0].FigureCorrections)
	}

	// Re-settling the restated value (as the repair pass does) still holds, now at x100.
	again := usWriter.EvaluateFigures(ins[0].Figures, evidence(45, step45Rows()))
	if again[0].Status != models.FigureHolds {
		t.Fatalf("re-settled status = %q, want holds", again[0].Status)
	}
}

// A ratio is dimensionless, so a ratio written as a percentage that holds at x1 under 1
// is the fraction.
func TestFractionPercent_RatioIsRestated(t *testing.T) {
	rows := []map[string]any{
		{"region": "east", "revenue": 316.0},
		{"region": "west", "revenue": 684.0},
	}
	ins := []models.Insight{{
		Name:        "East holds {{f1}} of west's revenue",
		SourceSteps: []int{3},
		Figures: []models.Figure{{
			ID: "f1", Value: 0.462, Unit: models.UnitPercent, Decimals: 3, Step: 3,
			Kind: models.FigureRatio, Column: "revenue", Row: "region = 'east'", Other: "region = 'west'",
		}},
	}}
	usWriter.attachFigureVerdicts(ins, stepIndex(3, rows))
	if got := ins[0].Figures[0]; got.Value != 46.2 || got.Decimals != 1 {
		t.Fatalf("figure = %+v, want 46.2 at 1 decimal", got)
	}
	if ins[0].FigureVerdicts[0].Status != models.FigureHolds {
		t.Fatalf("status = %q, want holds", ins[0].FigureVerdicts[0].Status)
	}
}

// What must NOT be restated.
func TestFractionPercent_LeavesEverythingElseAlone(t *testing.T) {
	cases := []struct {
		name string
		rows []map[string]any
		fig  models.Figure
	}{
		{
			// Already in percent: holds at x100, nothing to restate.
			name: "a percentage written correctly over a fraction column",
			rows: step45Rows(),
			fig: models.Figure{ID: "f1", Value: 58.16, Unit: models.UnitPercent, Decimals: 2, Step: 45,
				Kind: models.FigureCell, Column: "avg_top_brand_share", Row: "loyalty_bucket = '1-3_brands'"},
		},
		{
			// The column holds percentages, some of them small: 0.42 here IS 0.42%.
			name: "a small percentage from a column that stores percentages",
			rows: []map[string]any{{"k": "a", "share": 0.42}, {"k": "b", "share": 37.5}},
			fig: models.Figure{ID: "f1", Value: 0.42, Unit: models.UnitPercent, Decimals: 2, Step: 1,
				Kind: models.FigureCell, Column: "share", Row: "k = 'a'"},
		},
		{
			// Every value is under 1, but the column says it is in percent.
			name: "a column whose name says it stores percentages",
			rows: []map[string]any{{"k": "a", "churn_pct": 0.42}, {"k": "b", "churn_pct": 0.61}},
			fig: models.Figure{ID: "f1", Value: 0.42, Unit: models.UnitPercent, Decimals: 2, Step: 1,
				Kind: models.FigureCell, Column: "churn_pct", Row: "k = 'a'"},
		},
		{
			name: "a figure that is not a percentage",
			rows: step45Rows(),
			fig: models.Figure{ID: "f1", Value: 0.58, Unit: models.UnitPlain, Decimals: 2, Step: 45,
				Kind: models.FigureCell, Column: "avg_top_brand_share", Row: "loyalty_bucket = '1-3_brands'"},
		},
		{
			name: "a refuted figure",
			rows: step45Rows(),
			fig: models.Figure{ID: "f1", Value: 0.31, Unit: models.UnitPercent, Decimals: 2, Step: 45,
				Kind: models.FigureCell, Column: "avg_top_brand_share", Row: "loyalty_bucket = '1-3_brands'"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ins := []models.Insight{{Name: "x {{f1}}", SourceSteps: []int{tc.fig.Step}, Figures: []models.Figure{tc.fig}}}
			usWriter.attachFigureVerdicts(ins, stepIndex(tc.fig.Step, tc.rows))
			if got := ins[0].Figures[0].Value; got != tc.fig.Value {
				t.Fatalf("value = %v, want it left at %v", got, tc.fig.Value)
			}
			if len(ins[0].FigureCorrections) != 0 {
				t.Fatalf("corrections = %+v, want none", ins[0].FigureCorrections)
			}
		})
	}
}
