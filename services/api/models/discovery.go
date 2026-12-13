package models

import (
	"time"

	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	valmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models/validation"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// InsightValidation aliases the shared validation type in
// libs/go-common/models/validation so the API and the agent see one
// struct on the wire.
type InsightValidation = valmodels.InsightValidation

// DiscoveryResult — read-only view of agent's discovery output.
// Same BSON schema as agent's model.
type DiscoveryResult struct {
	ID        string `bson:"_id,omitempty" json:"id"`
	ProjectID string `bson:"project_id" json:"project_id"`
	// WarehouseID is the datasource this discovery ran against (multi-warehouse).
	// Empty for legacy / single-warehouse runs. Mirrors the agent model so the
	// discovery endpoints don't drop the attribution on decode.
	WarehouseID string `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`

	// RunID is the discovery run that produced this result — the back-
	// reference to DiscoveryRun.DiscoveryID. Mirrors the agent model (the
	// agent writes it); empty on documents written before resume shipped.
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

	Domain         string    `bson:"domain" json:"domain"`
	Category       string    `bson:"category" json:"category"`
	RunType        string    `bson:"run_type" json:"run_type"`
	AreasRequested []string  `bson:"areas_requested,omitempty" json:"areas_requested"`
	DiscoveryDate  time.Time `bson:"discovery_date" json:"discovery_date"`

	TotalSteps int   `bson:"total_steps" json:"total_steps"`
	Duration   int64 `bson:"duration" json:"duration"`

	Insights        []Insight        `bson:"insights" json:"insights"`
	Recommendations []Recommendation `bson:"recommendations" json:"recommendations"`
	Summary         Summary          `bson:"summary" json:"summary"`

	// Logs are no longer embedded — they live in per-step collections
	// (discovery_exploration_steps, discovery_analysis_steps,
	// discovery_validation_results, discovery_recommendation_log) and are
	// served by paginated endpoints under /api/v1/discoveries/{id}/...

	CreatedAt time.Time `bson:"created_at" json:"created_at"`
}

type Insight struct {
	ID           string `bson:"id" json:"id"`
	AnalysisArea string `bson:"analysis_area" json:"analysis_area"`
	Name         string `bson:"name" json:"name"`
	Description  string `bson:"description" json:"description"`
	// DescriptionMd is the Markdown rendition of Description, rendered
	// formatted in the dashboard. Description stays plain text. Omitted on
	// unformatted/legacy insights.
	DescriptionMd string                 `bson:"description_md,omitempty" json:"description_md,omitempty"`
	Severity      string                 `bson:"severity" json:"severity"`
	AffectedCount int                    `bson:"affected_count" json:"affected_count"`
	RiskScore     float64                `bson:"risk_score" json:"risk_score"`
	Confidence    float64                `bson:"confidence" json:"confidence"`
	Metrics       map[string]interface{} `bson:"metrics,omitempty" json:"metrics,omitempty"`
	Indicators    []string               `bson:"indicators,omitempty" json:"indicators,omitempty"`
	TargetSegment string                 `bson:"target_segment,omitempty" json:"target_segment,omitempty"`
	SourceSteps   []int                  `bson:"source_steps,omitempty" json:"source_steps,omitempty"`
	// ExternalSources are the outside web pages the finding rests on,
	// derived by the agent from SourceSteps.
	ExternalSources []gomodels.WebSource `bson:"external_sources,omitempty" json:"external_sources,omitempty"`
	Validation      *InsightValidation   `bson:"validation,omitempty" json:"validation,omitempty"`
	DiscoveredAt    time.Time            `bson:"discovered_at" json:"discovered_at"`

	// The evidence trail the agent derives while checking an insight against the
	// rows it cited. Mirrored here because this struct -- not the agent's -- is
	// what a discovery decodes into on its way to a client, so a field missing
	// from it is a field BSON silently drops. All four were unreachable outside
	// the agent until they were mirrored, however carefully their JSON names were
	// chosen.
	//
	// Quality is what the sources said about the fidelity of the rows; everything
	// else here is derived and the model cannot author it, which is why those JSON
	// names are not the names the analysis prompt uses.
	Quality            []gowarehouse.QualityCaveat  `bson:"quality,omitempty" json:"evidence_quality,omitempty"`
	QuantifierClaims   []gomodels.QuantifierClaim   `bson:"quantifier_claims,omitempty" json:"quantifier_claims,omitempty"`
	QuantifierVerdicts []gomodels.QuantifierVerdict `bson:"quantifier_verdicts,omitempty" json:"evidence_checks,omitempty"`
	Repair             *gomodels.InsightRepair      `bson:"repair,omitempty" json:"evidence_repair,omitempty"`

	// The figure layer, mirrored for the same reason and at the same risk. Each number
	// the insight states as data with the arithmetic behind it, what that arithmetic
	// evaluated to, any value Go corrected, and the prose as authored with its
	// references intact.
	Figures           []gomodels.Figure           `bson:"figures,omitempty" json:"figures,omitempty"`
	FigureVerdicts    []gomodels.FigureVerdict    `bson:"figure_verdicts,omitempty" json:"evidence_figures,omitempty"`
	FigureCorrections []gomodels.FigureCorrection `bson:"figure_corrections,omitempty" json:"evidence_figure_corrections,omitempty"`
	FigureTemplate    *gomodels.FigureTemplate    `bson:"figure_template,omitempty" json:"evidence_figure_template,omitempty"`

	// Scoring is the derived grade the agent wrote: the confidence band, the
	// score behind it, the reason, and every deduction the verdict's base
	// took. Mirrored for the reason everything above it is -- this struct, not
	// the agent's, is what a stored discovery decodes into on its way to a
	// client, so a field missing here is a field BSON drops and the dashboard
	// would render every scored insight as legacy.
	//
	// Nil is the legacy marker: a document written before the scorer existed.
	// The json name matches the agent's and both standalone copies, so the
	// dashboard reads one wire name across every endpoint it gets these from.
	Scoring *gomodels.Scoring `bson:"scoring,omitempty" json:"evidence_scoring,omitempty"`

	// DuplicateOf and SimilarityScore are Phase 9's marks, mirrored onto the
	// embedded copy so the dashboard can hide a restatement. They have to be
	// HERE as well as on the agent's own struct: the discovery endpoints decode
	// BSON into this type, so a field the agent writes and this type does not
	// declare is dropped silently on the way out — the mark would reach the
	// database and never reach a screen.
	DuplicateOf     string  `bson:"duplicate_of,omitempty" json:"duplicate_of,omitempty"`
	SimilarityScore float64 `bson:"similarity_score,omitempty" json:"similarity_score,omitempty"`
}

type Recommendation struct {
	ID          string `bson:"id" json:"id"`
	Category    string `bson:"category" json:"category"`
	Title       string `bson:"title" json:"title"`
	Description string `bson:"description" json:"description"`
	// DescriptionMd is the Markdown rendition of Description, rendered
	// formatted in the dashboard. Description stays plain text. Omitted on
	// unformatted/legacy recommendations.
	DescriptionMd string `bson:"description_md,omitempty" json:"description_md,omitempty"`
	// Priority is the derived priority, projected from the tier onto the
	// 1 (highest) to 5 (lowest) integer this field has always carried. Zero
	// on a legacy document and on one whose citations resolved to nothing
	// scored.
	Priority int `bson:"priority" json:"priority"`

	// Severity is inherited from the insights this recommendation cites.
	// Present here because a field absent from this mirror is a field BSON
	// drops on decode: the endpoint would report "" however non-zero the
	// database is, and nothing would fail.
	Severity string `bson:"severity,omitempty" json:"severity,omitempty"`

	TargetSegment     string   `bson:"target_segment" json:"target_segment"`
	SegmentSize       int      `bson:"segment_size" json:"segment_size"`
	ExpectedImpact    Impact   `bson:"expected_impact" json:"expected_impact"`
	Actions           []string `bson:"actions" json:"actions"`
	RelatedInsightIDs []string `bson:"related_insight_ids,omitempty" json:"related_insight_ids,omitempty"`
	Confidence        float64  `bson:"confidence" json:"confidence"`

	// The figure trail, mirrored for the reason every field in this struct is: a
	// field absent from THIS struct is a field BSON drops on the way to a client.
	// Figures carry the references a recommendation's numbers came from, and the
	// verdicts are what makes it checkable after the fact that a number in the
	// prose was resolved from an insight rather than typed.
	Figures           []gomodels.Figure                      `bson:"figures,omitempty" json:"figures,omitempty"`
	FigureVerdicts    []gomodels.FigureVerdict               `bson:"figure_verdicts,omitempty" json:"evidence_figures,omitempty"`
	FigureCorrections []gomodels.FigureCorrection            `bson:"figure_corrections,omitempty" json:"evidence_figure_corrections,omitempty"`
	FigureTemplate    *gomodels.RecommendationFigureTemplate `bson:"figure_template,omitempty" json:"evidence_figure_template,omitempty"`

	// Validation is the verifier+refuter verdict attached after the
	// agent's recommendation-validation phase runs. Nil on legacy docs.
	Validation *InsightValidation `bson:"validation,omitempty" json:"validation,omitempty"`

	// Scoring is the derived grade, from this recommendation's own verdict.
	// Mirrored and named for the reasons the insight's is; nil is legacy.
	Scoring *gomodels.Scoring `bson:"scoring,omitempty" json:"evidence_scoring,omitempty"`

	// See Insight.DuplicateOf: declared here too, or the API drops it.
	DuplicateOf     string  `bson:"duplicate_of,omitempty" json:"duplicate_of,omitempty"`
	SimilarityScore float64 `bson:"similarity_score,omitempty" json:"similarity_score,omitempty"`
}

type Impact struct {
	Metric               string `bson:"metric" json:"metric"`
	EstimatedImprovement string `bson:"estimated_improvement" json:"estimated_improvement"`
	Reasoning            string `bson:"reasoning" json:"reasoning"`
}

type ExplorationStep struct {
	Step      int       `bson:"step" json:"step"`
	Timestamp time.Time `bson:"timestamp" json:"timestamp"`
	// WarehouseID is the datasource this step queried (multi-warehouse). Empty
	// for legacy / single-warehouse runs. Mirrors the agent model.
	WarehouseID  string `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`
	Action       string `bson:"action" json:"action"`
	Thinking     string `bson:"thinking" json:"thinking"`
	QueryPurpose string `bson:"query_purpose,omitempty" json:"query_purpose,omitempty"`
	// Query is the statement the model PROPOSED; QueryExecuted is the one that ran
	// when the self-healing fixer rewrote it. Mirrored because a field absent from
	// THIS struct is a field BSON drops on the way to a client -- without it
	// /exploration-steps served only the rejected proposal, and a repair can change
	// what the answer means. Read them through EffectiveQuery.
	Query         string `bson:"query,omitempty" json:"query,omitempty"`
	QueryExecuted string `bson:"query_executed,omitempty" json:"query_executed,omitempty"`
	RowCount      int    `bson:"row_count,omitempty" json:"row_count,omitempty"`
	ExecutionMs   int64  `bson:"execution_time_ms,omitempty" json:"execution_time_ms,omitempty"`
	Error         string `bson:"error,omitempty" json:"error,omitempty"`
	Fixed         bool   `bson:"fixed,omitempty" json:"fixed,omitempty"`
	// WebInput / WebSources mirror the agent's outside-world step (action
	// web_search / web_fetch): what was asked of the web and the pages that
	// came back, so the step reads as a web lookup rather than an empty query.
	WebInput   string               `bson:"web_input,omitempty" json:"web_input,omitempty"`
	WebSources []gomodels.WebSource `bson:"web_sources,omitempty" json:"web_sources,omitempty"`
}

// EffectiveQuery is the statement that produced this step's rows: the repaired one
// when the fixer rewrote the model's proposal, otherwise the proposal itself.
// Mirrors the agent's accessor so a client reads the same answer.
func (s ExplorationStep) EffectiveQuery() string {
	if s.QueryExecuted != "" {
		return s.QueryExecuted
	}
	return s.Query
}

type AnalysisStep struct {
	AreaID            string                `bson:"area_id" json:"area_id"`
	AreaName          string                `bson:"area_name" json:"area_name"`
	RunAt             time.Time             `bson:"run_at" json:"run_at"`
	RelevantQueries   int                   `bson:"relevant_queries" json:"relevant_queries"`
	QueryResultsChars int                   `bson:"query_results_chars,omitempty" json:"query_results_chars,omitempty"`
	SelectedSteps     []SelectedStep        `bson:"selected_steps,omitempty" json:"selected_steps,omitempty"`
	DroppedSteps      []DroppedAnalysisStep `bson:"dropped_steps,omitempty" json:"dropped_steps,omitempty"`
	TokensIn          int                   `bson:"tokens_in" json:"tokens_in"`
	TokensOut         int                   `bson:"tokens_out" json:"tokens_out"`
	DurationMs        int64                 `bson:"duration_ms" json:"duration_ms"`
	InsightCount      int                   `bson:"insight_count,omitempty" json:"insight_count,omitempty"`
	Error             string                `bson:"error,omitempty" json:"error,omitempty"`

	// Repair counters, mirrored for the same reason the insight's evidence trail
	// is: absent here, BSON drops them and no client can tell a run where repair
	// fired from one where it never did. All omitted on a clean run, so a non-zero
	// value is itself the signal.
	InsightsRepaired      int `bson:"insights_repaired,omitempty" json:"insights_repaired,omitempty"`
	InsightsClaimsDropped int `bson:"insights_claims_dropped,omitempty" json:"insights_claims_dropped,omitempty"`
	InsightsUnrepaired    int `bson:"insights_unrepaired,omitempty" json:"insights_unrepaired,omitempty"`
	AnalysisRepairRounds  int `bson:"analysis_repair_rounds,omitempty" json:"analysis_repair_rounds,omitempty"`

	// Figure counters, mirrored for exactly the reason stated above -- and missed
	// for two commits, so the lesson needs restating rather than assuming: these
	// are the only numbers that say whether the figure contract is being used or
	// filled in, and with the fields absent here BSON dropped all three on the way
	// to a client. FiguresInlined is the one that matters most: it counts prose that
	// stated a number instead of declaring it, which is prose nothing checked.
	FiguresCorrected     int `bson:"figures_corrected,omitempty" json:"figures_corrected,omitempty"`
	FiguresInlined       int `bson:"figures_inlined,omitempty" json:"figures_inlined,omitempty"`
	FigureRefsUnresolved int `bson:"figure_refs_unresolved,omitempty" json:"figure_refs_unresolved,omitempty"`

	// Parse telemetry for this area, mirrored for the same reason. Both were
	// persisted by the agent and absent here -- found by the class test below
	// rather than by anyone noticing, which is the whole argument for having it.
	InsightsDroppedParse int `bson:"insights_dropped_parse,omitempty" json:"insights_dropped_parse,omitempty"`
	AnalysisParseRetries int `bson:"analysis_parse_retries,omitempty" json:"analysis_parse_retries,omitempty"`
	// The part of FigureRefsUnresolved where the figure WAS declared and its value
	// could not be read as a number. Mirrored for the reason stated above, which this
	// field is the newest example of.
	FiguresValueUnreadable int `bson:"figures_value_unreadable,omitempty" json:"figures_value_unreadable,omitempty"`

	// Consolidation is the pre-validation consolidation pass for this area.
	// Mirrored for exactly the reason every counter above it is — and it is
	// the first case where the counters sit one struct deeper, which the class
	// test below could not see until it was taught to. Nil on an area that
	// proposed nothing.
	Consolidation *ConsolidationSummary `bson:"consolidation,omitempty" json:"consolidation,omitempty"`
}

// ConsolidationSummary mirrors the agent's struct: what the pre-validation
// consolidation pass did for one analysis area.
//
// Folds are counted by which test proposed them because the two tests find
// largely different duplicates, so a drop in one count is a different failure
// from a drop in both. Reverted is the one worth an alert: it means the pass
// could not prove its own marks resolve cleanly and gave them all back.
type ConsolidationSummary struct {
	Documents int `bson:"documents" json:"documents"`
	Clusters  int `bson:"clusters" json:"clusters"`
	Folded    int `bson:"folded" json:"folded"`

	ByCosine      int `bson:"by_cosine,omitempty" json:"by_cosine,omitempty"`
	ByContainment int `bson:"by_containment,omitempty" json:"by_containment,omitempty"`
	ByBoth        int `bson:"by_both,omitempty" json:"by_both,omitempty"`

	Decider string `bson:"decider,omitempty" json:"decider,omitempty"`

	RefusedOtherArea int `bson:"refused_other_area,omitempty" json:"refused_other_area,omitempty"`
	RefusedRecheck   int `bson:"refused_recheck,omitempty" json:"refused_recheck,omitempty"`
	RefusedShape     int `bson:"refused_shape,omitempty" json:"refused_shape,omitempty"`

	// RefusedUnmergeable counts the verdicts whose folds were left standing
	// because the verdict asked for a rewrite of the survivor, which nothing
	// applies. Older runs recorded a different reason under this name — a
	// rewrite that could not be applied — so a stored value may predate the
	// change; both mean "the folds were given back rather than applied
	// without the detail they needed".
	RefusedUnmergeable int  `bson:"refused_unmergeable,omitempty" json:"refused_unmergeable,omitempty"`
	RefusedKept        int  `bson:"refused_kept,omitempty" json:"refused_kept,omitempty"`
	Kept               int  `bson:"kept,omitempty" json:"kept,omitempty"`
	OverBound          int  `bson:"over_bound,omitempty" json:"over_bound,omitempty"`
	Reverted           bool `bson:"reverted,omitempty" json:"reverted,omitempty"`

	DurationMs int64 `bson:"duration_ms,omitempty" json:"duration_ms,omitempty"`
}

// SelectedStep mirrors the agent's struct: which exploration step
// was picked for this analysis area, what score it got, and how
// (vector vs. exact-match boost). Surfaces in the dashboard's
// debug view.
type SelectedStep struct {
	Step   int     `bson:"step" json:"step"`
	Score  float64 `bson:"score" json:"score"`
	Source string  `bson:"source" json:"source"`
}

// DroppedAnalysisStep is the read-only view of a step the picker
// excluded — either below the min-score floor or trimmed for the
// per-area budget.
type DroppedAnalysisStep struct {
	Step   int     `bson:"step" json:"step"`
	Score  float64 `bson:"score" json:"score"`
	Reason string  `bson:"reason" json:"reason"`
}

// ValidationLogEntry is the API-side mirror of agent ValidationResult.
// Same BSON shape so MongoDB decode round-trips between agent writes
// and API reads. Legacy fields cover older docs; the new-shape
// verifier fields (DocKind, Verifier, Refuter, Combined,
// RefuterDisabled) are populated by the current pipeline.
type ValidationLogEntry struct {
	InsightID     string    `bson:"insight_id" json:"insight_id"`
	AnalysisArea  string    `bson:"analysis_area" json:"analysis_area"`
	ClaimedCount  int       `bson:"claimed_count" json:"claimed_count"`
	VerifiedCount int       `bson:"verified_count" json:"verified_count"`
	Status        string    `bson:"status" json:"status"`
	Reasoning     string    `bson:"reasoning" json:"reasoning"`
	Query         string    `bson:"query,omitempty" json:"query,omitempty"`
	ValidatedAt   time.Time `bson:"validated_at" json:"validated_at"`

	// WarehouseID is the datasource this doc was verified against
	// (multi-warehouse); empty on single-warehouse runs. Mirrors the agent
	// ValidationResult so the dashboard can attribute each validation-log row.
	WarehouseID string `bson:"warehouse_id,omitempty" json:"warehouse_id,omitempty"`

	// --- new-shape fields ---

	DocKind         valmodels.DocKind            `bson:"doc_kind,omitempty"         json:"doc_kind,omitempty"`
	Verifier        *valmodels.StructuredVerdict `bson:"verifier,omitempty"         json:"verifier,omitempty"`
	Refuter         *valmodels.StructuredVerdict `bson:"refuter,omitempty"          json:"refuter,omitempty"`
	Combined        valmodels.Status             `bson:"combined,omitempty"         json:"combined,omitempty"`
	RefuterDisabled bool                         `bson:"refuter_disabled,omitempty" json:"refuter_disabled,omitempty"`
}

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
