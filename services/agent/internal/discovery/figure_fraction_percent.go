package discovery

import (
	"math"
	"strings"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// A percentage declared with the fraction's value prints a hundred times too small.
//
// The figure contract asks for a percentage written as 24.66, never 0.2466, whichever way
// the column stores it. Models break that rule in volume: on one control run 79 of 93
// percentage figures carried the raw fraction. The check cannot see the break, because
// percentScalings accepts a percentage at x1, x100 and x0.01 (the storage convention is
// invisible to it), so `0.5424 percent` over a cell holding 0.5424 settles as `holds`, and
// the sentence renders "0.5%" where the data says 54.2%. Every later reader -- the
// validator, the recommendation step, a person -- then reads a wrong number that was
// certified as checked, and the validator rightly rejects the insight for it.
//
// The fix is to read the figure the way the contract says it was meant: when a percentage
// holds only as the raw fraction, and the evidence says the quantity IS a fraction, the
// value is restated x100. It is a correction in the same sense figure_repair.go makes one
// -- the same quantity in the figure's own terms -- and it is recorded as one, so the
// change is visible rather than silent.
//
// "The evidence says it is a fraction" is decided per kind, from the rows, never from text:
//
//   - `ratio`: a quotient is dimensionless, so as a percentage it is always x100. A ratio
//     whose claimed value is the quotient itself was written as the fraction.
//   - `cell`: every value of the column across the step's rows lies in [-1, 1]. A column
//     whose name says it already holds percentages (pct, percent) is left alone, since a
//     column of small percentages would otherwise be inflated.
//
// Everything else (sum, count, diff, excess) is left exactly as it was: excess already
// applies its own factor of a hundred, and the others have shown no such pattern.

// fractionPercentColumnMarkers name a column that already stores percentages.
var fractionPercentColumnMarkers = []string{"pct", "percent"}

// rescaleFractionPercents restates as percentages the percent figures that hold only as
// raw fractions, and returns the corrections it made. figures and verdicts are parallel
// (EvaluateFigures returns one verdict per figure, in order); both are updated in place.
func (w figureWriter) rescaleFractionPercents(figures []models.Figure, verdicts []models.FigureVerdict, steps map[int]StepRows) []models.FigureCorrection {
	if len(figures) != len(verdicts) {
		return nil
	}
	var out []models.FigureCorrection
	for i := range figures {
		f := &figures[i]
		v := &verdicts[i]
		if !fractionWrittenAsPercent(*f, *v, steps) {
			continue
		}
		before := w.renderFigure(*f)
		from := f.Value
		// Rounded off the float noise of the multiplication (0.5816 * 100 is
		// 58.160000000000004), far below any precision a figure is written to.
		f.Value = math.Round(from*100*1e9) / 1e9
		// A fraction written to four places is a percentage written to two.
		if f.Decimals > 2 {
			f.Decimals -= 2
		}
		after := w.renderFigure(*f)
		v.Claimed = f.Value
		v.Evaluated *= 100
		v.Display = after
		out = append(out, models.FigureCorrection{
			ID: f.ID, From: from, To: f.Value, Text: before + " -> " + after,
		})
	}
	return out
}

// fractionWrittenAsPercent reports the case rescaleFractionPercents corrects.
func fractionWrittenAsPercent(f models.Figure, v models.FigureVerdict, steps map[int]StepRows) bool {
	if f.Unit != models.UnitPercent || v.Status != models.FigureHolds {
		return false
	}
	if f.Value == 0 || math.Abs(f.Value) >= 1 {
		return false
	}
	// It held as the fraction: the claimed value is the quantity's fraction reading, not
	// its percentage. Recomputed rather than read off the verdict, whose Evaluated is
	// whichever scaling matched and so cannot say which one it was.
	rows := steps[f.Step].Rows
	got, _, err := evalFigure(f, rows)
	if err != nil {
		return false
	}
	var fraction float64
	switch f.Kind {
	case models.FigureRatio:
		// evalFigure already states a percentage ratio in percent, so the fraction is a
		// hundredth of its answer.
		fraction = got / 100
	case models.FigureCell:
		if !fractionColumn(f.Column, rows) {
			return false
		}
		fraction = got
	default:
		return false
	}
	return fraction != 0 && math.Abs(fraction-f.Value) <= 0.05*math.Abs(f.Value)
}

// fractionColumn reports a column whose every numeric value across the rows lies in
// [-1, 1], and whose name does not say it stores percentages.
func fractionColumn(column string, rows []map[string]any) bool {
	lc := strings.ToLower(column)
	if lc == "" {
		return false
	}
	for _, m := range fractionPercentColumnMarkers {
		if strings.Contains(lc, m) {
			return false
		}
	}
	seen := 0
	for _, r := range rows {
		raw, ok := r[column]
		if !ok || raw == nil {
			continue
		}
		n, ok := asFloat(raw)
		if !ok {
			continue
		}
		if math.Abs(n) > 1 {
			return false
		}
		seen++
	}
	return seen > 0
}
