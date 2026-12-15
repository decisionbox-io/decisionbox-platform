package discovery

import (
	"fmt"
	"math"
	"strings"

	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// Checking a recommendation's figures.
//
// The insight evaluator runs the arithmetic a figure declares over the rows of the step
// it names. A recommendation has no steps -- it is given the insights and nothing else --
// so there is nothing to run arithmetic over, and asking for one would mean plumbing the
// exploration evidence into a second prompt that never needed it.
//
// What a recommendation has instead is better: the insights' figures, already settled.
// So a recommendation's figure names one of them, and Go resolves rather than evaluates.
// The operands arrive checked, which is why this file is short.
//
// Scope comes from measurement, not from symmetry with the insight layer. Across four
// adjudicated runs, 602 of 638 numerals in recommendation prose restated a number an
// insight had already stated; of the 36 that did not, most were projections ("a 3%
// conversion yields ~1,500") or policy parameters ("a 45-60 day track"), which are not
// measurements at all. And of eleven false recommendation claims, ten were inherited
// verbatim from a false insight -- fixed at the insight, not here -- leaving exactly one
// that this layer is for: a total over insight figures that matched no combination of
// them, in a headline its own body contradicted.

// figureRefIndex holds the settled value of every figure the recommender may reference,
// keyed by insight id and then figure id. Figure ids are only unique within an insight --
// every insight has an f1 -- so both halves are needed.
type figureRefIndex map[string]map[string]refValue

// refValue is one figure's value and what Go is willing to say about it.
//
// The three states are distinct because they need different answers, which the first live
// replay proved by conflating two of them. A figure whose own check did not stand still
// HAS a value, and that value is already in the insight's prose -- the correction gate
// leaves a refuted figure visible on purpose. So a recommendation restating it is faithful
// to the document it cites, and the refutation stays recorded where it happened. Only a
// reference that resolves to nothing has no number behind it at all.
type refValue struct {
	value float64
	// value is what the source figure PRINTED, not the raw number behind it, because the
	// printed one is what `holds` vouched for -- closeEnough compares the rendered value
	// against the evidence. Carrying the raw value with the printed interval mixed two
	// descriptions of one figure and could certify a total built from neither: two figures
	// of 1490 at the thousands scale both print 1K and both hold against evidence of 510,
	// and summing their raw values gives 2980, rendered 3K, against evidence totalling
	// 1020 -- outside even the accumulated drift.
	//
	// unit is the source figure's own notation. A restatement that changes it is not a
	// restatement: a checked 0.25x referenced as a percent becomes "0.25%" where the same
	// quantity is 25%, and it holds, because the value copies across untouched. Converting
	// would mean inventing an operation the contract never described, so the mismatch is
	// refused instead.
	unit string
	// currency is the symbol the source figure PRINTS -- Figure.Symbol's answer, not the
	// raw field. The insight is the only place a symbol is ever stated: a recommendation
	// figure has no currency field, by the same reasoning that gives it no value field.
	// Carrying the value and the unit without it meant Symbol fell through to its dollar
	// default, so a live run on a book that is not in dollars wrote the right symbol in
	// every insight and $ in almost every recommendation -- for the same amounts.
	//
	// The printed symbol rather than the declared string, because the schema says "omit
	// for dollars" and a model may do that on one figure and write "$" on the next.
	// Comparing what was declared made those two different currencies and refused a total
	// that had been settling correctly; padding did the same. What renders is the only
	// definition under which two operands agree when a reader cannot tell them apart.
	currency string
	// slack is the half-interval it was verified at, which is the precision that print
	// chose. "~911K" vouches to within 500, so a recommendation restating it unscaled as
	// "911,000" would assert ±0.5 on a number checked to ±500.
	slack float64
	// found is false when the id resolves to nothing: no such insight, no such figure.
	// There is no number to carry.
	found bool
	// vouched is false for a figure whose own check came back refuted or never ran. The
	// value is still used -- the alternative is fabricating one -- but the recommendation
	// figure is undecidable rather than holding, so nothing claims it was checked here.
	vouched bool
	why     string
}

// buildFigureRefIndex indexes the insights the recommender was given.
//
// Built from the recommender's own input rather than from every insight in the run, so a
// reference to an insight that never reached the prompt resolves to nothing and is
// reported, instead of silently picking up a figure from a document the model could not
// have read.
func (w figureWriter) buildFigureRefIndex(insights []models.Insight) figureRefIndex {
	ix := make(figureRefIndex, len(insights))
	for _, ins := range insights {
		if ins.ID == "" || len(ins.Figures) == 0 {
			continue
		}
		// A figure whose sentence repair rewrote can no longer be referenced.
		//
		// Repair runs after the figures are rendered, and it edits text: it substitutes a
		// refuted count or drops a sentence outright, and it touches no figure. So a
		// figure stating 12 can pass its own check, have its sentence repaired to 302,
		// and keep the value 12 -- at which point a reference with no declared value
		// adopts 12 and puts the corrected error back into a second document.
		//
		// The insight itself is fine: its prose says 302 and that is what a reader sees.
		// What is broken is the figure's link to the sentence, which a text edit severed.
		// figuresBrokenByRepair says which figures that is, by re-rendering the template
		// and asking which fields no longer match -- see the file comment there, and the
		// falsehood the earlier all-or-nothing rule cost.
		broken := w.figuresBrokenByRepair(ins)
		status := make(map[string]string, len(ins.FigureVerdicts))
		for _, v := range ins.FigureVerdicts {
			status[v.ID] = v.Status
		}
		dup := duplicateFigureIDs(ins.Figures)
		byID := make(map[string]refValue, len(ins.Figures))
		for _, f := range ins.Figures {
			if strings.TrimSpace(f.ID) == "" {
				continue
			}
			if dup[f.ID] {
				byID[f.ID] = refValue{why: "the insight declares that id more than once, so which figure it names is ambiguous"}
				continue
			}
			// found stays false, and that is the whole point of this case.
			//
			// The first attempt at withholding a repaired insight's figures withheld
			// `vouched` but left `found` true, which withheld the verdict and handed over
			// the number anyway: a figure still stating 12 behind a sentence repaired to
			// 302 was filled into the recommendation and rendered as 12. Half a fix.
			//
			// The distinction it missed is between the two unvouched cases. A refuted
			// figure Go declined to correct is still ON THE PAGE -- the correction gate
			// leaves it visible in the insight -- so restating it matches what the reader
			// sees. One whose sentence repair rewrote is not: the insight shows 302 and
			// the figure's 12 exists nowhere a reader can see it. There is no number here
			// to restate.
			if broken[f.ID] {
				byID[f.ID] = refValue{why: "the sentence carrying it was repaired after the figures were rendered, so the figure no longer matches anything a reader sees"}
				continue
			}
			// found stays false: there is no number here. The insight's own prose keeps the
			// reference visible for the same reason, and indexing it as found handed the
			// decode's zero to a recommendation, which adopted it and printed a fabricated
			// measurement -- and a sum including it was quietly short by the whole term.
			if f.ValueMissing {
				byID[f.ID] = refValue{why: "the insight declared no readable value for it"}
				continue
			}
			// Holds is the only status a reference may stand on, and by the time this
			// runs it means checked and standing: the correction pass re-settles every
			// verdict it touched, so a figure Go fixed reads holds and a figure Go
			// declined to fix still reads fails.
			switch st := status[f.ID]; st {
			case models.FigureHolds:
				byID[f.ID] = refValue{value: renderedValue(f), unit: f.Unit, currency: f.Symbol(),
					slack: figureSlack(f), found: true, vouched: true}
			case "":
				byID[f.ID] = refValue{value: renderedValue(f), unit: f.Unit, currency: f.Symbol(),
					slack: figureSlack(f), found: true,
					why: "it was never checked"}
			default:
				byID[f.ID] = refValue{value: renderedValue(f), unit: f.Unit, currency: f.Symbol(),
					slack: figureSlack(f), found: true,
					why: fmt.Sprintf("its own check came back %s, so the insight carries it unvouched too", st)}
			}
		}
		ix[ins.ID] = byID
	}
	return ix
}

// resolve returns the value behind one reference, whether Go vouches for it, and -- when
// it does not -- why.
//
// A missing reference is an error, because there is no number. An unvouched one is not:
// the value comes back with vouched false, and the caller carries it while refusing to
// call the figure checked.
func (ix figureRefIndex) resolve(r models.FigureRef) (value float64, unit string, slack float64, vouched bool, why string, err error) {
	// A reference has to name something before anything can be looked up, and saying so
	// is the difference between reporting the recommendation's fault and reporting the
	// insight's. One measured run emitted `refs: [{"figure": ""}]`, and the lookup that
	// followed read as "insight 8ac98428 declares no figure" -- which blames a document
	// that declares eight, for a reference that named none of them. The reader of a
	// verdict inherits whichever of those it says.
	//
	// Checked against the same pattern the renderer resolves and the evaluator requires of
	// a figure's own id, so the two halves of a reference are held to one grammar. Nothing
	// here is recoverable: an id outside the grammar names no figure in any insight, and
	// guessing which one was meant is how a number ends up attached to the wrong sentence.
	if strings.TrimSpace(r.Insight) == "" {
		return 0, "", 0, false, "", fmt.Errorf("this reference names no insight, so there is nothing to resolve it against")
	}
	if !figureIDPattern.MatchString(r.Figure) {
		return 0, "", 0, false, "", fmt.Errorf("%q is not a figure id a reference can name; use a letter followed by letters, digits or underscores", r.Figure)
	}
	figures, ok := ix[r.Insight]
	if !ok {
		return 0, "", 0, false, "", fmt.Errorf("insight %s is not among the insights this recommendation was given", shortID(r.Insight))
	}
	rv, ok := figures[r.Figure]
	if !ok {
		return 0, "", 0, false, "", fmt.Errorf("insight %s declares no figure %s", shortID(r.Insight), r.Figure)
	}
	if !rv.found {
		// Known, but with no number behind it any more.
		return 0, "", 0, false, "", fmt.Errorf("figure %s of insight %s cannot be referenced: %s", r.Figure, shortID(r.Insight), rv.why)
	}
	if !rv.vouched {
		return rv.value, rv.unit, rv.slack, false, fmt.Sprintf("figure %s of insight %s is not vouched for: %s", r.Figure, shortID(r.Insight), rv.why), nil
	}
	return rv.value, rv.unit, rv.slack, true, "", nil
}

// agreedCurrency returns the symbol every referenced figure prints, and -- when they do
// not all print the same one -- the two that disagree.
//
// The insight is the only place a currency is ever stated: a recommendation figure has no
// currency field, for the same reason it has no value field. So this is where both the
// symbol a restatement adopts and the refusal of a total across two currencies come from,
// and they come from one place so they cannot drift apart.
//
// A reference that resolves to nothing is skipped rather than compared. Its zero refValue
// carries no symbol, and treating that as a disagreement replaced resolve's precise
// account of what is missing -- "insight 8ac98428 declares no figure f3" -- with a report
// of a currency conflict that is not the thing wrong with the figure.
func (ix figureRefIndex) agreedCurrency(refs []models.FigureRef) (agreed, conflicting string, ok bool) {
	have := false
	for _, r := range refs {
		rv, found := ix[r.Insight][r.Figure]
		if !found || !rv.found {
			continue
		}
		if !have {
			agreed, have = rv.currency, true
			continue
		}
		if rv.currency != agreed {
			return agreed, rv.currency, false
		}
	}
	return agreed, "", true
}

// EvaluateRecommendationFigures settles every figure a recommendation declares against
// the insights it was given, in declared order.
func (w figureWriter) EvaluateRecommendationFigures(figures []models.Figure, ix figureRefIndex) []models.FigureVerdict {
	out := make([]models.FigureVerdict, 0, len(figures))
	for _, f := range figures {
		out = append(out, w.evaluateRecommendationFigure(f, ix))
	}
	return out
}

func (w figureWriter) evaluateRecommendationFigure(f models.Figure, ix figureRefIndex) models.FigureVerdict {
	v := models.FigureVerdict{
		ID: f.ID, Display: w.renderFigure(f), Kind: f.Kind, Claimed: f.Value,
	}
	undecidable := func(format string, args ...any) models.FigureVerdict {
		v.Status = models.FigureUndecidable
		v.Reason = fmt.Sprintf(format, args...)
		return v
	}

	if !figureIDPattern.MatchString(f.ID) {
		return undecidable("%q is not an id the prose can reference; use a letter followed by letters, digits or underscores", f.ID)
	}
	if !models.RecommendationFigureKinds[f.Kind] {
		// Not a refutation. A kind this layer does not carry says nothing about whether
		// the number is right, and reporting the evaluator's own limits as the
		// document's errors is the failure this project spent five rounds learning to
		// avoid.
		return undecidable("kind %q is not one a recommendation can declare; only ref and sum resolve against insight figures", f.Kind)
	}
	if len(f.Refs) == 0 {
		return undecidable("kind %q declares no refs, so there is nothing to resolve", f.Kind)
	}
	if f.Kind == models.FigureRefKind && len(f.Refs) != 1 {
		return undecidable("kind ref restates one figure but names %d", len(f.Refs))
	}

	total := 0.0
	unvouched := ""
	// Two different questions, which the first version of this ran together on one knob.
	//
	// coarsest answers "is this figure printed finer than any operand was verified to?".
	// That is about printed PLACES, and summing ten figures written to the thousand does
	// not make the answer finer or coarser than a thousand -- so it is a maximum.
	//
	// drift answers "how far can the computed total be from the evidence?". Each operand's
	// value may sit anywhere inside its own printed interval, and those errors can lean
	// the same way, so they add. Sources printed 1K and 2K can hold against 1400 and 2400.
	//
	// Accumulating into the first question is what broke: two exact counts, each carrying
	// the half-unit interval every unscaled whole number carries, summed to a full unit
	// and made their own total unstatable at the precision both operands already had.
	coarsest, drift := 0.0, 0.0
	// A sum's operands have to be the same kind of money before they can be added, and
	// until now nothing asked: sameNotation compares the unit, and lira and euro are both
	// "currency". A live run declared figures in two currencies at once, so a total across
	// them was reachable, would have been rendered under one symbol, and would have read
	// as holds -- a checked number that is the sum of two different currencies. Refused
	// rather than converted, for the reason a unit mismatch is: a rate is an operation
	// this contract never described.
	// Asked only of a figure written as currency: the symbol is what that unit prints and
	// nothing else reads it, so a stray currency on a count would otherwise refuse a
	// total this layer has always settled.
	if agreed, conflicting, ok := ix.agreedCurrency(f.Refs); f.Unit == models.UnitCurrency && !ok {
		return undecidable(
			"the figures this totals are in different currencies (%s and %s), so there is no single currency the total is in",
			agreed, conflicting)
	}
	for _, r := range f.Refs {
		got, srcUnit, slack, vouched, why, err := ix.resolve(r)
		if err != nil {
			return undecidable("%s", err.Error())
		}
		if !sameNotation(f.Unit, srcUnit) {
			return undecidable(
				"this figure is written as %s and the one it references was checked as %s; a restatement cannot change the unit",
				notationName(f.Unit), notationName(srcUnit))
		}
		if !vouched && unvouched == "" {
			unvouched = why
		}
		if slack > coarsest {
			coarsest = slack
		}
		drift += slack
		total += got
	}

	if math.IsNaN(total) || math.IsInf(total, 0) {
		return undecidable("the references do not total to a finite number")
	}
	v.Evaluated = total
	v.Resolved = true
	if unvouched != "" {
		// The value is carried so the prose gets the number the cited insight itself
		// shows, but nothing here claims it was checked.
		return undecidable("%s", unvouched)
	}
	// No declared value is the contract being followed, not a disagreement: the
	// recommendation contract has no `value` field and says the platform supplies the
	// number. The first live replay recorded eighteen of nineteen figures as corrected
	// from zero, which made compliance look identical to being wrong in exactly the
	// telemetry used to measure it.
	// A restatement may not assert more accuracy than the source was checked to. The
	// insight that printed "~911K" vouched for its value to within 500; a recommendation
	// rewriting it unscaled as "911,000" asserts a half-unit, and its `holds` would be
	// claiming a precision nothing established. The value still renders -- it is the
	// number the insight itself shows -- and the verdict says so.
	if own := figureSlack(f); own < coarsest {
		if f.Value == 0 {
			v.Claimed = total
		}
		return undecidable(
			"the figures referenced were checked to within %s, and this one is written to within %s, "+
				"which is finer than anything established", formatFigure(coarsest), formatFigure(own))
	}
	// No value declared is the contract being followed, not a disagreement: the
	// recommendation contract has no `value` field and says the platform supplies the
	// number.
	//
	// Either signal counts, and the asymmetry with the insight side is deliberate. There,
	// ValueMissing alone decides, because a declared count of zero is a real claim worth
	// checking. Here the contract says write no value at all, so a zero carries no claim
	// either way -- and taking both means the behaviour does not depend on the figure
	// having arrived through JSON, which is the only path that can set the flag.
	if noStatedValue(f) {
		v.Claimed = total
		v.Status = models.FigureHolds
		return v
	}
	// The stated value is held to its own printed interval WIDENED by the drift its
	// operands allow, because the total Go computed is itself only known that well.
	if math.Abs(renderedValue(f)-total) <= figureSlack(f)+drift {
		v.Status = models.FigureHolds
		return v
	}
	v.Status = models.FigureFails
	v.Reason = fmt.Sprintf("the references give %s, %s", formatFigure(total), relativeGap(f.Value, total))
	return v
}

// adoptResolvedFigureValues replaces a recommendation figure's declared value with the
// one its own references produced, and records what changed.
//
// Unconditional, where the insight pass corrects only inside 1%. The gate exists there
// because the insight evaluator can itself be the wrong one: a ratio expressed as an
// excess, or across two columns of one row, is the model being right and Go's reading of
// it falling short, and rewriting the number to match would replace a figure the reader
// can check against the sentence with one that contradicts it. The insight pass has a
// safe fallback -- leave it refuted and visible, and the prose keeps the model's own
// coherent claim.
//
// Neither half of that holds here. The operands are figures Go has already checked and
// the operation is addition over them, so there is no column to misidentify and no
// grammar to fall short of. And there is no safe fallback: declining to adopt means
// rendering the declared value, which is the fabricated number this layer exists to stop
// -- the measured case was a headline claiming 96,447 buyers where the bands it named
// total 96,031, with the recommendation's own body saying 96,031 two paragraphs later.
//
// The residual is the mirror risk: the model lists the wrong references and Go faithfully
// totals them. That is the bet the whole layer rests on and the one the measurements keep
// confirming -- a model reliably reports what it used and unreliably computes over it.
// 96,447 matched no combination of the bands, so the arithmetic was the broken part.
// declineAdoption records that a disagreement was left unresolved.
//
// Declining the substitution protects a structured field from contradicting the prose, but it
// must not also certify the number it left standing: a recommendation declaring 101 with
// segment_size 101 against a checked count of 100 sat inside the combined tolerance, reported
// `holds`, and kept 101 in the sentence with that verdict attached. The disagreement is real
// and unresolved, so the verdict says undecidable.
func declineAdoption(v *models.FigureVerdict, reason string) bool {
	if v.Claimed != v.Evaluated {
		v.Status = models.FigureUndecidable
		v.Reason = reason
		return true
	}
	return false
}

func (w figureWriter) adoptResolvedFigureValues(rec *models.Recommendation, ix figureRefIndex) int {
	// Guarded, which it was not: a duplicated id here let one verdict's resolved value into
	// a different declaration, and renderableFigures then dropped the zero-valued one so the
	// duplication never reached the renderer that would have refused it.
	byID := figureIndexByID(rec.Figures)

	var corrections []models.FigureCorrection
	// declined holds the verdicts this pass deliberately left undecidable, so the
	// re-settle below cannot quietly certify them. A decline means the figure KEPT the
	// model's number: re-evaluating it produces a verdict about a disagreement nothing
	// resolved, and on the segment_size path that verdict reads holds, because the
	// agreement tolerance is wider than the difference it declined to touch.
	//
	// This is not new with the symbol adoption -- `filled` is the ordinary contract path,
	// since the contract is what tells the model to omit a value, so one sibling figure
	// with no value of its own has always been enough to wipe a decline recorded on
	// another. Verified by probe before fixing: with no currency figure present at all, a
	// declined 52,135 against a checked 52,134 came back `holds` with an empty reason and
	// its un-adopted value still in place.
	var declined map[string]models.FigureVerdict
	filled := false
	// symbolled tracks an adoption that changed what renders without changing the number.
	// It feeds the same re-settle as filled: a figure whose value was already right is
	// never corrected and never filled, so without it the verdict kept the display it was
	// built with -- "$100" recorded against prose that now reads "₺100". That is the
	// audit trail disagreeing with the page, which is the defect this adoption exists to
	// remove rather than to move somewhere a reader also looks.
	symbolled := false
	for vi := range rec.FigureVerdicts {
		v := rec.FigureVerdicts[vi]
		if !v.Resolved {
			continue
		}
		j, ok := byID[v.ID]
		if !ok {
			continue
		}
		f := &rec.Figures[j]

		// The symbol comes across with the number, because a restatement of an amount in
		// lira is not an amount in dollars. It is adopted before the value branches
		// below, so it reaches a figure whether or not the model also stated a value --
		// the symbol was never the model's to state here, and Figure.Symbol's dollar
		// default is what every unset one printed.
		//
		// Only ever filled, never overwritten: a currency the model did put on a
		// recommendation figure is its own claim, and the mismatch belongs in a verdict
		// rather than under a silent correction.
		//
		// Asked only of a currency figure. Symbol answers "$" for any figure with no
		// symbol of its own, including a count, so an ungated adoption would stamp "$"
		// onto counts and percents where nothing reads it and it describes nothing.
		if f.Unit == models.UnitCurrency && strings.TrimSpace(f.Currency) == "" {
			if agreed, _, ok := ix.agreedCurrency(f.Refs); ok && agreed != "" {
				f.Currency = agreed
				symbolled = true
			}
		}

		// An absent number is filled in from the best source there is, vouched or not.
		// The contract tells the model not to write a value, so absence is the normal
		// case; and where the operand is one Go declined to vouch for, the cited insight
		// is already showing that number to the same reader.
		if noStatedValue(*f) {
			f.Value = v.Evaluated
			f.ValueMissing = false
			filled = true
			continue
		}

		// The same call substituteCount and the insight correction pass both make: a
		// correction that would leave a structured field contradicting the prose is
		// declined rather than guessed at. segment_size is an int no render touches, it
		// feeds the dashboard's segment label and BuildRecommendationBundle, and "users in
		// the target segment" need not be the quantity a figure that happens to match
		// counts.
		//
		// The residual is stated rather than papered over, because it is real and this
		// check does not reach it. On the contract-compliant path the model writes no
		// figure value at all, so when it states segment_size 96,447 and the references
		// resolve to 96,031 there is no declared number to compare and no link to detect.
		// The prose then says 96,031 and the segment label says 96,447. Closing that needs
		// the contract to tie segment_size to a figure id, which is a change worth a live
		// run to validate rather than a heuristic bolted on here.
		if rec.SegmentSize != 0 && !noStatedValue(*f) && float64(rec.SegmentSize) == f.Value {
			applog.WithFields(applog.Fields{
				"recommendation": rec.Title,
				"figure":         v.ID,
				"segment_size":   rec.SegmentSize,
				"resolved":       v.Evaluated,
			}).Warn("Not adopting this figure: segment_size states the same number and nothing here can establish they are the same quantity")
			if declineAdoption(&rec.FigureVerdicts[vi],
				"segment_size states the declared value, so replacing it here would leave the two disagreeing; the difference is unresolved") {
				if declined == nil {
					declined = make(map[string]models.FigureVerdict, 1)
				}
				declined[v.ID] = rec.FigureVerdicts[vi]
			}
			continue
		}

		// An unvouched operand leaves the model's own figure standing: swapping it for a
		// number Go explicitly would not stand behind is not a correction, and recording it
		// as one would put an unverified substitution in the log that exists to show
		// verified ones.
		if v.Status == models.FigureUndecidable {
			continue
		}

		// Everything else is vouched, and a vouched reference takes the resolved value
		// unconditionally -- not only when the declared one was refuted.
		//
		// Restricting it to refutations left the agreement tolerance deciding what ships,
		// and that tolerance is wider than a whole unit once a sum's drift is added: a
		// reference to a checked count of 100 could declare 101, land inside 0.5 + 0.5, be
		// marked `holds`, and ship 101. The tolerance's job is to decide whether the
		// disagreement is worth RECORDING; it was never meant to decide the number.
		before := w.renderFigure(*f)
		f.Value = v.Evaluated
		after := w.renderFigure(*f)
		if before == after {
			// The resolved value renders identically at the precision the figure is
			// written to, so the reader sees no change and nothing is claimed. A
			// rounding boundary, not an error.
			continue
		}
		corrections = append(corrections, models.FigureCorrection{
			ID: f.ID, From: v.Claimed, To: v.Evaluated, Text: before + " -> " + after,
		})
	}
	if len(corrections) > 0 {
		rec.FigureCorrections = corrections
	}
	// Re-settle whenever a value moved, which includes the fill-in path and not only the
	// corrected one. Skipping it there left the audit trail saying `display: "0"` on a
	// figure whose claimed and evaluated values were both 52134 -- every contract-
	// compliant figure, since the contract is what tells the model to omit the value.
	if filled || symbolled || len(corrections) > 0 {
		rec.FigureVerdicts = w.EvaluateRecommendationFigures(rec.Figures, ix)
		// The refreshed display is kept -- it is rendered from the figure as it now
		// stands, which is what a reader sees -- and the decline's own status and reason
		// are put back over it.
		for i := range rec.FigureVerdicts {
			d, ok := declined[rec.FigureVerdicts[i].ID]
			if !ok {
				continue
			}
			d.Display = rec.FigureVerdicts[i].Display
			rec.FigureVerdicts[i] = d
		}
	}
	return len(corrections)
}

// attachRecommendationFigureVerdicts settles each recommendation's figures against the
// insights the recommender was given, adopts the values its references produced, and
// records what Go concluded.
//
// Records rather than rejects, for the reason the insight pass does: a gate with no
// correction path behind it turns one wrong number into a discarded document.
func (w figureWriter) attachRecommendationFigureVerdicts(recs []models.Recommendation, insights []models.Insight) (settled, adopted int) {
	ix := w.buildFigureRefIndex(insights)
	for i := range recs {
		rec := &recs[i]

		// Cleared before any early return, and unconditionally. All three fields are
		// derived and their JSON tags are ordinary, so a model that emits one has its
		// own verdict decoded straight onto the recommendation -- and having just been
		// asked for `figures`, volunteering the sibling is an obvious thing to do.
		rec.FigureVerdicts = nil
		rec.FigureCorrections = nil
		rec.FigureTemplate = nil

		if len(rec.Figures) == 0 {
			continue
		}
		adoptReferencedUnits(rec, ix)
		rec.FigureVerdicts = w.EvaluateRecommendationFigures(rec.Figures, ix)
		settled += len(rec.FigureVerdicts)
		adopted += w.adoptResolvedFigureValues(rec, ix)
		citeResolvedInsights(rec)

		for _, v := range rec.FigureVerdicts {
			if v.Status != models.FigureUndecidable {
				continue
			}
			applog.WithFields(applog.Fields{
				"recommendation": rec.Title,
				"figure":         v.ID,
				"display":        v.Display,
				"kind":           v.Kind,
				"reason":         v.Reason,
			}).Warn("Recommendation figure could not be resolved against an insight; its declared value ships unchecked")
		}
	}
	if adopted > 0 {
		applog.WithFields(applog.Fields{
			"figures": settled,
			"adopted": adopted,
		}).Info("Replaced recommendation figures with the values their references produced")
	}
	return settled, adopted
}

// shortID trims an insight uuid for a log line. Full ids are 36 characters and the log
// is read by a human looking for which reference failed, not resolving it again.
func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	if id == "" {
		return "(none)"
	}
	return id
}

// noStatedValue reports that a recommendation figure carries no number of its own.
func noStatedValue(f models.Figure) bool {
	return f.ValueMissing || f.Value == 0
}

// sameNotation reports whether two units describe the same kind of quantity, treating an
// omitted unit as `plain`.
func sameNotation(a, b string) bool {
	return notationName(a) == notationName(b)
}

func notationName(u string) string {
	if strings.TrimSpace(u) == "" {
		return models.UnitPlain
	}
	return u
}

// citeResolvedInsights adds to related_insight_ids any insight a rendered figure came from.
//
// BuildRecommendationBundle gathers evidence through RelatedInsightIDs alone, so a
// recommendation citing insight A while referencing a figure from insight B handed the
// verifier A's source steps and none of the evidence behind the number it was about to check.
// A reference IS a citation -- the recommendation is restating that insight's finding -- so
// resolving one makes the dependency explicit rather than leaving the verifier to check a
// number whose provenance it was not given.
//
// Only successfully resolved references count. An unresolved one names nothing, and adding it
// would reintroduce the invalid-id class validateRelatedInsightIDs exists to drop.
func citeResolvedInsights(rec *models.Recommendation) {
	resolved := make(map[string]bool, len(rec.FigureVerdicts))
	for _, v := range rec.FigureVerdicts {
		if v.Resolved {
			resolved[v.ID] = true
		}
	}
	cited := make(map[string]bool, len(rec.RelatedInsightIDs))
	for _, id := range rec.RelatedInsightIDs {
		cited[id] = true
	}
	for _, f := range rec.Figures {
		if !resolved[f.ID] {
			continue
		}
		for _, r := range f.Refs {
			if r.Insight == "" || cited[r.Insight] {
				continue
			}
			cited[r.Insight] = true
			rec.RelatedInsightIDs = append(rec.RelatedInsightIDs, r.Insight)
		}
	}
}

// adoptReferencedUnits gives a recommendation figure the notation of the insight figure it
// restates, before anything evaluates or renders it.
//
// The unit comes across with the number for the reason the currency symbol does: the
// insight is where the figure was declared and checked, and a `ref` restates that one
// figure. The schema leaves the unit optional and calls it notation, and a constrained
// grammar emits it anyway -- Qwen 3.8 wrote `plain` on every reference, over percentages,
// counts, multiples and amounts alike. The evaluator then refused each one ("a
// restatement cannot change the unit"), nothing resolved, the prose's references rendered
// to nothing, and every recommendation of the run was dropped: zero recommendations from
// six eligible insights.
//
// Adopting is not converting. The value is the source's printed value either way; only
// the notation it renders in changes, and it changes to the one the number was checked
// in -- which is exactly what the refusal was protecting. A `sum` takes its operands'
// notation only when it declared none of its own (empty or plain) and the operands all
// agree; a sum across notations stays refused.
func adoptReferencedUnits(rec *models.Recommendation, ix figureRefIndex) {
	for i := range rec.Figures {
		f := &rec.Figures[i]
		unit, ok := referencedUnit(f.Refs, ix)
		if !ok || sameNotation(f.Unit, unit) {
			continue
		}
		switch f.Kind {
		case models.FigureRefKind:
			if len(f.Refs) != 1 {
				continue
			}
		case models.FigureSum:
			if notationName(f.Unit) != models.UnitPlain {
				continue
			}
		default:
			continue
		}
		applog.WithFields(applog.Fields{
			"recommendation": rec.Title,
			"figure":         f.ID,
			"declared_unit":  notationName(f.Unit),
			"adopted_unit":   notationName(unit),
		}).Info("Recommendation figure takes the unit of the insight figure it restates")
		f.Unit = unit
	}
}

// referencedUnit returns the one notation every resolvable reference shares, or false
// when none resolves or they disagree.
func referencedUnit(refs []models.FigureRef, ix figureRefIndex) (string, bool) {
	unit, have := "", false
	for _, r := range refs {
		rv, found := ix[r.Insight][r.Figure]
		if !found || !rv.found {
			continue
		}
		if !have {
			unit, have = rv.unit, true
			continue
		}
		if !sameNotation(unit, rv.unit) {
			return "", false
		}
	}
	return unit, have
}
