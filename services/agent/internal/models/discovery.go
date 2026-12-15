package models

import (
	"bytes"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"

	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	valmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models/validation"
)

// InsightValidation is an alias for the shared validation type in
// libs/go-common/models/validation so the agent and the API see one
// struct on the wire.
type InsightValidation = valmodels.InsightValidation

// DiscoveryResult represents the complete output of a discovery run.
// Every LLM interaction is stored for traceability and fine-tuning.
type DiscoveryResult struct {
	ID        string `bson:"_id,omitempty" json:"id"`
	ProjectID string `bson:"project_id" json:"project_id"`
	// WarehouseID is the datasource this discovery ran against (multi-warehouse).
	// Empty for legacy / single-warehouse runs. The originating warehouse of
	// every insight + SQL example flows from here (fine-tuning routes its SQL
	// validation to the right datasource by it).
	WarehouseID string `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`

	// RunID is the discovery run that produced this result.
	//
	// The link used to be one-way — DiscoveryRun.DiscoveryID points here,
	// nothing pointed back — so "which discoveries did this run produce"
	// had no answer. A resumed run needs it twice over: to retire the
	// partial result its previous attempt left behind, and to keep that
	// partial result out of its own "previously discovered, do not
	// re-tread" context.
	//
	// Empty on every document written before resume shipped, which every
	// reader treats as "not this run" — the correct answer for a historical
	// result.
	RunID string `bson:"run_id,omitempty" json:"run_id,omitempty"`

	// Attempt is which attempt of RunID produced this result.
	//
	// It bounds retirement. A resumed run's previous attempt may still be
	// alive and finishing its own cleanup, and that cleanup deletes by
	// run_id — so without an attempt to compare, an earlier attempt arriving
	// late deletes the result of the attempt that superseded it. Claiming the
	// terminal write proves ownership at the write, not at the detached
	// cleanup that follows it, which can lag arbitrarily.
	//
	// Absent on every document written before this existed, which decodes to
	// 0 and is read as attempt 1 — the same equivalence attemptFilter
	// encodes, and the right answer for a result produced before resume.
	Attempt int `bson:"attempt,omitempty" json:"attempt,omitempty"`

	Domain        string    `bson:"domain" json:"domain"`
	Category      string    `bson:"category" json:"category"`
	DiscoveryDate time.Time `bson:"discovery_date" json:"discovery_date"`

	RunType        string   `bson:"run_type" json:"run_type"`                                   // "full" or "partial"
	AreasRequested []string `bson:"areas_requested,omitempty" json:"areas_requested,omitempty"` // for partial runs

	TotalSteps int           `bson:"total_steps" json:"total_steps"`
	Duration   time.Duration `bson:"duration" json:"duration"`

	Schemas map[string]TableSchema `bson:"schemas,omitempty" json:"schemas,omitempty"`

	// Final outputs
	Insights        []Insight        `bson:"insights" json:"insights"`
	Recommendations []Recommendation `bson:"recommendations" json:"recommendations"`
	Summary         Summary          `bson:"summary" json:"summary"`

	// Complete LLM dialog logs were previously embedded here as
	// ExplorationLog / AnalysisLog / RecommendationLog / ValidationLog
	// arrays. A 97-step run on a wide warehouse blew past the 16MB BSON
	// document limit ("an inserted document is too large"), killing the
	// discovery save. The logs now live in dedicated per-step
	// collections — see DiscoveryLogRepository (discovery_exploration_steps,
	// discovery_analysis_steps, discovery_validation_results,
	// discovery_recommendation_log) — keyed by this discovery's _id. The
	// dashboard hydrates them through paginated GET endpoints rather than
	// re-reading the parent doc.

	CreatedAt time.Time `bson:"created_at" json:"created_at"`
	UpdatedAt time.Time `bson:"updated_at" json:"updated_at"`
}

// TableSchema represents a warehouse table's schema.
type TableSchema struct {
	TableName    string                   `bson:"table_name" json:"table_name"`
	RowCount     int64                    `bson:"row_count" json:"row_count"`
	Columns      []ColumnInfo             `bson:"columns" json:"columns"`
	KeyColumns   []string                 `bson:"key_columns" json:"key_columns"`
	Metrics      []string                 `bson:"metrics" json:"metrics"`
	Dimensions   []string                 `bson:"dimensions" json:"dimensions"`
	SampleData   []map[string]interface{} `bson:"sample_data,omitempty" json:"sample_data,omitempty"`
	DiscoveredAt time.Time                `bson:"discovered_at" json:"discovered_at"`
}

// ColumnInfo represents a single column's metadata.
type ColumnInfo struct {
	Name     string `bson:"name" json:"name"`
	Type     string `bson:"type" json:"type"`
	Nullable bool   `bson:"nullable" json:"nullable"`
	Category string `bson:"category" json:"category"` // primary_key, time, metric, dimension
}

// ---------------------------------------------------------------------------
// Insight & Recommendation (final outputs)
// ---------------------------------------------------------------------------

// Insight is a domain-agnostic discovered pattern or finding.
type Insight struct {
	ID           string `bson:"id" json:"id"`
	AnalysisArea string `bson:"analysis_area" json:"analysis_area"` // "churn", "levels", etc.
	Name         string `bson:"name" json:"name"`
	Description  string `bson:"description" json:"description"`
	// DescriptionMd is the GitHub-Flavored Markdown rendition of Description,
	// authored by the analysis LLM. Description is the plain-text reduction
	// derived from it at parse time (raw, for API consumers / previews /
	// embeddings); DescriptionMd is empty when the description carries no
	// formatting and on legacy documents.
	DescriptionMd string `bson:"description_md,omitempty" json:"description_md,omitempty"`
	// Severity is the derived severity BAND -- high, medium or low -- written
	// by the scorer from grounded magnitude x area weight rather than
	// authored by the model. The key stays `severity` in BSON because it is a
	// live Qdrant match filter and sits inside the dedup embedding text;
	// changing how it is POPULATED keeps every consumer working.
	//
	// There is no `critical` any more. That word is the top PRIORITY tier
	// now, which is what the matrix calls it; a document written before this
	// carries `critical` here and is rendered as a legacy value, never
	// re-interpreted as a tier.
	//
	// json:"-" is the second defence, and it is doing real work for the
	// reason Confidence's is: a project snapshots its area prompts at
	// creation and a pack's seeds are never overwritten on upgrade, so
	// existing deployments keep asking the model for this field forever.
	// Under json:"-" a volunteered `"severity": "critical"` is an unknown
	// field the decoder ignores, rather than one that could fail the whole
	// insight and silently zero the area's insights (the issue-#342 failure).
	Severity string `bson:"severity" json:"-"`

	AffectedCount int `bson:"affected_count" json:"affected_count"`

	// RiskScore is the derived severity score -- the continuous number behind
	// Scoring.SeverityBand, clamped to [0, 1] so the readers that print it as
	// a percentage keep working. Derived and json:"-" for the reasons above.
	RiskScore float64 `bson:"risk_score" json:"-"`

	// Confidence is the derived confidence score -- the continuous number
	// behind Scoring.ConfidenceBand, repopulated by the scorer rather than
	// authored by the model. The key stays `confidence` in BSON because it is
	// a live Qdrant payload field and the sort key on two dashboard pages;
	// changing how it is POPULATED keeps every consumer working.
	//
	// json:"-" is the second defence, and it is doing real work. The schemas
	// no longer ask for the number, but a pack's prompts are snapshotted into
	// a project at creation and its seeds are never overwritten on upgrade, so
	// existing deployments keep asking forever. Dropping only the coercion
	// that used to read this field would have been worse than leaving it: a
	// model emitting "confidence": "0.9" would then fail the whole insight
	// decode and silently zero the area's insights, which is exactly the
	// issue-#342 failure the coercion was added for. Under json:"-" the key is
	// an unknown field and encoding/json ignores it, so the model cannot
	// author the number at all.
	//
	// The API mirror and both standalone copies keep json:"confidence": they
	// are never decoded from model output, and they serve it to clients.
	Confidence float64 `bson:"confidence" json:"-"`

	// DuplicateOf and SimilarityScore mirror the marks Phase 9 writes on the
	// denormalised copy of this insight, because the dashboard reads the
	// EMBEDDED copy: the project's insight list, its recommendation list and a
	// run's own detail page all render these, not the standalone collection, so
	// a suppression that lives only on the standalone document reaches the API
	// and none of the screens anybody looks at.
	//
	// The same fact in two places, written by one function in one pass — and a
	// document is marked at most once, by the run that produced it, so the two
	// copies cannot drift apart afterwards. The alternative was to re-point
	// three pages at the standalone endpoints, which would also have had to
	// rebuild their per-run grouping and would not have covered the run detail
	// page at all, since that page IS the record of one run's output.
	DuplicateOf string `bson:"duplicate_of,omitempty" json:"duplicate_of,omitempty"`
	// StandsOnAdjudication marks a finding the consolidation adjudicator
	// decided must not be folded: it asked for the survivor's description to
	// be rewritten to carry this finding's figure, segment or caveat, and
	// nothing rewrites a survivor, so folding it would suppress exactly that
	// detail behind text which does not state it.
	//
	// A property of the FINDING rather than of a pair, which is what makes it
	// hold. The same decision expressed as a protected pair had to be
	// consulted at every site that writes a mark, with ids that change as
	// marks are written — and review found three ways past it: a fold
	// redirected through a third document, the community fallback choosing a
	// different canonical, and a pause and resume, after which the pairs were
	// gone because they only ever lived in memory. This travels with the
	// insight, through the area draft and the checkpoint, so none of those
	// reach it.
	StandsOnAdjudication bool    `bson:"stands_on_adjudication,omitempty" json:"stands_on_adjudication,omitempty"`
	SimilarityScore      float64 `bson:"similarity_score,omitempty" json:"similarity_score,omitempty"`

	// Flexible domain-specific metrics
	Metrics    map[string]interface{} `bson:"metrics,omitempty" json:"metrics,omitempty"`
	Indicators []string               `bson:"indicators,omitempty" json:"indicators,omitempty"`

	TargetSegment string `bson:"target_segment,omitempty" json:"target_segment,omitempty"`

	// Source exploration steps that this insight is based on.
	// Set by the LLM during analysis — cites which exploration queries it used.
	SourceSteps []int `bson:"source_steps,omitempty" json:"source_steps,omitempty"`

	// ExternalSources are the outside web pages among the cited steps (a
	// web_search or web_fetch step). Derived from SourceSteps like Quality,
	// never authored: a finding resting on the web says so wherever it is
	// shown, and a web page is never counted as the project's data.
	ExternalSources []gomodels.WebSource `bson:"external_sources,omitempty" json:"external_sources,omitempty"`

	// Quality is the union of the caveats carried by the steps this insight
	// was drawn from — what the sources said about how faithful that evidence
	// was.
	//
	// Derived from SourceSteps rather than authored, because the model cannot
	// be relied on to carry it: an insight computed from withheld rows reads
	// exactly like one computed from complete rows, and a model that failed to
	// mention the caveat would produce a finding indistinguishable from a
	// sound one. Deriving it means the label survives regardless of what the
	// model wrote.
	// The JSON name is deliberately not "quality". Insights are decoded from
	// model output with the standard decoder, so a key matching this tag would
	// be read straight into the field — letting the model author the very
	// label whose point is that it is derived. Worse, "quality" is an obvious
	// thing for a model to emit unprompted, and a scalar such as
	// "quality": "high" would fail the decode and drop the whole insight.
	// Under a name the prompt never mentions, such a key is an unknown field
	// and is ignored.
	Quality []gowarehouse.QualityCaveat `bson:"quality,omitempty" json:"evidence_quality,omitempty"`

	// QuantifierClaims is the model's declaration of what each of this
	// insight's quantifier statements rests on -- the step, column and
	// predicate behind an "only", a rank, a monotonic trend or a count.
	//
	// Authored, unlike Quality, and deliberately so. The observed failure is
	// not that the model cannot see the rows: it had all seventeen inline and
	// still mis-ranked one on a column the table was not sorted by. What it
	// cannot reliably do is check. Listing the claim it just wrote is
	// mechanical; evaluating the predicate over every row is not, so only the
	// evaluation is taken away from it.
	QuantifierClaims []QuantifierClaim `bson:"quantifier_claims,omitempty" json:"quantifier_claims,omitempty"`

	// QuantifierVerdicts is what Go concluded about each declared claim.
	//
	// The JSON name is deliberately not "quantifier_verdicts", for the reason
	// Quality's is not "quality". Insights are decoded from model output with
	// the standard decoder, so a key matching this tag would be read straight
	// into the field -- letting the model author the very verdict whose point
	// is that the model did not reach it. And the analysis prompt now asks for
	// `quantifier_claims` by name, which makes a sibling `quantifier_verdicts`
	// the obvious next key for a model to volunteer. Under a name no prompt
	// mentions it is an unknown field and is ignored.
	//
	// attachQuantifierVerdicts also clears the field before it writes. Two
	// defences for one hole, because the cost of the model marking its own
	// work is that every measurement built on these verdicts is worthless.
	//
	// Kept out of Validation on purpose: that slot belongs to the verifier and
	// refuter, and the two have to stay independent or a comparison between
	// them measures nothing.
	QuantifierVerdicts []QuantifierVerdict `bson:"quantifier_verdicts,omitempty" json:"evidence_checks,omitempty"`

	// Figures are the numbers this insight states, emitted as data: the value, the
	// arithmetic over the evidence that produced it, and how it should be written. The
	// prose carries a reference -- "{{f1}} of 1997 revenue" -- and Go renders it.
	//
	// Authored, and the indirection is the point: no number in an insight is ever
	// recovered by parsing its prose. Three earlier designs did parse it and each failed
	// at the parse rather than at the checking -- a regex enumerator at 7-14% precision,
	// a precision read back out of a figure's own text that took "5.0% of $34.86B" to
	// mean five, and a prose-to-data match at 1% tolerance that could not separate 21 of
	// the declared figure pairs in one sample.
	Figures []Figure `bson:"figures,omitempty" json:"figures,omitempty"`

	// FigureVerdicts is what Go concluded about each figure's declared arithmetic.
	//
	// The JSON name is deliberately not "figure_verdicts", for the reason
	// QuantifierVerdicts' is not "quantifier_verdicts": insights are decoded from model
	// output with the standard decoder, so a key matching this tag would be read straight
	// into the field, letting the model author the verdict whose whole point is that the
	// model did not reach it. attachFigureVerdicts also clears the field before writing.
	FigureVerdicts []FigureVerdict `bson:"figure_verdicts,omitempty" json:"evidence_figures,omitempty"`

	// FigureCorrections records figures whose value Go replaced with the one their own
	// declared arithmetic produced. Derived, and under a tag no prompt mentions.
	FigureCorrections []FigureCorrection `bson:"figure_corrections,omitempty" json:"evidence_figure_corrections,omitempty"`

	// FigureTemplate keeps the prose as authored, references intact, after the rendered
	// text has been written into Name, Description and Indicators.
	//
	// Those rendered fields are what every reader downstream consumes, so none of them
	// has to know this format exists. The template is the audit trail: it is what makes
	// it checkable after the fact that a number in the prose came from a declaration
	// rather than from the model typing one.
	FigureTemplate *FigureTemplate `bson:"figure_template,omitempty" json:"evidence_figure_template,omitempty"`

	// Repair records what bounded repair did to this insight after a claim of
	// its own came back refuted: which sentences were corrected, which were
	// removed, and how many corrective rounds that cost. Nil on the happy path,
	// which is nearly every insight -- repair only runs on one whose declared
	// claim its own evidence contradicts.
	//
	// The tag is `evidence_repair` for the reason the two above it are not
	// `quality` and `quantifier_verdicts`: the model must not be able to author
	// the record of its own correction.
	Repair *InsightRepair `bson:"repair,omitempty" json:"evidence_repair,omitempty"`

	// Scoring is the derived grade: the confidence band, the score behind it,
	// the reason in plain words, and every deduction the validation verdict's
	// base took. Written by the scorer at the end of each analysis area, after
	// the quality label it reads and before the area's checkpoint.
	//
	// Nil means the document was written before the scorer existed, which is
	// what makes it the legacy marker -- a value type would make "never
	// scored" indistinguishable from "scored to zero".
	//
	// The tag is `evidence_scoring` rather than `scoring` for the reason
	// Quality's is not `quality`: insights are decoded from model output with
	// the standard decoder, so a key matching this tag would be read straight
	// into the field, letting the model author the grade whose whole point is
	// that the model did not reach it. A plain "scoring" is an obvious key for
	// a model to volunteer, and a scalar one ("scoring": "high") would fail
	// the decode and drop the whole insight. The scorer also clears the field
	// before it writes -- two defences, as with the quantifier verdicts.
	Scoring *Scoring `bson:"scoring,omitempty" json:"evidence_scoring,omitempty"`

	SQLMetadata  *SQLMetadata `bson:"sql_metadata,omitempty" json:"sql_metadata,omitempty"`
	DiscoveredAt time.Time    `bson:"discovered_at" json:"discovered_at"`

	// Validation result (populated after warehouse verification)
	Validation *InsightValidation `bson:"validation,omitempty" json:"validation,omitempty"`
}

// UnmarshalJSON decodes an insight tolerantly. Like the recommendation decoder,
// it coerces the numeric and list fields that smaller/open models frequently
// emit with the wrong JSON type — affected_count as a string ("1200"),
// source_steps as string-typed or single values, and indicators as a bare
// string instead of a list. Under strict decoding a single off-typed field
// failed the whole insight and — because the analysis batch was decoded in one
// shot — silently zeroed the area's insights (the insight analogue of the
// recommendation loss fixed in issue #342). It reuses the recommendation
// coercion helpers, so valid input (Opus, GPT) decodes to identical values.
//
// `confidence`, `severity` and `risk_score` are deliberately NOT in that list.
// All three are derived now, and under json:"-" each key is an unknown field —
// so a model emitting "risk_score": "0.9" is ignored rather than failing the
// insight, which is the same protection the coercion gave and a stronger
// statement besides. The prompts cannot be relied on to stop asking: a project
// snapshots its area prompts at creation, so an existing deployment keeps
// sending the old contract indefinitely.
//
// Only JSON decoding is customized; BSON is unaffected, so persisted insights
// read back unchanged.
func (in *Insight) UnmarshalJSON(data []byte) error {
	type alias Insight
	aux := &struct {
		AffectedCount json.RawMessage `json:"affected_count"`
		SourceSteps   json.RawMessage `json:"source_steps"`
		Indicators    json.RawMessage `json:"indicators"`
		*alias
	}{alias: (*alias)(in)}
	if err := json.Unmarshal(data, aux); err != nil {
		return err
	}
	in.AffectedCount = coerceFlexInt(aux.AffectedCount)
	in.SourceSteps = coerceFlexIntSlice(aux.SourceSteps)
	in.Indicators = coerceStringSlice(aux.Indicators)
	return nil
}

// Recommendation is an actionable suggestion based on discovered insights.
type Recommendation struct {
	ID          string `bson:"id" json:"id"`
	Category    string `bson:"category" json:"category"`
	Title       string `bson:"title" json:"title"`
	Description string `bson:"description" json:"description"`
	// DescriptionMd is the GitHub-Flavored Markdown rendition of Description.
	// Description stays plain text; DescriptionMd is empty when unformatted
	// and on legacy documents.
	DescriptionMd string `bson:"description_md,omitempty" json:"description_md,omitempty"`

	// Priority is the derived priority, projected onto the 1 (highest) to 5
	// (lowest) integer this field has always carried, from the tier in
	// Scoring.PriorityTier. Repopulated rather than repurposed: the field is
	// documented, served and rendered on that scale, so the tier order is
	// preserved inside it and 5 is left unused.
	//
	// json:"-" and no coercion, for the reason Severity's are: the field is
	// derived, the prompts of an existing project keep asking for it, and an
	// ignored key cannot fail the document.
	Priority int `bson:"priority" json:"-"`

	// Severity is inherited from the insights this recommendation cites --
	// the highest of them -- rather than measured from its own figures, which
	// are restatements of theirs. Derived, and json:"-" for the same reason.
	Severity string `bson:"severity,omitempty" json:"-"`

	TargetSegment string `bson:"target_segment" json:"target_segment"`
	SegmentSize   int    `bson:"segment_size" json:"segment_size"`

	// DuplicateOf and SimilarityScore mirror Phase 9's marks, for the reason
	// given on Insight: the dashboard renders the embedded copy.
	DuplicateOf     string  `bson:"duplicate_of,omitempty" json:"duplicate_of,omitempty"`
	SimilarityScore float64 `bson:"similarity_score,omitempty" json:"similarity_score,omitempty"`

	ExpectedImpact    Impact   `bson:"expected_impact" json:"expected_impact"`
	Actions           []string `bson:"actions" json:"actions"`
	RelatedInsightIDs []string `bson:"related_insight_ids,omitempty" json:"related_insight_ids,omitempty"`

	// Confidence is derived from this recommendation's own validation verdict,
	// tagged json:"-" for the reason Insight.Confidence is. See there.
	Confidence float64   `bson:"confidence" json:"-"`
	CreatedAt  time.Time `bson:"created_at" json:"created_at"`

	// Figures are the numbers this recommendation states, emitted as data rather
	// than typed into the prose -- the same format the insights use, with the one
	// grammar a recommendation can actually support.
	//
	// A recommendation is shown the insights and no warehouse rows, so it cannot
	// declare arithmetic over a step. Every figure here points at a figure an
	// insight already declared and Go already checked: `ref` restates one, `sum`
	// totals several. That covers what recommendations do with numbers -- over four
	// adjudicated runs, 602 of 638 numerals in recommendation prose were
	// restatements of an insight's number, and the one class of fresh arithmetic
	// that shipped a false number was a total over bands.
	Figures []Figure `bson:"figures,omitempty" json:"figures,omitempty"`

	// FigureVerdicts is what Go concluded about each figure's references.
	//
	// The tag is `evidence_figures` rather than `figure_verdicts` for the reason the
	// insight's is: the model must not be able to author the record of its own
	// check. A verdict decoded off the model's own output would read as Go's.
	FigureVerdicts []FigureVerdict `bson:"figure_verdicts,omitempty" json:"evidence_figures,omitempty"`

	// FigureCorrections records figures whose value Go replaced with the one the
	// references produced. Unlike the insight pass this is not a rare event, and it
	// is not meant to be: Go renders what Go computed from the references, so a
	// declared value that disagrees is recorded here rather than shipped.
	FigureCorrections []FigureCorrection `bson:"figure_corrections,omitempty" json:"evidence_figure_corrections,omitempty"`

	// FigureTemplate keeps the prose as authored, references intact, after the
	// rendered text has been written into the fields above it.
	FigureTemplate *RecommendationFigureTemplate `bson:"figure_template,omitempty" json:"evidence_figure_template,omitempty"`

	// Validation is the verifier+refuter verdict attached after the
	// orchestrator's recommendation-validation phase runs. Nil on
	// legacy docs.
	Validation *InsightValidation `bson:"validation,omitempty" json:"validation,omitempty"`

	// Scoring is the derived grade, from this recommendation's OWN verdict --
	// not inherited from the insights it cites. Same shape, same nil-means-
	// legacy rule and same `evidence_scoring` tag as the insight's; see there.
	//
	// Two of the five deductions can never fire here, and correctly so: a
	// recommendation is shown insights rather than warehouse rows, so it
	// carries no source-quality caveats and declares no quantifier claims.
	Scoring *Scoring `bson:"scoring,omitempty" json:"evidence_scoring,omitempty"`
}

// UnmarshalJSON decodes a recommendation tolerantly. Beyond the tolerant
// Impact decoding, it coerces `segment_size` when a model emits it as a string
// (including thousands separators) — a common, model-independent behaviour
// that, under strict decoding, failed the whole recommendation and (because
// the batch was decoded in one shot) silently zeroed the run's
// recommendations (issue #342).
//
// `confidence`, `priority` and `severity` are not coerced, because none of
// them is read: all three are derived and tagged json:"-", so a string-typed
// one is an unknown field the decoder ignores. The coercion that used to read
// descriptive priority words ("high", "critical", "P2") went with the ask —
// keeping a parser for a field nothing reads would be keeping the shape of the
// old contract after the contract changed.
//
// Only JSON decoding is customized; BSON is unaffected, so persisted
// recommendations read back unchanged.
func (r *Recommendation) UnmarshalJSON(data []byte) error {
	type alias Recommendation
	aux := &struct {
		SegmentSize json.RawMessage `json:"segment_size"`
		*alias
	}{alias: (*alias)(r)}
	if err := json.Unmarshal(data, aux); err != nil {
		return err
	}
	r.SegmentSize = coerceFlexInt(aux.SegmentSize)
	return nil
}

// coerceFlexInt reads an int that may arrive as a number or a numeric string
// (thousands separators tolerated). Unparseable input yields 0.
func coerceFlexInt(raw json.RawMessage) int {
	if f, ok := flexNumber(raw); ok {
		return int(f)
	}
	return 0
}

// flexNumber parses a JSON number or numeric string into a finite float64.
// Non-finite values (NaN/Inf, which strconv.ParseFloat accepts from strings
// like "NaN"/"Inf") are rejected — storing one would later break JSON
// serialization of the whole discovery ("json: unsupported value: NaN").
func flexNumber(raw json.RawMessage) (float64, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return 0, false
	}
	if raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return 0, false
		}
		s = strings.ReplaceAll(strings.TrimSpace(s), ",", "")
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
		return n, true
	}
	return 0, false
}

// coerceFlexIntSlice reads a []int that may arrive as a JSON array of numbers
// or numeric strings (["1","2"] / [1,2]), a single number or numeric string, or
// a comma-joined string ("1,2,3"). Unparseable elements are skipped. A JSON
// null or empty input yields nil. Used for insight source_steps, which smaller
// models often emit with string-typed elements or as a single value. A valid
// array of numbers decodes to the identical slice.
func coerceFlexIntSlice(raw json.RawMessage) []int {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	if raw[0] == '[' {
		var elems []json.RawMessage
		if json.Unmarshal(raw, &elems) != nil {
			return nil
		}
		out := make([]int, 0, len(elems))
		for _, e := range elems {
			if f, ok := flexNumber(e); ok {
				out = append(out, int(f))
			}
		}
		return out
	}
	if raw[0] == '"' {
		// A single numeric string ("5") or a comma-joined list ("1,2,3").
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		out := make([]int, 0)
		for _, p := range strings.Split(s, ",") {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			if f, err := strconv.ParseFloat(p, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
				out = append(out, int(f))
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	}
	if f, ok := flexNumber(raw); ok {
		return []int{int(f)}
	}
	return nil
}

// coerceStringSlice reads a []string that may arrive as a JSON array of strings,
// a single bare string (wrapped into a one-element slice), or an array mixing
// strings with numbers (numbers keep their JSON text). A JSON null or empty
// input yields nil. Used for insight indicators, which smaller models sometimes
// emit as a single string instead of a list. A valid array of strings decodes
// to the identical slice.
func coerceStringSlice(raw json.RawMessage) []string {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	if raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		return []string{s}
	}
	if raw[0] == '[' {
		var elems []json.RawMessage
		if json.Unmarshal(raw, &elems) != nil {
			return nil
		}
		out := make([]string, 0, len(elems))
		for _, e := range elems {
			e = bytes.TrimSpace(e)
			if len(e) == 0 || string(e) == "null" {
				continue
			}
			var s string
			if json.Unmarshal(e, &s) == nil {
				out = append(out, s)
				continue
			}
			// Non-string scalar (number/bool): keep its JSON text so the
			// indicator isn't silently lost.
			out = append(out, string(e))
		}
		return out
	}
	// Bare non-string scalar (number/bool): stringify into a one-element slice.
	return []string{string(raw)}
}

// Impact represents the expected impact of a recommendation.
type Impact struct {
	Metric               string  `bson:"metric" json:"metric"`
	EstimatedImprovement string  `bson:"estimated_improvement" json:"estimated_improvement"`
	Reasoning            string  `bson:"reasoning" json:"reasoning"`
	ReturnRate           float64 `bson:"return_rate,omitempty" json:"return_rate,omitempty"`
	ConversionRate       float64 `bson:"conversion_rate,omitempty" json:"conversion_rate,omitempty"`
	EstimatedValue       float64 `bson:"estimated_value,omitempty" json:"estimated_value,omitempty"`
	TotalValue           float64 `bson:"total_value,omitempty" json:"total_value,omitempty"`
}

// UnmarshalJSON decodes expected_impact tolerantly: it accepts either the
// Impact object or a bare JSON string. Several LLMs describe the expected
// impact as prose (e.g. "improves utilization accuracy and revenue
// forecasting") instead of the structured object; strict decoding of a
// string into this struct fails and — because the whole recommendation
// envelope is decoded in one shot — used to discard the entire batch of
// recommendations (issue #342). A bare string is coerced into
// Impact{Reasoning: <string>}, which is the free-text field that flows into
// the embedding text and the validation digest, so the prose is preserved
// end-to-end rather than dropped.
//
// A JSON null leaves the zero value. Any other shape (number, array, …)
// returns the decode error so the offending recommendation is skipped
// per-item by the recommendation parser rather than silently accepted.
//
// Only JSON decoding is customized; BSON decoding of persisted documents is
// unaffected (the driver uses the struct tags), so already-stored impacts
// read back exactly as before.
func (im *Impact) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*im = Impact{Reasoning: s}
		return nil
	}
	// Object form. Decode through an alias type so this method is not called
	// recursively (the alias has no UnmarshalJSON).
	type impactAlias Impact
	var a impactAlias
	if err := json.Unmarshal(data, &a); err != nil {
		return err
	}
	*im = Impact(a)
	return nil
}

// Summary holds the executive summary of a discovery run.
type Summary struct {
	Date                 time.Time `bson:"date" json:"date"`
	Text                 string    `bson:"text" json:"text"`
	KeyFindings          []string  `bson:"key_findings" json:"key_findings"`
	TopRecommendations   []string  `bson:"top_recommendations" json:"top_recommendations"`
	TotalInsights        int       `bson:"total_insights" json:"total_insights"`
	TotalRecommendations int       `bson:"total_recommendations" json:"total_recommendations"`
	QueriesExecuted      int       `bson:"queries_executed" json:"queries_executed"`
	Errors               []string  `bson:"errors,omitempty" json:"errors,omitempty"`
}

// ---------------------------------------------------------------------------
// LLM Dialog Logs (for traceability and fine-tuning)
// ---------------------------------------------------------------------------

// ExplorationStep represents a single step in the autonomous exploration loop.
// Captures the complete LLM dialog for each step.
type ExplorationStep struct {
	Step      int       `bson:"step" json:"step"`
	Timestamp time.Time `bson:"timestamp" json:"timestamp"`
	// WarehouseID is the datasource this step queried (multi-warehouse). Empty
	// for legacy / single-warehouse runs; carried so each SQL example can be
	// tagged with the datasource it must be validated against.
	WarehouseID string `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`

	// LLM decision
	Action       string `bson:"action" json:"action"` // query_data, lookup_schema, search_tables, complete, complete_rejected
	Thinking     string `bson:"thinking" json:"thinking"`
	QueryPurpose string `bson:"query_purpose,omitempty" json:"query_purpose,omitempty"`

	// Outside-world step (action = web_search or web_fetch): what the model
	// asked the web, what it was shown, and the pages that came back. Never
	// the project's data — kept apart from Query and QueryResult so nothing
	// that checks a finding against the warehouse ever reads it as such.
	WebInput   string               `bson:"web_input,omitempty" json:"web_input,omitempty"`
	WebResult  string               `bson:"web_result,omitempty" json:"web_result,omitempty"`
	WebSources []gomodels.WebSource `bson:"web_sources,omitempty" json:"web_sources,omitempty"`

	// Query execution (if action = query_data)
	//
	// Query is the statement the MODEL PROPOSED. It is not necessarily the
	// statement that produced QueryResult -- see QueryExecuted.
	Query string `bson:"query,omitempty" json:"query,omitempty"`

	// QueryExecuted is the statement that actually ran, when the self-healing
	// fixer rewrote the proposal. Empty when the proposal ran unchanged, which
	// is why every reader should go through EffectiveQuery() rather than
	// choosing between the two fields itself.
	//
	// Both are kept because they answer different questions. The proposal is
	// what the model wrote, and that is the training signal -- a run where every
	// statement had to be repaired is a fact about the model worth keeping.
	// QueryExecuted is what the warehouse answered, and that is the only
	// statement that explains the rows.
	//
	// The gap between them is not cosmetic. A repair can change the semantics
	// of the answer: an observed run had APPROX_QUANTILES(x,4)[OFFSET(2)]
	// rewritten to PERCENTILE_CONT(0.5) WITHIN GROUP -- an approximate median
	// replaced by an exact one -- and a BigQuery UNNEST rewritten into a
	// different grouping. Anything that grounds a claim on "the SQL that
	// produced this evidence" and reads Query is grounding it on a statement
	// the warehouse rejected.
	QueryExecuted   string                   `bson:"query_executed,omitempty" json:"query_executed,omitempty"`
	QueryResult     []map[string]interface{} `bson:"query_result,omitempty" json:"query_result,omitempty"`
	RowCount        int                      `bson:"row_count,omitempty" json:"row_count,omitempty"`
	ExecutionTimeMs int64                    `bson:"execution_time_ms,omitempty" json:"execution_time_ms,omitempty"`

	// CompactResult is the deterministic digest of QueryResult, built
	// once at exploration time so the analysis phase can render a
	// fixed-size summary instead of inlining every row. Pointer so a
	// step that didn't run a query (lookup_schema, complete_rejected)
	// serializes without an empty digest field.
	CompactResult *gomodels.CompactResult `bson:"compact_result,omitempty" json:"compact_result,omitempty"`

	// Quality carries what the source said about how faithful this step's
	// result is to the query that produced it — rows withheld, values
	// sampled, a tail truncated, fields restricted.
	//
	// Stored on the step because that is the only place it is knowable. The
	// query succeeded and the rows look complete; nothing later in the
	// pipeline can re-derive that some of them were withheld. An analysis
	// reading these rows without this would compute a share of a population
	// it cannot see, and report it as a finding.
	//
	// Empty for every SQL warehouse, which answers exactly what was asked or
	// fails.
	Quality []gowarehouse.QualityCaveat `bson:"quality,omitempty" json:"quality,omitempty"`

	// Error handling
	Error       string `bson:"error,omitempty" json:"error,omitempty"`
	FixAttempts int    `bson:"fix_attempts,omitempty" json:"fix_attempts,omitempty"`
	Fixed       bool   `bson:"fixed,omitempty" json:"fixed,omitempty"`

	// FixHistory is the per-attempt log produced when an initial query
	// failed and the self-healing path called the LLM to repair the SQL.
	// One entry per fix call: the prompt sent, the raw response, the
	// broken SQL, the proposed fix, the warehouse error that triggered
	// the call, and the token / latency accounting.
	//
	// Both successful and failed fix calls are recorded — failed
	// attempts (LLM transport error, unparseable response, post-fix
	// security-filter rejection) carry FixAttempt.FixerError set, and
	// the executor did NOT retry the warehouse with those proposals.
	// Successful (applied) attempts have FixerError empty.
	//
	// FixAttempts counts only applied attempts (those that resulted in
	// a warehouse retry) — so `FixAttempts <= len(FixHistory)`, with
	// the gap being failed-fixer rows. FixAttempts is retained as a
	// fast scalar for dashboards that only need to ask "did self-heal
	// kick in for this step".
	FixHistory []FixAttempt `bson:"fix_history,omitempty" json:"fix_history,omitempty"`

	// Complete LLM dialog (for fine-tuning)
	LLMRequest  string `bson:"llm_request" json:"llm_request"`   // full prompt sent to LLM
	LLMResponse string `bson:"llm_response" json:"llm_response"` // full response from LLM
	TokensIn    int    `bson:"tokens_in,omitempty" json:"tokens_in,omitempty"`
	TokensOut   int    `bson:"tokens_out,omitempty" json:"tokens_out,omitempty"`
	DurationMs  int64  `bson:"duration_ms,omitempty" json:"duration_ms,omitempty"`

	IsInsight bool `bson:"is_insight" json:"is_insight"`
}

// EffectiveQuery is the statement that produced this step's rows: the repaired
// one when the fixer rewrote the model's proposal, otherwise the proposal
// itself.
//
// Every consumer that treats a step's SQL as evidence -- the analysis prompt,
// the verifier's cited-step rendering, the live status feed -- reads this.
// Consumers that use SQL only as retrieval text (the per-run vector index, the
// step picker's table signature and dedupe key) deliberately still read Query:
// switching them would change which evidence reaches analysis, and no defect
// asks for that. The picker already strips identifier quoting, so the two agree
// on table names regardless.
func (s ExplorationStep) EffectiveQuery() string {
	if s.QueryExecuted != "" {
		return s.QueryExecuted
	}
	return s.Query
}

// FixAttempt is the per-attempt record produced by the self-healing SQL
// fix loop. The exploration engine fills one entry per LLM call the
// fixer made for a given step — including unsuccessful attempts (where
// the proposed SQL still failed) so downstream tooling has visibility
// into the full repair trajectory, not just the last call.
type FixAttempt struct {
	// Step is the parent ExplorationStep.Step number, duplicated here so
	// a flattened export of FixAttempt rows is self-contained without
	// joining back to the step.
	Step int `bson:"step" json:"step"`

	// Attempt is the zero-based retry index inside the step. Matches the
	// `attempt` argument the executor passes to SQLFixer.FixSQL.
	Attempt int `bson:"attempt" json:"attempt"`

	// PromptIn is the fully rendered prompt the fixer sent to the LLM
	// (system instruction + user message, concatenated as the LLM saw
	// it).
	PromptIn string `bson:"prompt_in" json:"prompt_in"`

	// ResponseOut is the raw LLM response text — before SQL extraction —
	// so consumers can see the model's full output, not just the parsed
	// SQL.
	ResponseOut string `bson:"response_out" json:"response_out"`

	// SQLBefore is the broken SQL handed to the fixer.
	SQLBefore string `bson:"sql_before" json:"sql_before"`

	// SQLAfter is the SQL the fixer proposed. Whether it ran cleanly is
	// determined by the subsequent attempt: if attempt N's SQLAfter is
	// attempt N+1's SQLBefore, the proposal still failed; if it's the
	// final attempt and the step has no Error, it succeeded. Empty when
	// the fixer failed to produce any parseable SQL (see FixerError).
	SQLAfter string `bson:"sql_after" json:"sql_after"`

	// ErrorIn is the warehouse error message that triggered this fix
	// call.
	ErrorIn string `bson:"error_in" json:"error_in"`

	// FixerError, when non-empty, captures the reason the fixer's
	// proposal was NOT applied to the next warehouse retry. Three cases
	// produce a non-empty value:
	//   - LLM transport error (network / 5xx / context cancelled).
	//   - Response-extraction failure (model returned no parseable SQL,
	//     e.g. Gemma running to max_tokens with a truncated body).
	//   - Post-fix security-filter rejection (the proposed SQL was valid
	//     but did not carry the required filter clause).
	// When empty, the proposal was applied and the warehouse was retried
	// with SQLAfter. Even with FixerError set, PromptIn / ResponseOut /
	// InputTokens / OutputTokens / DurationMs still reflect the LLM call
	// that was made (when one was made) so downstream tooling can use
	// failed attempts as negative training examples.
	FixerError string `bson:"fixer_error,omitempty" json:"fixer_error,omitempty"`

	InputTokens  int   `bson:"input_tokens,omitempty" json:"input_tokens,omitempty"`
	OutputTokens int   `bson:"output_tokens,omitempty" json:"output_tokens,omitempty"`
	DurationMs   int64 `bson:"duration_ms,omitempty" json:"duration_ms,omitempty"`

	Timestamp time.Time `bson:"timestamp" json:"timestamp"`
}

// AnalysisStep captures the complete LLM dialog for a single analysis area.
// One per analysis area (churn, engagement, levels, etc.).
// ConsolidationSummary is one area's pre-validation consolidation pass, as the
// run log records it.
//
// Folds are counted by which test PROPOSED them because the two tests find
// largely different duplicates — measured on one run, the similarity rule
// proposed 18 pairs and the figure-containment scan 16, and only 3 were the
// same pair. A drop in one of the two counts is a different failure from a
// drop in both.
type ConsolidationSummary struct {
	// Documents is how many of the run's findings the pass compared: this
	// area's, plus every earlier area's.
	Documents int `bson:"documents" json:"documents"`
	// Clusters is how many sets were put up for adjudication.
	Clusters int `bson:"clusters" json:"clusters"`
	// Folded is how many of this area's insights were marked duplicate_of a
	// canonical, and so cost the validation budget nothing.
	Folded int `bson:"folded" json:"folded"`

	ByCosine      int `bson:"by_cosine,omitempty" json:"by_cosine,omitempty"`
	ByContainment int `bson:"by_containment,omitempty" json:"by_containment,omitempty"`
	ByBoth        int `bson:"by_both,omitempty" json:"by_both,omitempty"`

	// Decider is the provider that adjudicated, or "community" when the
	// built-in rule did.
	Decider string `bson:"decider,omitempty" json:"decider,omitempty"`

	// RefusedOtherArea counts folds the adjudicator asked for against a
	// finding from an area the run had already finished. Those are left
	// standing: that document's verdict is already paid for and its mark
	// has nowhere durable to live.
	RefusedOtherArea int `bson:"refused_other_area,omitempty" json:"refused_other_area,omitempty"`
	// RefusedRecheck counts folds dropped because the claim did not hold
	// against the canonical the mark would actually have pointed at.
	// Non-zero is the chain re-check doing its job, not a fault.
	RefusedRecheck int `bson:"refused_recheck,omitempty" json:"refused_recheck,omitempty"`
	// RefusedShape counts verdicts discarded as malformed: an id outside its
	// own cluster, a canonical that is itself folded, a cycle.
	RefusedShape int `bson:"refused_shape,omitempty" json:"refused_shape,omitempty"`

	// RefusedUnmergeable counts the verdicts whose folds were left standing
	// because the verdict asked for the survivor's description to be
	// rewritten. A rewrite is requested precisely when a folded member
	// carries a figure or a caveat the survivor does not, and nothing
	// rewrites a survivor — so folding without it would suppress those
	// findings behind text that does not state them.
	RefusedUnmergeable int `bson:"refused_unmergeable,omitempty" json:"refused_unmergeable,omitempty"`
	// RefusedKept counts folds refused because the adjudicator had already
	// decided that pair stands, in another cluster of the same pass. Clusters
	// are overlapping stars, so a fallback verdict for one can propose a pair
	// a provider verdict for another explicitly preserved.
	RefusedKept int `bson:"refused_kept,omitempty" json:"refused_kept,omitempty"`
	// Kept counts the pairs the adjudicator decided are different findings,
	// recorded so the end-of-run check does not fold them on document order.
	Kept int `bson:"kept,omitempty" json:"kept,omitempty"`
	// OverBound counts clusters this area proposed past the adjudication
	// bound, which were decided by the community rule instead. Non-zero is
	// either a real finding about the playbook or a bug in the proposal step.
	OverBound int `bson:"over_bound,omitempty" json:"over_bound,omitempty"`
	// Reverted is set when the pass could not prove its own marks resolve
	// cleanly and gave them all back. Always worth an alert: it means the
	// run fell back to the end-of-run check for this area.
	Reverted bool `bson:"reverted,omitempty" json:"reverted,omitempty"`

	DurationMs int64 `bson:"duration_ms,omitempty" json:"duration_ms,omitempty"`
}

type AnalysisStep struct {
	AreaID   string    `bson:"area_id" json:"area_id"`     // "churn", "levels", etc.
	AreaName string    `bson:"area_name" json:"area_name"` // "Churn Risks", "Level Difficulty"
	RunAt    time.Time `bson:"run_at" json:"run_at"`

	// Input
	Prompt          string `bson:"prompt" json:"prompt"`                     // full analysis prompt sent
	RelevantQueries int    `bson:"relevant_queries" json:"relevant_queries"` // how many exploration queries fed in

	// QueryResultsChars is the byte size of the rendered
	// {{QUERY_RESULTS}} block. Useful for debugging prompt size and
	// cross-checking the picker's budget logic against what was
	// actually shipped.
	QueryResultsChars int `bson:"query_results_chars,omitempty" json:"query_results_chars,omitempty"`

	// SelectedSteps records which exploration steps fed this area's
	// analysis prompt and how they were picked (vector vs.
	// exact-match boost). One entry per picked step.
	SelectedSteps []SelectedStep `bson:"selected_steps,omitempty" json:"selected_steps,omitempty"`

	// DroppedSteps records steps the picker considered but excluded —
	// either below the min-score floor or trimmed for budget. The
	// dashboard's debug view surfaces this so a human reviewer can
	// see what the LLM didn't get.
	DroppedSteps []DroppedAnalysisStep `bson:"dropped_steps,omitempty" json:"dropped_steps,omitempty"`

	// LLM output
	Response   string `bson:"response" json:"response"` // full LLM response
	TokensIn   int    `bson:"tokens_in" json:"tokens_in"`
	TokensOut  int    `bson:"tokens_out" json:"tokens_out"`
	DurationMs int64  `bson:"duration_ms" json:"duration_ms"`

	// Parsed results
	Insights []Insight `bson:"insights" json:"insights"`

	// InsightsDroppedParse counts insights skipped because their individual
	// JSON object could not be decoded even after tolerant coercion (the
	// insight analogue of RecommendationsDroppedParse). Kept separate so the
	// per-item parse-failure rate can be measured per LLM provider. Omitted on
	// a clean run.
	InsightsDroppedParse int `bson:"insights_dropped_parse,omitempty" json:"insights_dropped_parse,omitempty"`

	// AnalysisParseRetries counts how many corrective re-prompts this area
	// issued after the model's first response yielded zero parseable insights
	// from a non-empty response (bounded by ANALYSIS_PARSE_MAX_RETRIES). Zero
	// on the happy path; omitted when zero.
	AnalysisParseRetries int `bson:"analysis_parse_retries,omitempty" json:"analysis_parse_retries,omitempty"`

	// Consolidation records what the pre-validation consolidation pass did
	// for this area. Nil on an area that proposed nothing, and on every area
	// of a run whose insights do not restate each other — which is the
	// signal: a fold rate that moves is the one regression this feature can
	// cause, and it is read off this field rather than reconstructed from a
	// replay.
	Consolidation *ConsolidationSummary `bson:"consolidation,omitempty" json:"consolidation,omitempty"`

	// Repair counters (E5). Every one of these is zero on an area whose
	// insights all agreed with their own evidence, which is the common case, so
	// all four are omitted on a clean run and a non-zero value is itself the
	// signal worth looking at.
	//
	// InsightsRepaired counts insights that entered repair with a refuted claim
	// and left with none.
	InsightsRepaired int `bson:"insights_repaired,omitempty" json:"insights_repaired,omitempty"`

	// FiguresCorrected counts the figures this area's check replaced with the value
	// their own declared arithmetic produced. Separate from InsightsRepaired because
	// it costs no LLM call: the correct number arrives with the refutation, and
	// correcting it is a field assignment rather than a rewrite.
	FiguresCorrected int `bson:"figures_corrected,omitempty" json:"figures_corrected,omitempty"`

	// FiguresInlined counts template fields that stated a number directly instead of
	// referencing a declared figure. Those numbers are checked by nothing, so this is
	// the measure of whether the format is being used or merely filled in.
	FiguresInlined int `bson:"figures_inlined,omitempty" json:"figures_inlined,omitempty"`

	// FigureRefsUnresolved counts references the prose made to figures it never
	// declared. Those ship as written, so a reader sees the reference rather than a
	// hole.
	FigureRefsUnresolved int `bson:"figure_refs_unresolved,omitempty" json:"figure_refs_unresolved,omitempty"`

	// FiguresValueUnreadable is the part of FigureRefsUnresolved where the model DID
	// declare the figure and put something in `value` that no number reads from -- a
	// vendor name, an ISO date. Recorded separately because the two want opposite
	// fixes: an undeclared reference is the model forgetting, this is `value` being
	// typed number with no field able to carry a non-numeric cell, so the model has
	// nowhere legal to put one.
	//
	// It is broken out because the undifferentiated counter could not answer which
	// defect was worth fixing. Establishing that split across the run record once took
	// replaying raw model responses out of Mongo, and a fifth of those carry warehouse
	// bytes that are not valid UTF-8 and do not decode at all.
	FiguresValueUnreadable int `bson:"figures_value_unreadable,omitempty" json:"figures_value_unreadable,omitempty"`

	// InsightsClaimsDropped counts insights that kept a refuted claim through
	// the round cap and had the sentence removed instead. Read against
	// InsightsRepaired this is the repaired-vs-discarded ratio: the point of
	// bounding repair is knowing how often it works.
	InsightsClaimsDropped int `bson:"insights_claims_dropped,omitempty" json:"insights_claims_dropped,omitempty"`

	// InsightsUnrepaired counts insights that shipped with a refuted claim
	// still in the text because there was no sentence to remove -- the claim
	// was the headline, or the whole description.
	InsightsUnrepaired int `bson:"insights_unrepaired,omitempty" json:"insights_unrepaired,omitempty"`

	// AnalysisRepairRounds is the total number of corrective repair calls this
	// area issued across all its insights, bounded per insight by
	// ANALYSIS_REPAIR_MAX_ROUNDS. This is what repair cost; the counters above
	// are what it bought.
	AnalysisRepairRounds int `bson:"analysis_repair_rounds,omitempty" json:"analysis_repair_rounds,omitempty"`

	// Validation
	ValidationResults []ValidationResult `bson:"validation_results,omitempty" json:"validation_results,omitempty"`

	Error string `bson:"error,omitempty" json:"error,omitempty"`
}

// SelectedStep is one step the analysis picker fed to the LLM. Source
// is "vector" or "exact_match"; Score is the cosine similarity (or
// the exact-match floor when promoted).
type SelectedStep struct {
	Step   int     `bson:"step" json:"step"`
	Score  float64 `bson:"score" json:"score"`
	Source string  `bson:"source" json:"source"`
}

// DroppedAnalysisStep is one step the picker excluded. Reason is
// "below_min_score" or "over_budget".
type DroppedAnalysisStep struct {
	Step   int     `bson:"step" json:"step"`
	Score  float64 `bson:"score" json:"score"`
	Reason string  `bson:"reason" json:"reason"`
}

// RecommendationStep captures the complete LLM dialog for recommendation generation.
type RecommendationStep struct {
	RunAt time.Time `bson:"run_at" json:"run_at"`

	// Input
	Prompt       string `bson:"prompt" json:"prompt"`
	InsightCount int    `bson:"insight_count" json:"insight_count"`

	// LLM output
	Response   string `bson:"response" json:"response"`
	TokensIn   int    `bson:"tokens_in" json:"tokens_in"`
	TokensOut  int    `bson:"tokens_out" json:"tokens_out"`
	DurationMs int64  `bson:"duration_ms" json:"duration_ms"`

	// Parsed results
	Recommendations []Recommendation `bson:"recommendations" json:"recommendations"`

	// Status is an optional observability marker. Empty on the
	// regular happy path; set to "skipped_no_eligible_insights" when
	// the orchestrator skips Phase 5 because no insight survived the
	// {supported, confirmed} eligibility filter, or to
	// "recommendation_parse_error" when the phase produced zero
	// recommendations because the LLM response could not be parsed
	// (issue #342). The dashboard renders a clear reason for the empty
	// recommendations section instead of a generic "none found".
	Status string `bson:"status,omitempty" json:"status,omitempty"`

	// Telemetry for recommendations the orchestrator parsed from the
	// LLM response but discarded before persistence because their
	// `related_insight_ids` could not be resolved to an eligible
	// insight. RecommendationsDropped is the total; the per-reason
	// fields break it down so we can measure regression rates per LLM
	// provider (e.g. some models emit category:severity:theme slugs
	// instead of UUIDs and all of those fall into
	// RecommendationsDroppedUnknownID). Zero values are omitted to
	// keep legacy documents from gaining noisy fields when re-read.
	RecommendationsDropped           int `bson:"recommendations_dropped,omitempty" json:"recommendations_dropped,omitempty"`
	RecommendationsDroppedMissingIDs int `bson:"recommendations_dropped_missing_ids,omitempty" json:"recommendations_dropped_missing_ids,omitempty"`
	RecommendationsDroppedUnknownID  int `bson:"recommendations_dropped_unknown_id,omitempty" json:"recommendations_dropped_unknown_id,omitempty"`

	// RecommendationsDroppedParse counts recommendations skipped because
	// their individual JSON object could not be decoded (issue #342 —
	// e.g. a field with the wrong type). It is a subset of
	// RecommendationsDropped, kept separate so the parse-failure rate can
	// be measured independently of the related_insight_ids drops above.
	// Omitted on a clean run.
	RecommendationsDroppedParse int `bson:"recommendations_dropped_parse,omitempty" json:"recommendations_dropped_parse,omitempty"`

	// RecommendationsDroppedUnresolvedFigures counts recommendations whose
	// prose still carried a figure reference after the render pass -- a
	// number the model promised and never declared, so nothing could write a
	// value into the sentence.
	//
	// Separate from the other three because it is a different failure with a
	// different fix: a hallucinated citation is a model that cannot copy a
	// UUID, a parse drop is a model that cannot emit the type, and this is a
	// model that used the figure format halfway. Folding it into the total
	// alone would make a run that produced nothing look like a run that
	// produced nothing for a reason we already knew about. Omitted on a clean
	// run.
	RecommendationsDroppedUnresolvedFigures int `bson:"recommendations_dropped_unresolved_figures,omitempty" json:"recommendations_dropped_unresolved_figures,omitempty"`

	// Figure telemetry for the recommendation phase, mirroring the per-area
	// counters on AnalysisStep. Omitted on a run whose model declared no figures,
	// so a provider that ignores the contract is visible as absence rather than as
	// zeroes that look like compliance.
	//
	// FiguresSettled is how many figures were given a verdict; FiguresAdopted how
	// many had their declared value replaced by the one their references produced.
	// FiguresResolved and FiguresUnresolved count references the prose carried, and
	// FiguresInlined counts prose fields that stated a number directly instead of
	// referencing one -- the number that measures whether the contract is being
	// used or filled in.
	FiguresSettled    int `bson:"figures_settled,omitempty" json:"figures_settled,omitempty"`
	FiguresAdopted    int `bson:"figures_adopted,omitempty" json:"figures_adopted,omitempty"`
	FiguresResolved   int `bson:"figures_resolved,omitempty" json:"figures_resolved,omitempty"`
	FiguresUnresolved int `bson:"figures_unresolved,omitempty" json:"figures_unresolved,omitempty"`
	FiguresInlined    int `bson:"figures_inlined,omitempty" json:"figures_inlined,omitempty"`

	// RecommendationParseRetries counts how many corrective re-prompts the
	// recommendation phase issued after the model's first response yielded
	// zero parseable recommendations (issue #342, bounded by
	// RECOMMENDATION_PARSE_MAX_RETRIES). Zero on the happy path; omitted
	// when zero.
	RecommendationParseRetries int `bson:"recommendation_parse_retries,omitempty" json:"recommendation_parse_retries,omitempty"`

	// Citation-recovery telemetry (#347). Small/open models routinely emit
	// good recommendations but omit or mis-cite `related_insight_ids`; rather
	// than dropping those recs to zero (the old behaviour), the phase now
	// salvages the valid citations, self-heals via a bounded re-prompt, and
	// finally fail-open backfills so a grounded recommendation survives. Big
	// models cite correctly and hit none of these paths, so all three stay
	// zero (and omitted) on a clean run.
	//
	// RecommendationsCitationsSalvaged: recs that cited ≥1 bad id which was
	// trimmed while ≥1 valid id was kept. RecommendationsCitationsBackfilled:
	// recs that had zero valid citations and were linked to the run's eligible
	// insights as a last resort. RecommendationCitationRetries: corrective
	// citation re-prompts issued (bounded by RECOMMENDATION_CITATION_MAX_RETRIES).
	RecommendationsCitationsSalvaged   int `bson:"recommendations_citations_salvaged,omitempty" json:"recommendations_citations_salvaged,omitempty"`
	RecommendationsCitationsBackfilled int `bson:"recommendations_citations_backfilled,omitempty" json:"recommendations_citations_backfilled,omitempty"`
	RecommendationCitationRetries      int `bson:"recommendation_citation_retries,omitempty" json:"recommendation_citation_retries,omitempty"`

	Error string `bson:"error,omitempty" json:"error,omitempty"`
}

// ValidationResult captures warehouse verification for an insight or
// recommendation. The legacy fields are populated by old discoveries;
// the new fields (DocKind, Verifier, Refuter, Combined,
// RefuterDisabled) are populated by the v5 LLM-native verifier.
type ValidationResult struct {
	InsightID    string `bson:"insight_id" json:"insight_id"`
	AnalysisArea string `bson:"analysis_area" json:"analysis_area"`
	// WarehouseID is the datasource this doc was verified against
	// (multi-warehouse) — the datasource the insight/recommendation is
	// about. Empty on a single-warehouse run.
	WarehouseID string    `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`
	ValidatedAt time.Time `bson:"validated_at" json:"validated_at"`

	// What was claimed (legacy)
	ClaimedCount  int    `bson:"claimed_count" json:"claimed_count"`
	ClaimedMetric string `bson:"claimed_metric,omitempty" json:"claimed_metric,omitempty"`

	// What the warehouse returned (legacy)
	VerifiedCount int    `bson:"verified_count" json:"verified_count"`
	Query         string `bson:"query" json:"query"`
	QueryError    string `bson:"query_error,omitempty" json:"query_error,omitempty"`

	// Assessment (legacy)
	Status    string `bson:"status" json:"status"`
	Reasoning string `bson:"reasoning" json:"reasoning"`

	// Per-insight LLM token usage (legacy field, also populated by the
	// new verifier as the sum of verifier+refuter tokens).
	InputTokens  int `bson:"input_tokens,omitempty" json:"input_tokens,omitempty"`
	OutputTokens int `bson:"output_tokens,omitempty" json:"output_tokens,omitempty"`

	// --- new-shape fields ---

	// DocKind discriminates "insight" from "recommendation" so the
	// dashboard can render the right view. Empty on legacy docs.
	DocKind valmodels.DocKind `bson:"doc_kind,omitempty" json:"doc_kind,omitempty"`

	// Verifier carries the structured defender verdict (claims +
	// per-claim evidence + overall).
	Verifier *valmodels.StructuredVerdict `bson:"verifier,omitempty" json:"verifier,omitempty"`

	// Refuter carries the structured skeptic verdict. Nil when
	// RefuterDisabled or when the refuter run failed at transport.
	Refuter *valmodels.StructuredVerdict `bson:"refuter,omitempty" json:"refuter,omitempty"`

	// Combined is the merge of Verifier and Refuter via Combine().
	Combined valmodels.Status `bson:"combined,omitempty" json:"combined,omitempty"`

	// RefuterDisabled distinguishes "refuter intentionally not run"
	// from "refuter expected but missing" — see Combine().
	RefuterDisabled bool `bson:"refuter_disabled,omitempty" json:"refuter_disabled,omitempty"`
}

// ---------------------------------------------------------------------------
// Supporting types
// ---------------------------------------------------------------------------

// SQLMetadata represents metadata about a SQL query that produced an insight.
type SQLMetadata struct {
	Query           string    `bson:"query" json:"query"`
	ExecutionTimeMs int64     `bson:"execution_time_ms" json:"execution_time_ms"`
	RowsReturned    int       `bson:"rows_returned" json:"rows_returned"`
	ExecutedAt      time.Time `bson:"executed_at" json:"executed_at"`
}

// QueryHistory tracks queries executed during discovery.
type QueryHistory struct {
	Query           string    `bson:"query" json:"query"`
	Purpose         string    `bson:"purpose" json:"purpose"`
	ExecutedAt      time.Time `bson:"executed_at" json:"executed_at"`
	Success         bool      `bson:"success" json:"success"`
	Error           string    `bson:"error,omitempty" json:"error,omitempty"`
	FixAttempts     int       `bson:"fix_attempts,omitempty" json:"fix_attempts,omitempty"`
	RowsReturned    int       `bson:"rows_returned,omitempty" json:"rows_returned,omitempty"`
	ExecutionTimeMs int64     `bson:"execution_time_ms,omitempty" json:"execution_time_ms,omitempty"`
}
