package discovery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/decisionbox-io/decisionbox/libs/go-common/agentplugin"
	goconfig "github.com/decisionbox-io/decisionbox/libs/go-common/config"
	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	valmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models/validation"
	"github.com/decisionbox-io/decisionbox/libs/go-common/scoring"
	_ "github.com/decisionbox-io/decisionbox/libs/go-common/sources" // registers knowledge-sources context provider via init()
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/debug"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discipline"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/mdtext"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/queryexec"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
)

// discoveryLogPersister is the slice of *database.DiscoveryLogRepository
// the orchestrator actually calls during a run. Defined as an interface so
// the persistence wiring (Save{Exploration,Analysis,Validation,Recommendation}*)
// can be exercised by a unit-level mock instead of requiring MongoDB.
type discoveryLogPersister interface {
	SaveExplorationSteps(ctx context.Context, projectID, discoveryID, runID string, steps []models.ExplorationStep) error
	SaveAnalysisSteps(ctx context.Context, projectID, discoveryID, runID string, steps []models.AnalysisStep) error
	SaveValidationResults(ctx context.Context, projectID, discoveryID, runID string, results []models.ValidationResult) error
	SaveRecommendationLog(ctx context.Context, projectID, discoveryID, runID string, step *models.RecommendationStep) error
	// DeleteByDiscovery removes every split-log row of one discovery.
	// Used by the retire step of a resumed run, which has to drop the
	// partial result a previous attempt left behind once the new one has
	// landed.
	DeleteByDiscovery(ctx context.Context, discoveryID string) (int64, error)
}

// AnalysisArea defines an analysis area resolved from project prompts.
type AnalysisArea struct {
	ID          string
	Name        string
	Description string
	Keywords    []string
	IsBase      bool
	Priority    int
}

// persistTimeout bounds the tail-end durable writes — Save, split
// logs, embed/index — that run after compute has finished.
// Embed/index against a slow embedding API plus Qdrant upsert is
// the heaviest step here; 10 minutes covers it with comfortable
// margin while still failing loudly if Mongo / Qdrant are
// genuinely unreachable.
const persistTimeout = 10 * time.Minute

// completeTimeout bounds the single Mongo UpdateOne that marks the
// run as completed. Kept tiny because the only failure mode that
// matters here is Mongo being genuinely unreachable — and we don't
// want to share persistTimeout with the heavier embed/index step
// (Phase 8 can burn most of that budget on large results, which
// would otherwise leave Complete to run against an expired ctx).
const completeTimeout = 30 * time.Second

// runFinalizer is the subset of *StatusReporter that finalizeStatus
// touches. Defined as an interface so unit tests can inject a fake
// that records which terminal method was called without bringing up
// MongoDB.
type runFinalizer interface {
	// Both report what the terminal write established about ownership. Three
	// states, not two: see terminalOutcome. A write that matched nothing and
	// a write that errored are different answers, and treating them alike
	// means a transient Mongo failure deletes a result that is fine.
	Complete(ctx context.Context, discoveryID string, insightsFound int) terminalOutcome
	Fail(ctx context.Context, discoveryID, errMsg string) terminalOutcome
}

// finalizeStatus stamps the terminal status on the run document. On
// the happy path (computeErr == nil) it marks the run as completed;
// when the compute phase was cancelled mid-way (DISCOVERY_MAX_DURATION
// expired, SIGTERM, etc.) it marks the run as failed and returns the
// underlying error so the caller routes through the failed
// notification path rather than emitting a misleading
// EventDiscoveryCompleted. The partial result has already been saved
// to Mongo by the time this runs, so the dashboard can still surface
// what was discovered before cancellation.
//
// Uses its own ctx derived via WithoutCancel + a short timeout so a
// near-expiry persistCtx never prevents the final status write from
// landing — the run-completion UpdateOne (and the discovery_id
// back-reference Hook 5 in plugin-hooks.md depends on) always lands.
// Returns what the terminal write established about ownership, alongside the
// error the caller propagates. Ownership is what licenses the destructive
// cleanup that follows — retiring the other attempts' results, or this
// attempt's own — so an undetermined answer must license neither.
func finalizeStatus(parent context.Context, reporter runFinalizer, computeErr error, result *models.DiscoveryResult, insightCount int) (terminalOutcome, error) {
	completeCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), completeTimeout)
	defer cancel()

	if computeErr != nil {
		// Pass result.ID so plugin-hooks Hook 5 / the discovery-log
		// APIs can find the partial result the same way they would
		// for a completed run. Empty when Save itself failed and we
		// never got an ID — Fail then records the error only.
		outcome := reporter.Fail(completeCtx, result.ID, fmt.Sprintf("discovery cancelled: %v", computeErr))
		return outcome, fmt.Errorf("discovery cancelled mid-compute: %w", computeErr)
	}

	return reporter.Complete(completeCtx, result.ID, insightCount), nil
}

// persistContext derives the durable-write ctx from the run ctx.
// It deliberately uses WithoutCancel: the compute-phase ctx may be
// near (or past) its DISCOVERY_MAX_DURATION deadline, and the
// caller may have cancelled it (SIGTERM during shutdown). Losing
// the result of a completed discovery to either signal is a
// data-loss bug — the work is done; we owe durability. Values
// from the parent ctx (run identifiers, telemetry context) are
// preserved.
func persistContext(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(parent), persistTimeout)
}

// ResolvedPrompts holds all prompts resolved from project configuration.
type ResolvedPrompts struct {
	Exploration     string
	Recommendations string
	BaseContext     string
	AnalysisAreas   map[string]string
}

// Orchestrator coordinates the entire discovery process.
type Orchestrator struct {
	aiClient  *ai.Client
	warehouse gowarehouse.Provider

	contextRepo   *database.ContextRepository
	discoveryRepo *database.DiscoveryRepository
	// discoveryLogRepo is held as an interface so unit tests can inject
	// a mock without having to spin up MongoDB. The concrete writer is
	// *database.DiscoveryLogRepository, wired in production by
	// agentserver.go.
	discoveryLogRepo discoveryLogPersister
	// questionRepo persists the clarifying questions generated at the end of a
	// run. Held as an interface so unit tests can inject a fake without MongoDB;
	// nil disables the questions phase (single-binary / test builds).
	questionRepo questionPersister
	// Discovery Ledger stores (compounding discovery, enterprise#261). Held as
	// interfaces so unit tests can inject fakes without MongoDB; a nil ledgerRepo
	// / findingRepo disables the reflection phase.
	ledgerRepo   ledgerStore
	findingRepo  findingStore
	taskRepo     taskStore
	learningRepo learningStore
	proposalRepo proposalStore
	feedbackRepo *database.FeedbackRepository
	debugLogRepo *database.DebugLogRepository

	explorationEngine *ai.ExplorationEngine

	// validationAgent runs the LLM-native verifier + refuter pair on
	// every insight and recommendation. Constructed inside
	// RunDiscovery once the schema provider + query executor exist.
	// Nil when aiClient is nil; the orchestrator's validation phase
	// stamps Combined=validation_disabled on every doc in that case.
	validationAgent *verifier.Agent
	validationCfg   verifier.Config
	validationCaps  verifier.RunCaps

	// runStepIndex is the per-run Qdrant collection of exploration
	// steps. Populated inline as exploration runs; queried by the
	// analysis phase to rank steps per area; dropped on run
	// completion. Must be non-nil for production runs — the
	// orchestrator surfaces a clear error when it isn't.
	runStepIndex RunStepIndex
	runID        string

	// checkpointRepo durably records each exploration step so a crashed run
	// can be resumed. Held as an interface so a unit test injects a fake
	// without MongoDB; nil disables checkpointing (and therefore resume)
	// without changing anything else about the run.
	checkpointRepo explorationCheckpointStore

	// analysisCheckpointRepo durably records each COMPLETED analysis area,
	// so a run that dies in or after Phase 4 re-enters at the areas it had
	// not finished. Same interface-for-testability and nil-disables
	// reasoning as checkpointRepo above.
	analysisCheckpointRepo analysisCheckpointStore

	// analysisDraftRepo durably records an analysis area that has been
	// analysed but not yet validated, plus one marker per insight already
	// validated, so a run that dies mid-area finishes it instead of
	// re-analysing it. Same interface-for-testability and nil-disables
	// reasoning as the two stores above.
	analysisDraftRepo analysisDraftStore

	// recommendationCheckpointRepo durably records a finished Phase 5 and the
	// per-recommendation verdicts of Phase 5.5, so a run that dies in or
	// after recommendation validation re-pays for neither.
	recommendationCheckpointRepo recommendationCheckpointStore

	// explorationSummaryAttempt is the attempt that wrote THIS run's
	// exploration summary: this attempt's number when it explored and the
	// summary write landed, or the previous attempt's when this one skipped
	// exploration on the strength of it.
	//
	// Zero means no durable summary exists, which disables area
	// checkpointing — correctly, because such a run re-explores on resume
	// and an area analysed over the exploration it is about to discard must
	// never be restored. It is the value area rows are stamped and filtered
	// on; see database.DiscoveryAnalysisCheckpointRepository.LoadAreas.
	explorationSummaryAttempt int

	// contiguousCheckpointThrough is the highest exploration step this run has
	// an UNBROKEN run of checkpoints up to, counting from step 1.
	//
	// Not the same question as keepStepIndex, which an earlier version of the
	// pause gate confused it with. keepStepIndex is "is there anything worth
	// keeping an index for", true of any single saved row; this is "could a
	// resume actually replay something", which needs the rows to be
	// CONTIGUOUS — LoadPrefix stops at the first gap, so a run whose step-1
	// write failed and whose step-2 write landed has a row and no replayable
	// prefix at all. Pausing such a run would strand it: `paused` with a
	// resume the API then refuses.
	//
	// Seeded from the replayable prefix a resumed run starts with, and
	// advanced only by a checkpoint write that landed for the very next step.
	contiguousCheckpointThrough int

	// checkpointGapSeen records that a checkpoint write failed and left a
	// HOLE in this run's step sequence.
	//
	// Separate from the counter because the counter alone says too little. A
	// run whose step-2 write failed still has a contiguous prefix of one, so
	// "is the prefix non-empty" approves a pause — and LoadPrefix then
	// truncates at the hole, so the resume throws away every step after it
	// and pays the warehouse and the model for them again. That is a LOSSY
	// pause, which is a different failure from the unresumable one the
	// counter guards, and it breaks the same promise: no re-paid exploration.
	//
	// So a gap disqualifies a pause for the rest of the attempt. It does not
	// heal — nothing backfills a missed step — and the honest outcome is that
	// the request lapses at its deadline and the operator is told, rather
	// than a stop that silently discards work.
	checkpointGapSeen bool

	// attemptStartedAt is when THIS attempt's compute began. Held on the
	// orchestrator because a cooperative pause books the attempt's active time
	// from a seam deep inside the pipeline, where RunDiscovery's own startTime
	// local is out of reach. Set once, at the top of RunDiscovery.
	attemptStartedAt time.Time

	// resume is the previous attempts' state when this run is a resume, nil
	// otherwise. Every read goes through the nil-safe helpers in
	// orchestrator_resume.go, so a normal run takes exactly today's path.
	resume *ResumeState

	// stepIndexUnusable disables the per-run vector index for this attempt.
	// Set when a resume could not drop the previous attempt's collection, so
	// the points the replay discarded are still in it — evidence this
	// attempt must not reason over. See rebuildStepIndexForResume.
	stepIndexUnusable atomic.Bool

	// keepStepIndex is set as soon as the first checkpoint lands and cleared
	// once the checkpoints are discarded. It is what makes the deferred Drop
	// of the per-run vector collection conditional: a run that ends
	// resumable keeps its index so the resume reuses it instead of paying to
	// re-embed every step.
	keepStepIndex bool

	debugLogger    *debug.Logger
	statusReporter *StatusReporter

	projectID      string
	domain         string
	category       string
	language       string
	profile        map[string]interface{}
	projectPrompts *models.ProjectPrompts
	datasets       []string
	filterField    string
	// warehouseProviderSlug is the primary datasource's registered provider.
	// The executor reads the query language from the registry by this slug,
	// which no middleware can erase.
	warehouseProviderSlug string
	filterValue           string
	llmProvider           string
	llmModel              string

	// llmConfig is the project's LLM provider config (project.LLM.Config).
	// Read for the max_input_tokens / max_output_tokens operator overrides
	// when budgeting the analysis + recommendation output against the model
	// window. May be nil.
	llmConfig gollm.ProviderConfig

	// llmInputWindow / llmOutputCap are the effective context window and
	// output cap resolved once at run start (operator override → live
	// auto-detection → catalog → default). Zero means "resolve from the
	// catalog/override on demand" — the fallback path unit tests take.
	llmInputWindow int
	llmOutputCap   int

	// layers resolves each LLM layer to its own provider, model, client and
	// budget. Nil means "one model for everything" — every layer then uses
	// aiClient and the run-start budget, which is what the unit tests and an
	// older caller get.
	layers ai.LayerSet

	// calibMu guards calibratedWindows: each TARGET's true context window
	// learned from a context-overflow 400 during this run. When set it wins
	// over the resolved window so the remaining areas budget against ground
	// truth.
	//
	// Keyed per target, not per run: a window learned from the analysis model
	// must not be applied to the cheap model a small layer uses. That was a
	// latent bug before per-layer models — with one model it could not show.
	calibMu           sync.Mutex
	calibratedWindows map[string]int

	// scoringCfg is the confidence engine's calibration for this run,
	// resolved once at construction.
	//
	// Once per run rather than per area, because two areas of one run must
	// never score against different cutoffs -- a run whose first half was
	// graded on one calibration and second half on another has no meaningful
	// ranking across it at all. It is also what the stored engine_version on
	// each document refers to.
	scoringCfg scoring.Config

	// areaRisk is each area's risk mapping and weight override, as pinned on
	// the run document. Keyed by area id, and read by area id rather than
	// handed to the scorer per area, so an insight whose stored area is not
	// the loop's own is scored against its own configuration rather than a
	// neighbour's.
	areaRisk map[string]gomodels.RunAreaRisk

	// reasoningEnabled is the resolved model-agnostic per-project "Enable
	// reasoning" toggle for this run (from DiscoveryOptions.ReasoningEnabled).
	// Drives effectiveReasoning() (R3 headroom) + SetReasoning.
	reasoningEnabled bool

	// clarifyingQuestionsEnabled is the resolved per-project toggle for the
	// clarifying-questions phase (from DiscoveryOptions.ClarifyingQuestionsEnabled,
	// default-on). Layer B of the gate; the deployment flag is Layer A.
	clarifyingQuestionsEnabled bool

	// reflectionPending is set once markReflectionPending has put this run's
	// in-flight entry up, so RunPhaseReflection knows it owns taking it down.
	reflectionPending bool
	// reflectionEnabled is the resolved per-project toggle for the end-of-run
	// reflection / Discovery Ledger phase (from DiscoveryOptions.ReflectionEnabled,
	// default-on). Layer B of the gate; DISCOVERY_REFLECTION_ENABLED is Layer A.
	reflectionEnabled bool
	// shownTaskIDs are the open threads this run was actually shown, captured
	// when the ledger read context was built. The reflection phase records
	// these as pursued rather than re-reading the queue, which by then may
	// have moved under it.
	shownTaskIDs []string
	// baseRebuild is what the recommendations phase needs to compose the base
	// context again with a smaller prior-knowledge block. Nil until the base
	// context has been built.
	baseRebuild *baseContextRebuild

	// promptFindingIDs are the ledger findings the reflection prompt carried.
	// An id the model returns that is in neither this nor the run's own
	// insights was invented.
	promptFindingIDs []string
	// baseContextFindingIDs are the ledger findings the base context carries
	// into every prompt this run assembles, captured when the read context was
	// built. Handed to the per-area context providers as ExcludeIDs, so their
	// own budget is spent on findings relevant to the area under analysis
	// rather than on re-printing what the prompt above them already says.
	baseContextFindingIDs []string

	// recommendationVerdicts is the resolved per-project set of validation
	// verdicts that make an insight eligible for recommendation generation
	// (from DiscoveryOptions.RecommendationVerdicts). A set for O(1) lookup in
	// filterEligibleInsights. Empty is treated as the default
	// {confirmed, supported} when built in RunDiscovery, so a run always has a
	// non-empty eligibility set.
	recommendationVerdicts map[valmodels.Status]bool

	// modelWindowRepo persists a context window learned from an overflow 400
	// so a later run for the same project+model budgets correctly up front.
	// Optional — nil skips cross-run persistence (unit tests, and until the
	// repo is wired).
	modelWindowRepo modelWindowPersister

	vectorStore vectorstore.Provider
	// vectorStoreConfigured mirrors OrchestratorOptions.VectorStoreConfigured.
	vectorStoreConfigured bool
	embeddingProvider     goembedding.Provider
	embedIndexStore       EmbedIndexStore

	// insightVectors holds every insight vector this run has embedded, keyed
	// by the embedding TEXT. The mid-run consolidation pass fills it and
	// Phase 9 reads it, so a run embeds each insight exactly once however
	// many times it is compared. See cacheInsightVector.
	insightVectors map[string][]float64
	// consolidationKept is the set of pairs the consolidation pass
	// adjudicated and decided to leave standing, so Phase 9 does not fold
	// them the other way round. See keepPair.
	consolidationKept map[string]struct{}
	// checkpointIDByLive maps an insight id this attempt minted onto the id
	// the run's CHECKPOINTS hold for the same insight, for the areas this
	// attempt restored. Set once before the analysis loop and added to as
	// each area restores — it is the same map the loop threads for Phase 5's
	// stored citations, held here because the checkpoint writers need it too:
	// a consolidation mark into a restored area has to be STORED by the
	// stable id or a third attempt cannot follow it. See
	// withCheckpointStableMarks.
	checkpointIDByLive map[string]string

	// embedder + schemaRetriever are the Qdrant-backed schema retrieval
	// layer (top-K relevant tables in the prompt instead of dumping the
	// full catalog). Required — discovery is gated on schema_index_status
	// == "ready" upstream, so the indexer has populated both Mongo and
	// Qdrant by the time we run.
	embedder        Embedder
	schemaRetriever *schema_retrieve.Retriever

	// schemaCache + warehouseHash drive the bulk schemas-map lookup that
	// used to live as a per-table live re-discovery against the warehouse.
	// The cache is populated by the schema indexer (see
	// agentserver/index_schema.go) and indexed by WarehouseConfigHash so
	// any warehouse-config change self-invalidates the cache.
	schemaCache SchemaCache
	// catalogRefs holds the items a catalog-shaped datasource offers, loaded
	// alongside the schemas map. Nil for a table-shaped source. The schema
	// provider needs them: without them its staleness filter rejects every
	// catalog hit, so search returns nothing for exactly the sources that
	// have nothing but catalog items.
	catalogRefs []string
	// runCatalogRefs is every catalog-shaped datasource's items for THIS run,
	// keyed by datasource id — the same authority the schema provider filters
	// hits against, kept so the end-of-run reflection can read it.
	//
	// Reflection needs it because it runs from the persisted DiscoveryResult,
	// and a result's Schemas map is tables: a cube contributes nothing to it,
	// so a phase reading only the result cannot tell a project with a cube
	// from one without. Captured where the run wires it rather than re-read,
	// so what reflection reasons about is what exploration could actually
	// query.
	runCatalogRefs map[string][]string
	warehouseHash  string
	warehouseID    string

	// warehouseProviders holds one live warehouse provider per datasource
	// id for a multi-warehouse run (keyed by normalised id, primary
	// included). warehouses carries their configs (datasets, filter, card,
	// per-datasource pack). Both empty / single-entry on a single-warehouse
	// run, where RunDiscovery takes the unchanged primary-only path. See
	// orchestrator_multiwarehouse.go.
	warehouseProviders map[string]gowarehouse.Provider
	warehouses         []models.WarehouseConfig
}

// OrchestratorOptions configures the orchestrator.
type OrchestratorOptions struct {
	AIClient  *ai.Client
	Warehouse gowarehouse.Provider

	ContextRepo   *database.ContextRepository
	DiscoveryRepo *database.DiscoveryRepository
	// DiscoveryLogRepo persists the per-step / per-area / per-result rows
	// (exploration_steps, analysis_steps, validation_results,
	// recommendation_log) that used to be embedded arrays inside the
	// discoveries document. Optional — when nil the orchestrator skips
	// the per-step persistence and only the parent DiscoveryResult lands
	// in Mongo. Production builds always wire this; the nil branch exists
	// for unit tests that don't bring up MongoDB.
	DiscoveryLogRepo *database.DiscoveryLogRepository
	// DiscoveryQuestionRepo persists clarifying questions generated at the end
	// of a run. Optional — nil disables the questions phase (unit / single-binary
	// builds without MongoDB).
	DiscoveryQuestionRepo *database.DiscoveryQuestionRepository
	// Discovery Ledger repos (compounding discovery). Optional — nil disables
	// the reflection phase (unit / single-binary builds without MongoDB).
	LedgerRepo         *database.LedgerRepository
	LedgerFindingRepo  *database.LedgerFindingRepository
	LedgerTaskRepo     *database.LedgerTaskRepository
	LedgerLearningRepo *database.LedgerLearningRepository
	LedgerProposalRepo *database.LedgerProposalRepository
	FeedbackRepo       *database.FeedbackRepository
	DebugLogRepo       *database.DebugLogRepository

	RunRepo *database.RunRepository
	// RunStepRepo persists the per-step rows that used to live as an
	// embedded `steps` array on the discovery_runs document. Required —
	// without it the status reporter has nowhere to write the live step
	// stream and the dashboard's progress feed goes dark.
	RunStepRepo *database.RunStepRepository
	RunID       string

	ProjectID string
	Domain    string
	Category  string
	// Language is the human-readable output language for narrative
	// fields (insight names/descriptions, recommendation titles, etc).
	// Substituted into prompts as {{LANGUAGE}}. Empty resolves to
	// "English" so legacy projects keep their pre-feature behavior.
	Language       string
	Profile        map[string]interface{}
	ProjectPrompts *models.ProjectPrompts
	// ScoringConfig is the severity weighting pinned on this run's document
	// at its first attempt. Nil means nothing was pinned -- a run older than
	// the field -- and leaves every area at the engine default, which is what
	// a run that recorded no weights was scored under.
	//
	// Read from here rather than from ProjectPrompts on purpose: a resume
	// must score with the weights its run STARTED with, and the project's are
	// whatever they have since been changed to.
	ScoringConfig *gomodels.RunScoringConfig
	Datasets      []string
	FilterField   string
	FilterValue   string
	LLMProvider   string
	LLMModel      string
	// LLMConfig is the project's LLM provider config (project.LLM.Config),
	// carrying the max_input_tokens / max_output_tokens operator overrides used
	// when budgeting output against the model window. Optional.
	LLMConfig gollm.ProviderConfig
	// LLMInputWindow / LLMOutputCap are the effective context window and output
	// cap resolved at run start (override → live auto-detection → catalog →
	// default). Zero means the orchestrator resolves from the catalog/override
	// on demand.
	LLMInputWindow int
	LLMOutputCap   int
	// LayerClients resolves each LLM layer to its own provider, model, client
	// and budget (per-layer models, #407). Nil ⇒ every layer uses AIClient
	// and the LLMInputWindow / LLMOutputCap below, which is exactly today's
	// single-model behaviour.
	LayerClients ai.LayerSet

	// ModelWindowRepo persists a context window learned from an overflow 400.
	// Optional — nil skips cross-run persistence.
	ModelWindowRepo   modelWindowPersister
	WarehouseProvider string // provider id used to label warehouse-query debug rows
	EnableDebugLogs   bool

	// Optional — nil if Qdrant/embedding not configured
	VectorStore vectorstore.Provider
	// VectorStoreConfigured is whether this DEPLOYMENT has a vector store,
	// which VectorStore being nil does not answer: initQdrant returns nil
	// both when QDRANT_URL is unset and when its health check fails, and the
	// caller logs the second and carries on. Only retirement needs to tell
	// those apart — see retireDeps.vectorsExpected.
	VectorStoreConfigured bool
	EmbeddingProvider     goembedding.Provider

	// EmbedIndexStore is needed for Phase 8 to write to insights/recommendations collections
	EmbedIndexStore EmbedIndexStore

	// DiscoveryCheckpointRepo persists one row per exploration step so a run
	// killed mid-flight can be resumed from it. Nil disables checkpointing.
	DiscoveryCheckpointRepo *database.DiscoveryCheckpointRepository

	// DiscoveryAnalysisCheckpointRepo persists one row per COMPLETED
	// analysis area so a resumed run restores those areas instead of
	// re-running them. Nil disables per-area resume; exploration
	// checkpointing is unaffected either way.
	DiscoveryAnalysisCheckpointRepo *database.DiscoveryAnalysisCheckpointRepository

	// DiscoveryAnalysisDraftRepo persists an analysis area that has been
	// analysed but not yet validated, so a resumed run finishes it rather
	// than re-analysing and re-validating it. Nil disables per-insight
	// resume; per-area resume and exploration checkpointing are unaffected.
	DiscoveryAnalysisDraftRepo *database.DiscoveryAnalysisDraftRepository

	// DiscoveryRecommendationCheckpointRepo persists a finished Phase 5 and
	// its per-recommendation validation verdicts. Nil disables recommendation
	// resume; every other checkpoint seam is unaffected.
	DiscoveryRecommendationCheckpointRepo *database.DiscoveryRecommendationCheckpointRepository

	// SchemaRetriever is the Qdrant-backed top-K schema retriever.
	// Required — discovery is gated on schema_index_status == "ready",
	// so the indexer has built the per-project Qdrant collection before
	// we get here. Passing nil produces a hard error at run time rather
	// than silently regressing to the legacy keyword-match heuristic.
	SchemaRetriever *schema_retrieve.Retriever

	// SchemaCache is the per-project schema cache populated by the
	// schema indexer (see agentserver/index_schema.go). Required for the
	// same reason as SchemaRetriever — without it the orchestrator would
	// re-issue ~one SELECT per warehouse table to rebuild the schemas
	// map, which is exactly the behavior the schema-retrieval feature
	// replaces.
	SchemaCache SchemaCache

	// WarehouseHash is the hash that keys the SchemaCache lookup. Caller
	// computes it once from the project's WarehouseConfig (matches what
	// the indexer wrote with) so a config change naturally misses the
	// cache and surfaces the "re-index required" error rather than
	// returning stale schemas.
	WarehouseHash string

	// WarehouseID scopes the SchemaCache lookup to one warehouse so a
	// discovery run reads only the catalog of the warehouse it targets.
	// Empty resolves to the project's default/primary warehouse. On a
	// multi-warehouse run this is the PRIMARY id — the default target for a
	// statement that names no datasource_id.
	WarehouseID string

	// WarehouseProviders holds one live warehouse provider per datasource
	// (keyed by warehouse id, primary included) for a multi-warehouse run.
	// Warehouses carries the matching configs. When both have >1 entry the
	// orchestrator runs multi-hop discovery (exploration hops between
	// datasources); otherwise it takes the unchanged single-warehouse path
	// against Warehouse. Optional — nil keeps legacy single-warehouse
	// behaviour.
	WarehouseProviders map[string]gowarehouse.Provider
	Warehouses         []models.WarehouseConfig

	// RunStepIndex is the per-run vector index of exploration steps.
	// Required — the analysis phase uses it to rank steps per area.
	// A nil value here surfaces as a hard error when discovery
	// starts so a misconfigured agent doesn't silently regress to
	// the old keyword-only selection.
	RunStepIndex RunStepIndex
}

// setLLMPhase tags the following LLM calls on the shared client with the
// discovery phase, so the usage log, the policy usage event and the debug log
// attribute tokens (and cost) to the phase that spent them. No-op without an
// aiClient.
//
// Each layer's own client is tagged at construction instead, so these calls
// only matter on the single-client path — but they are kept unconditional:
// aiClient is the default layer's client there too, and it is what every call
// site that names no layer uses.
func (o *Orchestrator) setLLMPhase(phase string) {
	if o.aiClient != nil {
		o.aiClient.SetPhase(phase)
	}
}

// layer returns a layer's resolved LLM, or nil when this run has no per-layer
// set (one model for everything).
func (o *Orchestrator) layer(name string) *ai.LayerLLM {
	if o.layers == nil {
		return nil
	}
	return o.layers.For(name)
}

// ai returns the ai.Client a layer's calls go through.
//
// Each layer's client is already tagged with its phase, carries its own
// reasoning setting and reports its own model, so there is no phase to set
// here — which is why the old setLLMPhase, and in particular the flip-flopping
// pairs around the validation phases, are gone.
//
// Falls back to the single client when this run has no per-layer set, so an
// Orchestrator constructed without one behaves exactly as before.
func (o *Orchestrator) ai(name string) *ai.Client {
	if l := o.layer(name); l != nil && l.Client != nil {
		return l.Client
	}
	return o.aiClient
}

// NewOrchestrator creates a new discovery orchestrator.
func NewOrchestrator(opts OrchestratorOptions) *Orchestrator {
	var debugLogger *debug.Logger
	if opts.DebugLogRepo != nil {
		debugLogger = debug.NewLogger(debug.LoggerOptions{
			Repo:              opts.DebugLogRepo,
			AppID:             opts.ProjectID,
			Enabled:           opts.EnableDebugLogs,
			DiscoveryRunID:    opts.RunID,
			WarehouseProvider: opts.WarehouseProvider,
		})
	}

	// The debug logger is created here, so it has to reach EVERY layer's
	// client — attaching it to one would silently switch debug logging off
	// for sixteen layers of a mixed pipeline.
	if debugLogger != nil {
		if opts.AIClient != nil {
			opts.AIClient.SetDebugLogger(debugLogger)
		}
		if opts.LayerClients != nil {
			seen := map[*ai.Client]bool{opts.AIClient: true}
			for _, name := range append([]string{llmlayer.DefaultLayer}, llmlayer.Keys()...) {
				l := opts.LayerClients.For(name)
				if l == nil || l.Client == nil || seen[l.Client] {
					continue
				}
				seen[l.Client] = true
				l.Client.SetDebugLogger(debugLogger)
			}
		}
	}

	// Verifier agent is constructed inside RunDiscovery once the
	// schema provider + query executor exist; the older single-pass
	// validators have been removed.

	// Status reporter for live updates. Per-step rows go to the
	// discovery_run_steps collection via RunStepRepo (split out of the
	// run doc to avoid the 16MB-array problem); run-doc-level updates
	// (status / phase / counters) stay on RunRepo.
	statusReporter := NewStatusReporter(opts.RunRepo, opts.RunStepRepo, opts.ProjectID, opts.RunID, 0)

	// Normalize a typed-nil concrete pointer back to an untyped-nil
	// interface so the `o.discoveryLogRepo == nil` guard in
	// persistSplitLogs is not fooled by Go's interface-conversion
	// semantics: passing a nil *DiscoveryLogRepository through a
	// concrete-pointer field would otherwise produce a non-nil
	// interface value with a nil concrete pointer, and the persistence
	// branch would dereference it.
	var discoveryLogRepo discoveryLogPersister
	if opts.DiscoveryLogRepo != nil {
		discoveryLogRepo = opts.DiscoveryLogRepo
	}

	// Same normalization for the checkpoint store: a nil
	// *DiscoveryCheckpointRepository boxed into the interface would make the
	// `o.checkpointRepo == nil` guard false and the checkpoint path
	// dereference it on the first step.
	var checkpointRepo explorationCheckpointStore
	if opts.DiscoveryCheckpointRepo != nil {
		checkpointRepo = opts.DiscoveryCheckpointRepo
	}

	// And the same for the analysis-area store, for the same reason.
	var analysisCheckpointRepo analysisCheckpointStore
	if opts.DiscoveryAnalysisCheckpointRepo != nil {
		analysisCheckpointRepo = opts.DiscoveryAnalysisCheckpointRepo
	}

	// And for the two finer checkpoint seams, for the same reason again.
	var analysisDraftRepo analysisDraftStore
	if opts.DiscoveryAnalysisDraftRepo != nil {
		analysisDraftRepo = opts.DiscoveryAnalysisDraftRepo
	}
	var recommendationCheckpointRepo recommendationCheckpointStore
	if opts.DiscoveryRecommendationCheckpointRepo != nil {
		recommendationCheckpointRepo = opts.DiscoveryRecommendationCheckpointRepo
	}

	// Same typed-nil → untyped-nil normalization as discoveryLogRepo so the
	// `o.questionRepo == nil` guard in runPhaseQuestions is not fooled by a nil
	// concrete pointer boxed into a non-nil interface.
	var questionRepo questionPersister
	if opts.DiscoveryQuestionRepo != nil {
		questionRepo = opts.DiscoveryQuestionRepo
	}

	// Same typed-nil → untyped-nil normalization for the ledger repos, so the
	// nil guards in RunPhaseReflection are not fooled by a nil concrete pointer
	// boxed into a non-nil interface.
	var ledgerRepo ledgerStore
	if opts.LedgerRepo != nil {
		ledgerRepo = opts.LedgerRepo
	}
	var findingRepo findingStore
	if opts.LedgerFindingRepo != nil {
		findingRepo = opts.LedgerFindingRepo
	}
	var taskRepo taskStore
	if opts.LedgerTaskRepo != nil {
		taskRepo = opts.LedgerTaskRepo
	}
	var learningRepo learningStore
	if opts.LedgerLearningRepo != nil {
		learningRepo = opts.LedgerLearningRepo
	}
	var proposalRepo proposalStore
	if opts.LedgerProposalRepo != nil {
		proposalRepo = opts.LedgerProposalRepo
	}

	return &Orchestrator{
		aiClient:               opts.AIClient,
		warehouse:              opts.Warehouse,
		contextRepo:            opts.ContextRepo,
		discoveryRepo:          opts.DiscoveryRepo,
		discoveryLogRepo:       discoveryLogRepo,
		questionRepo:           questionRepo,
		ledgerRepo:             ledgerRepo,
		findingRepo:            findingRepo,
		taskRepo:               taskRepo,
		learningRepo:           learningRepo,
		proposalRepo:           proposalRepo,
		feedbackRepo:           opts.FeedbackRepo,
		debugLogRepo:           opts.DebugLogRepo,
		debugLogger:            debugLogger,
		statusReporter:         statusReporter,
		projectID:              opts.ProjectID,
		domain:                 opts.Domain,
		category:               opts.Category,
		language:               opts.Language,
		profile:                opts.Profile,
		projectPrompts:         opts.ProjectPrompts,
		datasets:               opts.Datasets,
		filterField:            opts.FilterField,
		warehouseProviderSlug:  opts.WarehouseProvider,
		filterValue:            opts.FilterValue,
		llmProvider:            opts.LLMProvider,
		llmModel:               opts.LLMModel,
		llmConfig:              opts.LLMConfig,
		layers:                 opts.LayerClients,
		calibratedWindows:      map[string]int{},
		llmInputWindow:         opts.LLMInputWindow,
		llmOutputCap:           opts.LLMOutputCap,
		modelWindowRepo:        opts.ModelWindowRepo,
		vectorStore:            opts.VectorStore,
		vectorStoreConfigured:  opts.VectorStoreConfigured,
		embeddingProvider:      opts.EmbeddingProvider,
		embedIndexStore:        opts.EmbedIndexStore,
		checkpointRepo:         checkpointRepo,
		analysisCheckpointRepo: analysisCheckpointRepo,
		analysisDraftRepo:      analysisDraftRepo,

		recommendationCheckpointRepo: recommendationCheckpointRepo,
		embedder:                     opts.EmbeddingProvider, // same interface, named differently to avoid ambiguity
		schemaRetriever:              opts.SchemaRetriever,
		schemaCache:                  opts.SchemaCache,
		warehouseHash:                opts.WarehouseHash,
		warehouseID:                  opts.WarehouseID,
		warehouseProviders:           opts.WarehouseProviders,
		warehouses:                   opts.Warehouses,
		runStepIndex:                 opts.RunStepIndex,
		runID:                        opts.RunID,
		scoringCfg:                   runScoringConfig(opts.ScoringConfig),
		areaRisk:                     runAreaRisk(opts.ScoringConfig),
	}
}

// runScoringConfig is this build's calibration with the run's pinned category
// weights folded into it.
//
// The weights are taken from the pin verbatim rather than re-resolved from the
// project, because the pin IS the resolution: whichever attempt wrote it ran
// scoring.ResolveSeverity over the project as it stood then, and re-doing that
// here is precisely what a resume must not do.
func runScoringConfig(pinned *gomodels.RunScoringConfig) scoring.Config {
	cfg := scoring.DefaultConfig()
	if pinned != nil && len(pinned.CategoryWeights) > 0 {
		cfg.Severity.CategoryWeights = pinned.CategoryWeights
	}
	return cfg
}

// runAreaRisk is the per-area half of the same pin. Nil for a run that pinned
// nothing, which leaves every lookup empty and every area at the default
// weight with no flags.
func runAreaRisk(pinned *gomodels.RunScoringConfig) map[string]gomodels.RunAreaRisk {
	if pinned == nil {
		return nil
	}
	return pinned.Areas
}

// DiscoveryOptions configures a discovery run.
type DiscoveryOptions struct {
	MaxSteps int
	// MinSteps is a floor on exploration steps — early "done" signals below
	// this value are rejected and exploration continues. Zero disables it.
	MinSteps              int
	IncludeExplorationLog bool
	TestMode              bool
	SelectedAreas         []string // if set, only run these analysis areas (partial run)

	// ValidationEnabled is the resolved per-project toggle for the
	// LLM-native verifier + refuter pipeline. The caller resolves
	// project.EffectiveValidationEnabled() into a bool. When false the
	// orchestrator skips constructing the verifier agent for this run —
	// validationPhase falls through to the nil-agent branch, stamping
	// every insight + recommendation with combined=validation_disabled
	// (and backfilling the legacy Status field for old consumers).
	ValidationEnabled bool

	// SmartOverflowEnabled is the resolved per-project toggle for the analysis
	// picker's smart budget-overflow handling (dedup + breadcrumb + tighter
	// re-compaction). The caller resolves project.EffectiveSmartOverflowEnabled()
	// into a bool. Only affects runs whose picked evidence exceeds the window
	// budget; inert on big-window models.
	SmartOverflowEnabled bool

	// ReasoningEnabled is the resolved model-agnostic per-project "Enable
	// reasoning" toggle (project.EffectiveReasoningEnabled()). When true the run
	// treats the model as reasoning-effective: window-budgeted exploration
	// output headroom (R3) + ReasoningEffort=on on every LLM call. Default off
	// = today, so big models are byte-identical.
	ReasoningEnabled bool

	// RecommendationVerdicts is the resolved per-project set of validation
	// verdicts that make an insight eligible for recommendation generation
	// (project.EffectiveRecommendationVerdicts()). Empty means "use the default"
	// ({confirmed, supported} — today's IsTerminalPositive filter), so an
	// unset/legacy project produces the identical recommender input.
	RecommendationVerdicts []valmodels.Status

	// ClarifyingQuestionsEnabled is the resolved per-project toggle for the
	// clarifying-questions phase (project.EffectiveClarifyingQuestionsEnabled(),
	// default-on). When false the orchestrator skips question generation. The
	// deployment-availability flag (DISCOVERY_QUESTIONS_ENABLED, default off) is
	// the other gate — both must be on.
	ClarifyingQuestionsEnabled bool

	// ReflectionEnabled is the resolved per-project toggle for the end-of-run
	// reflection / Discovery Ledger phase (project.EffectiveReflectionEnabled(),
	// default-on). The deployment-availability flag (DISCOVERY_REFLECTION_ENABLED,
	// also default-on) is the other gate — both must be on.
	ReflectionEnabled bool

	// Resume carries the previous attempts' checkpointed state when this run
	// re-enters an existing runID. Nil for every ordinary run, which then
	// behaves exactly as it did before resume existed.
	Resume *ResumeState
}

// RunDiscovery executes the complete discovery process.
func (o *Orchestrator) RunDiscovery(ctx context.Context, opts DiscoveryOptions) (*models.DiscoveryResult, error) {

	// Discovery runs execute as a staged pipeline:
	//   Phase 1  -> Load historical/project context
	//   Phase 2  -> Load cached schemas and prepare prompts
	//   Phase 3  -> Run autonomous exploration against the warehouse
	//   Phase 4  -> Analyze exploration results by business area
	//   Phase 4.5-> Validate generated insights
	//   Phase 5  -> Generate recommendations from validated insights
	//   Phase 5.5-> Validate recommendations
	//   Phase 6  -> Update reusable project context
	//   Phase 7  -> Persist discovery results
	//   Phase 8  -> Embed/index results for retrieval
	// Each phase updates the StatusReporter so the UI can track
	// live discovery progress and intermediate results.

	// Self-calibration: learn the model's true context window from any
	// context-overflow 400 (across every phase that calls the LLM) so the
	// remaining areas re-budget against it and a later run starts correct.
	o.installContextWindowObserver(ctx)

	// Reasoning opt-in: the model-agnostic per-project "Enable reasoning"
	// toggle (Settings → Advanced), OR a legacy llm.config flag for
	// back-compat. When on, request reasoning on every LLM call. Default off =
	// today, so big models are byte-identical. Providers that wire native
	// thinking (Ollama, capability-gated) act on it; others ignore the param
	// and just get the R3 exploration headroom.
	o.reasoningEnabled = opts.ReasoningEnabled
	if o.aiClient != nil {
		o.aiClient.SetReasoning(o.reasoningEnabled || gollm.ReasoningEnabled(o.llmConfig))
	}

	// Clarifying-questions opt-out: the per-project Settings toggle (default on).
	// The post-run questions hop also checks the deployment-availability flag.
	o.clarifyingQuestionsEnabled = opts.ClarifyingQuestionsEnabled

	// Reflection / Discovery Ledger opt-out: the per-project Settings toggle
	// (default on). The post-run reflection hop also checks the deployment flag.
	o.reflectionEnabled = opts.ReflectionEnabled

	// Recommendation eligibility: the per-project set of validation verdicts an
	// insight must carry to flow to the recommender (Settings → Advanced). Empty
	// falls back to the default {confirmed, supported} so unset/legacy projects
	// reproduce today's IsTerminalPositive filter exactly.
	verdicts := opts.RecommendationVerdicts
	if len(verdicts) == 0 {
		verdicts = valmodels.DefaultRecommendationVerdicts()
	}
	o.recommendationVerdicts = make(map[valmodels.Status]bool, len(verdicts))
	for _, s := range verdicts {
		o.recommendationVerdicts[s] = true
	}

	// Set max steps for accurate progress reporting
	o.statusReporter.maxSteps = opts.MaxSteps
	if o.statusReporter.maxSteps <= 0 {
		o.statusReporter.maxSteps = 100
	}

	// Resume state, if any. Read through the nil-safe helpers from here on,
	// so every branch below reads the same on a normal run as it did before
	// resume existed.
	o.resume = opts.Resume

	// Which attempt this process is, so the terminal status write cannot be
	// overwritten by a previous attempt's agent that is somehow still alive
	// (see database.attemptFilter). Must come after o.resume is assigned —
	// read before it, this would be 1 on every attempt and fence nothing.
	o.statusReporter.attempt = o.resume.attemptNumber()

	// A resumed run HAS checkpoints — that is what it was resumed from — so
	// it is resumable before it writes a single new one. Set here rather than
	// only when a checkpoint lands, because the skip-exploration path never
	// writes one: the engine does not run. Without this, a resumed run that
	// then failed in analysis would drop its per-run vector index on the way
	// out even though its checkpoints survive, and the next resume would pay
	// to re-embed every step it replays.
	if o.resume.prefixLen() > 0 || o.resume.explorationComplete() {
		o.keepStepIndex = true
	}
	// A resumed run's replayable prefix is contiguous by construction —
	// LoadPrefix only ever returns 1..N with no gap — so it is where this
	// attempt's own contiguity continues from.
	o.contiguousCheckpointThrough = o.resume.prefixLen()

	applog.WithFields(applog.Fields{
		"project_id":           o.projectID,
		"domain":               o.domain,
		"category":             o.category,
		"attempt":              o.resume.attemptNumber(),
		"replayable_steps":     o.resume.prefixLen(),
		"exploration_complete": o.resume.explorationComplete(),
	}).Info("Starting discovery run")

	if detail := o.resumePhaseDetail(); detail != "" {
		// Say what is happening, so the live panel explains a run that
		// starts at step 42 instead of appearing to stall at step 1.
		o.statusReporter.SetPhase(ctx, models.PhaseExploration, detail, 10)
	}

	startTime := time.Now()
	// Same instant, reachable from the pause seams deep in the pipeline — see
	// Orchestrator.attemptStartedAt.
	o.attemptStartedAt = startTime

	// Get prompts from project configuration (fully seeded at project creation)
	prompts, analysisAreas := o.resolvePrompts()

	// Build filter clause
	filterClause := o.buildFilterClause()

	// Datasets info for prompts — show all available datasets
	datasetsStr := strings.Join(o.datasets, ", ")

	// Initialize query executor (uses the warehouse provider which can query any dataset)
	sqlFixer := o.newQueryFixer(o.warehouse, datasetsStr, filterClause)
	executor := queryexec.NewQueryExecutor(queryexec.QueryExecutorOptions{
		Warehouse:    o.warehouse,
		ProviderSlug: o.warehouseProviderSlug,
		SQLFixer:     sqlFixer,
		DebugLogger:  o.debugLogger,
		MaxRetries:   5,
		FilterField:  o.filterField,
		FilterValue:  o.filterValue,
	})

	// Initialize the LLM-native validation agent.
	// Construction requires aiClient; an absent client → no agent →
	// every doc gets Combined=validation_disabled. We ALSO skip
	// construction when the project's ValidationEnabled toggle is off
	// — same end state, no LLM cost burned. The nil-agent branch in
	// validationPhase.validateInsights / validateRecommendations stamps
	// every doc with combined=validation_disabled + backfills the
	// legacy Status field.
	if o.aiClient != nil && opts.ValidationEnabled {
		o.validationCfg, o.validationCaps = verifier.LoadConfigFromEnv()
		o.sizeValidationBudgets()

		// The verifier and the refuter are separate layers, so a project can
		// run the two halves on different models. The mode-keyed client set is
		// built only when this run has one; otherwise both modes share the one
		// client, exactly as before.
		//
		// The refuter's client is only resolved when the refuter will actually
		// run — a refuter-disabled run must not build a provider it never
		// calls.
		var va *verifier.Agent
		var vErr error
		if o.layers != nil {
			byMode := map[valmodels.AgentMode]verifier.LLMClient{
				valmodels.ModeVerifier: o.ai(llmlayer.LayerValidationVerifier),
			}
			if o.validationCfg.RefuterEnabled {
				byMode[valmodels.ModeRefuter] = o.ai(llmlayer.LayerValidationRefuter)
			}
			va, vErr = verifier.NewAgentPerMode(byMode, o.ai(llmlayer.LayerValidationVerifier), o.validationCfg)
		} else {
			va, vErr = verifier.NewAgent(o.aiClient, o.validationCfg)
		}
		if vErr != nil {
			return nil, fmt.Errorf("init validation agent: %w", vErr)
		}
		o.validationAgent = va
	}

	// Note: live SchemaDiscovery is intentionally NOT constructed here.
	// Discovery runs require a ready schema index (API gates on
	// schema_index_status == "ready"), so o.schemaCache.Find returns
	// the full schemas map without touching the warehouse. The indexer
	// owns live discovery; the run loop never re-issues per-table
	// SELECTs during a discovery.

	// Phase 1: Load project context + previous discoveries + feedback
	applog.Info("Phase 1: Loading project context")
	o.statusReporter.SetPhase(ctx, models.PhaseInit, "Loading project context...", 5)
	projectCtx, err := o.loadProjectContext(ctx)
	if err != nil {
		applog.WithError(err).Warn("Failed to load project context, starting fresh")
		projectCtx = models.NewProjectContext(o.projectID)
	}

	// Load previous discoveries and feedback for context awareness
	prevInsights, prevRecs, feedbackSummaries := o.loadPreviousDiscoveryContext(ctx)
	applog.WithFields(applog.Fields{
		"prev_insights":  len(prevInsights),
		"prev_recs":      len(prevRecs),
		"feedback_items": len(feedbackSummaries),
	}).Info("Previous context loaded")

	// Discovery Ledger read context (compounding discovery): the accumulated,
	// RANKED findings-with-substance, the coverage map, and the open next-task
	// queue. Empty for legacy projects / community builds, in which case
	// buildPreviousContext falls back to the older capped insight dump.
	// Phase 2: Load schemas from the per-project schema cache.
	// (Discovery is gated on schema_index_status == "ready"; the indexer
	// has already populated the cache and the Qdrant collection.)
	applog.Info("Phase 2: Loading schemas from cache")
	o.statusReporter.SetPhase(ctx, models.PhaseSchemaDiscovery, "Loading cached warehouse schemas...", 8)
	schemas, err := o.discoverSchemas(ctx)
	if err != nil {
		return nil, fmt.Errorf("schema cache lookup failed: %w", err)
	}
	applog.WithField("tables", len(schemas)).Info("Schemas loaded from cache")

	// Build the catalog the LLM sees in its system prompt: one line per
	// table. We DO NOT pre-populate per-table column / sample detail —
	// that arrives on demand via the lookup_schema action, served by
	// the SchemaProvider wired below. This is the architectural change
	// that bounds prompt growth (full discussion in
	// docs/architecture/agent-on-demand-schema.md).
	//
	// A partial run explores for its selected areas only — see
	// focusExploration — so the catalog's keyword hints come from those
	// areas, not from the ones the run will never analyse.
	focus := o.focusExploration(analysisAreas, opts.SelectedAreas, prompts.AnalysisAreas, datasetsStr)
	if len(focus.areas) != len(analysisAreas) {
		applog.WithFields(applog.Fields{
			"requested": opts.SelectedAreas,
			"matched":   len(focus.areas),
		}).Info("Partial run — exploration focused on the selected areas")
	}
	keywords := o.collectAreaKeywords(focus.areas)

	// Multi-warehouse (multi-hop) discovery: when the run wires more than
	// one datasource, build a per-datasource execution context — one
	// executor per datasource, the merged catalog + table→datasource index,
	// and the descriptors the grouped catalog + prompt render from. The
	// single-warehouse path is unchanged (dc stays nil). See
	// orchestrator_multiwarehouse.go.
	var dc *datasourceContext
	if o.isMultiWarehouse() {
		dc, err = o.buildDatasourceContext(ctx)
		if err != nil {
			return nil, fmt.Errorf("build multi-warehouse context: %w", err)
		}
		// The schema provider + telemetry read the merged cross-warehouse
		// catalog from here on.
		schemas = dc.mergedSchemas
	}

	var rendered *Rendered
	if dc != nil {
		rendered = o.buildGroupedCatalog(dc, keywords)
	} else {
		rendered = (&SchemaContextBuilder{Schemas: schemas}).BuildCatalog(keywords)
	}
	applog.WithFields(applog.Fields{
		"tables":          len(schemas),
		"catalog_tokens":  rendered.CatalogTokens,
		"catalog_dropped": rendered.CatalogDropped,
	}).Info("Schema catalog built")

	// Stamp telemetry on the run document. Per-action lookup / search
	// counters are bumped separately by the StatusReporter as the
	// engine services each on-demand schema action.
	o.statusReporter.RecordSchemaTelemetry(ctx, rendered.CatalogTokens, len(schemas))

	// SQL fixer + insight validator still consume a single "context"
	// string. Feed them the Level-0 catalog — they don't need the
	// full retrieved block (sample rows aren't useful when the goal is
	// to map an error back to a table name).
	sqlFixer.SetSchemaContext(rendered.Catalog)

	profileStr := "No project profile configured. Analyze the data without game-specific context."
	if len(o.profile) > 0 {
		pj, _ := json.MarshalIndent(o.profile, "", "  ")
		profileStr = string(pj)
	}
	areasDesc := focus.desc

	// Prepare base context (shared across all prompts — substituted once).
	// {{LANGUAGE}} resolves to the project's configured output language;
	// empty falls back to "English" so legacy projects keep working.
	// Per the keep-technical-fields-English clause in base_context.md, SQL,
	// column names, JSON keys, severity values, and analysis_area values
	// stay in English regardless of the chosen output language.
	language := o.language
	if language == "" {
		language = "English"
	}
	// refDataset is the dataset name used to qualify {{REF:table}}
	// placeholders. We pick the first dataset because example SQL
	// snippets in domain-pack prompts target a single dataset (a
	// multi-dataset project still gets dialect-correct refs against
	// its primary dataset, which is what those examples need).
	refDataset := ""
	if len(o.datasets) > 0 {
		refDataset = o.datasets[0]
	}

	// The Discovery Ledger read context (compounding discovery): the
	// accumulated findings, ranked and budgeted against the model window, the
	// coverage map and the open next-task queue. Empty for legacy projects /
	// builds with nothing in the ledger, in which case buildPreviousContext
	// falls back to the older capped insight dump.
	//
	// Built HERE, not at the top of the run, because how many findings fit
	// depends on what the rest of the prompt already costs — and the profile
	// and the pack templates only exist by this point. Choosing the block
	// before measuring them sized it against the whole input allowance, and a
	// project with a large profile or large area templates could then be
	// pushed past its window on a small model: the budget would hand the
	// findings a share of room that the profile had already taken.
	fixedParts := fixedPromptParts{
		Prompts: prompts, Profile: profileStr, Language: language,
		Datasets: datasetsStr, AreasDesc: areasDesc, RefDataset: refDataset,
		// The areas this run will actually analyse. A partial run executes a
		// subset, and sizing the block against the widest template of an area
		// that never enters a prompt can reduce prior context to nothing for
		// no reason — on a 32K model the selected-only figure left 3,699
		// tokens where the all-areas figure left none.
		Areas: selectAreas(analysisAreas, opts.SelectedAreas),
	}
	// rendered is assigned on both branches above and neither builder returns
	// nil, so this is not guarded — a nil check here is also what made
	// staticcheck read the dereferences above as reachable with nil.
	fixedParts.Catalog = rendered.Catalog
	if dc != nil {
		// The routing cards, which are a function of dc alone. The curated
		// correlations appended with them are resolved later and are not here.
		fixedParts.Datasources = renderDatasourcesPromptSection(dc, correlationGuidance{}, partialAreaIDs(analysisAreas, focus.areas))
	}

	// The ledger is read first, then the rest of the prior-knowledge block is
	// rendered around a hole, and only then is it decided how many findings go
	// in the hole — because the coverage map, the saturation reading, the
	// feedback, the earlier recommendations and the open-thread queue are all
	// in the same block, and a findings budget that does not know what they
	// cost is sized against room they have already taken.
	//
	// The saturation reading names the run's own areas: on a partial run,
	// listing the unselected ones as "open ground" would send exploration
	// to areas this run does not analyse.
	lrc := o.loadLedgerReadContext(ctx)
	frame := o.previousContextFrame(projectCtx, prevRecs, feedbackSummaries, lrc, focus.areas)
	fixedParts.PriorHistory = frame.cost()
	o.fitPriorFindings(lrc, o.fixedPromptTokens(ctx, fixedParts), o.priorContextRoom(ctx, fixedParts))

	// Previous discovery insights, recommendations, user feedback, and the
	// Discovery Ledger are merged into a reusable context block injected into the
	// exploration and analysis prompts, so the run continues the investigation
	// (drill / tile the frontier / re-check) instead of re-treading it.
	previousContextStr := frame.with(renderPriorFindingsSlot(lrc, prevInsights))

	// Kept so the recommendations phase can compose this again with a block
	// sized against the payload it actually carries — that phase has no
	// evidence picker to shrink anything, so it is the one that can be pushed
	// past its window by a generous ledger.
	o.baseRebuild = &baseContextRebuild{
		template: prompts.BaseContext, profile: profileStr, language: language,
		refDataset: refDataset, frame: frame, lrc: lrc, prevInsights: prevInsights,
	}

	// baseContext is reused across exploration, analysis, and
	// recommendation prompts. It combines project profile data,
	// previous discoveries, feedback summaries, language settings,
	// and domain-specific instructions into a single prompt context.
	baseContext := o.buildBaseContext(prompts.BaseContext, profileStr, previousContextStr, language, refDataset)

	// The ids this prompt carries, so per-area retrieval can spend its own
	// budget on findings the prompt does not already hold. Read off the
	// TEMPLATE that was just rendered, not off the fit: a project's own
	// base_context may have no {{PREVIOUS_CONTEXT}} slot, and then the fit
	// chose findings that went nowhere — telling retrieval to skip them would
	// withhold prior knowledge the model never saw.
	if lrc != nil {
		o.baseContextFindingIDs = priorFindingIDs(prompts.BaseContext, lrc.findings)
	}

	// Prepare exploration prompt: base context + exploration-specific content.
	// {{SCHEMA_INFO}} is the single canonical schema placeholder; it
	// resolves to the compact catalog (one line per table). Per-table
	// column / sample detail is no longer pre-rendered — the LLM
	// fetches it on demand via the lookup_schema action.
	explorationPrompt := baseContext + "\n\n" + prompts.Exploration
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{DATASET}}", datasetsStr)
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{SCHEMA_INFO}}", rendered.Catalog)
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{FILTER}}", filterClause)
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{FILTER_CONTEXT}}", o.buildFilterContext())
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{FILTER_RULE}}", o.buildFilterRule())
	explorationPrompt = strings.ReplaceAll(explorationPrompt, "{{ANALYSIS_AREAS}}", areasDesc)
	explorationPrompt = substituteDialectTokens(explorationPrompt, o.warehouse, refDataset)

	// Multi-warehouse: append the datasource routing contract + each
	// datasource's routing card and its own domain-pack focus areas, so the
	// agent sets datasource_id per statement, hops between datasources, and
	// applies the right playbook per datasource.
	var guidance correlationGuidance
	if dc != nil {
		// Read only when there is a pair to read about. A run that degraded to
		// one routable datasource cannot correlate, and its result would be
		// discarded by the contract and the wiring both — after waiting out a
		// slow provider to produce it.
		if correlatable(dc) {
			guidance = o.curatedCorrelations(ctx, dc)
		}
		explorationPrompt += renderDatasourcesPromptSection(dc, guidance, partialAreaIDs(analysisAreas, focus.areas))
		o.logCorrelationContract(dc, guidance)
	}

	// Everything above is ours (pack + engine text); normalise it before
	// project knowledge, which is the customer's own content, is appended.
	// Packs are stored per project, and ones written before the action key
	// became "purpose" still teach "thinking" or "rationale", which some
	// models refuse.
	explorationPrompt = ai.NormalizeLegacyActionKey(explorationPrompt)

	// Inject project knowledge sources (no-op if no enterprise plugin loaded
	// or no sources indexed). Query phrased to surface broad domain context
	// useful for any exploration step.
	knowledgeQuery := fmt.Sprintf("data exploration for %s; analysis areas: %s", datasetsStr, o.areaNamesCSV(focus.areas))
	explorationPrompt = o.injectKnowledgeSources(ctx, explorationPrompt, knowledgeQuery, knowledgeTopKExploration, llmlayer.LayerExploration, o.baseContextFindingIDs)

	// Phase 3: Autonomous exploration
	applog.Info("Phase 3: Running autonomous exploration")
	o.statusReporter.SetPhase(ctx, models.PhaseExploration, "Starting autonomous data exploration...", 10)
	o.setLLMPhase(models.PhaseExploration)

	// Build the SchemaProvider that backs the lookup_schema /
	// search_tables actions. The cache provider serves entirely from
	// the schemas map already loaded above + the per-project Qdrant
	// collection, so there is no live warehouse traffic in the
	// exploration loop.
	//
	// Single-warehouse: scope search_tables to this run's warehouse so a
	// shared Qdrant collection doesn't surface a sibling's tables.
	// Multi-warehouse: search_tables spans ALL datasources (empty filter)
	// so the agent can discover tables in any datasource and hop to them;
	// each hit is attributed to its datasource via TableWarehouse and the
	// index payload, and query_data routes per datasource_id.
	schemaSearchWarehouseID := o.warehouseID
	var tableWarehouse map[string]string
	var datasourceTables map[string][]string
	if dc != nil {
		schemaSearchWarehouseID = ""
		tableWarehouse = dc.tableWarehouse
		datasourceTables = make(map[string][]string, len(dc.schemasByDS))
		for id, schemas := range dc.schemasByDS {
			for table := range schemas {
				datasourceTables[id] = append(datasourceTables[id], table)
			}
		}
	}
	o.runCatalogRefs = o.catalogRefsByDatasource(dc)
	schemaProvider, spErr := NewCacheSchemaProvider(CacheSchemaProviderOptions{
		ProjectID:        o.projectID,
		WarehouseID:      schemaSearchWarehouseID,
		Datasets:         o.datasets,
		Schemas:          schemas,
		CatalogRefs:      o.runCatalogRefs,
		TableWarehouse:   tableWarehouse,
		DatasourceTables: datasourceTables,
		Retriever:        o.schemaRetriever,
		Embedder:         o.embedder,
	})
	if spErr != nil {
		// This is a wiring bug — the schema cache lookup above already
		// guarantees Schemas is non-nil. Surface clearly rather than
		// continuing with a nil provider.
		return nil, fmt.Errorf("build schema provider: %w", spErr)
	}

	// schemaProvider is captured here for use by the validationAgent
	// executor constructed below.
	validationSchemaProvider := schemaProvider

	// Counting decorator: every successful upsert bumps the
	// run-level analysis_step_index_upserts counter so the dashboard
	// can show "indexed N of M steps" without re-deriving from the
	// step list.
	var stepIndexer ai.StepIndexer
	if o.runStepIndex != nil {
		stepIndexer = countingStepIndexer{
			inner:    o.runStepIndex,
			reporter: o.statusReporter,
			ctx:      ctx,
			unusable: &o.stepIndexUnusable,
		}
	}

	// Multi-warehouse: hand the engine one executor per datasource so each
	// query_data step routes to the datasource_id it targets. Single-
	// warehouse leaves dsExecutors nil and the engine falls back to the
	// single Executor keyed by the primary.
	var dsExecutors map[string]*queryexec.QueryExecutor
	if dc != nil {
		dsExecutors = dc.executors
	}

	// Resolve the model window + output cap once for the exploration engine's
	// reasoning-aware output budget (R3). At exploration time no overflow has
	// been observed yet, so this is the run-start resolved window (operator
	// override → live auto-detect → catalog → default). Only consulted on the
	// reasoning-effective path — a non-reasoning model keeps today's fixed
	// exploration ceiling regardless of these values.
	exploreWindow, exploreOutputCap := o.budgetFor(llmlayer.LayerExploration)

	// Which stopping rule this run's exploration uses. Logged because the
	// two rules end a run for different reasons, and a run that stopped
	// early is the first thing an operator will want explained.
	reachesCube := runReachesCube(dsExecutors, o.warehouses, o.warehouseProviderSlug)
	applog.WithFields(applog.Fields{
		"reaches_cube":         reachesCube,
		"routable_datasources": len(dsExecutors),
		"min_steps":            opts.MinSteps,
		"max_steps":            opts.MaxSteps,
	}).Info("exploration: stopping rule resolved")

	// The action format the engine states follows the sole datasource's own
	// query language, so a run that can only reach a non-SQL source is never
	// shown a SQL example (nor, for a cube, table lookups).
	soleSlug := soleDatasourceSlug(dsExecutors, o.warehouses, normDatasourceID(o.warehouseID), o.warehouseProviderSlug)

	o.explorationEngine = ai.NewExplorationEngine(ai.ExplorationEngineOptions{
		Client:            o.ai(llmlayer.LayerExploration),
		Executor:          executor,
		Executors:         dsExecutors,
		PrimaryDatasource: normDatasourceID(o.warehouseID),
		TableDatasource:   tableWarehouse,
		MaxSteps:          opts.MaxSteps,
		MinSteps:          opts.MinSteps,
		// A run that can query a cube stops on whether it is still finding
		// anything new, not on a step count — see exploration_stopping.go.
		StopOnNoNewSignal: reachesCube,
		NonSQLLanguage:    gowarehouse.NonSQLLanguageOf(soleSlug),
		QueryGuide:        gowarehouse.QueryGuideOf(soleSlug),
		CubeSource:        providerIsCube(soleSlug),
		Dataset:           datasetsStr,
		SchemaProvider:    schemaProvider,
		StepIndexer:       stepIndexer,
		CorrelationLookup: o.correlationLookup(dc, guidance),
		// The outside-world actions, when this build has a web lookup and
		// the project may reach the web. Nil otherwise: the actions are then
		// never offered.
		WebSearch: o.webAction(ctx, false),
		WebFetch:  o.webAction(ctx, true),

		// R3: reasoning-aware, window-budgeted per-step output ceiling.
		Window:             exploreWindow,
		OutputCap:          exploreOutputCap,
		ReasoningEffective: o.effectiveReasoningFor(llmlayer.LayerExploration),
		// Stream every exploration step to the StatusReporter so the live
		// dashboard can track exploration progress, executed queries,
		// token usage, query fixes, and failures in real time.
		OnStep: func(stepNum int, action, thinking, query string, rowCount int, queryTimeMs int64, queryFixed bool, errMsg string, inputTokens, outputTokens int, warehouseID string) {
			o.statusReporter.AddExplorationStep(ctx, stepNum, action, thinking, query, rowCount, queryTimeMs, queryFixed, errMsg, inputTokens, outputTokens, warehouseID)
		},
		// Durability for the one phase whose cost is irrecoverable. A
		// separate seam from OnStep: that one is the live UI feed and takes
		// a flattened summary, this one takes the whole step plus the
		// action arguments replay needs.
		PersistStep: o.checkpointStep,
		// Replay fences without writing: see fenceReplayedStep.
		FenceReplayedStep: o.fenceReplayedStep,
		// The already-executed prefix to replay instead of re-query. Nil on
		// an ordinary run.
		Resume: o.resume.engineResume(),
	})

	// Defer dropping the per-run Qdrant collection — runs that
	// crash mid-flight rely on the boot-time orphan sweep, but a
	// clean exit (success or failure) cleans up immediately.
	if o.runStepIndex != nil {
		applog.WithField("run_id", o.runID).Debug("orchestrator: per-run step index wired; deferring Drop")
		defer func() {
			// Skipped when the run is ending RESUMABLE — it has live
			// checkpoints, so a resume would otherwise have to pay to
			// re-embed every step it replays. The flag is cleared the
			// moment the checkpoints are discarded, so a successful run
			// still drops its collection here exactly as before.
			//
			// Resume does not DEPEND on the collection surviving: replay
			// re-indexes the prefix idempotently, which is what keeps it
			// working after a hard kill (where this defer never ran) or
			// after the boot sweep already fired.
			if o.keepStepIndex {
				applog.WithField("run_id", o.runID).Info("orchestrator: run is resumable; keeping the per-run step index so a resume reuses it")
				return
			}
			applog.WithField("run_id", o.runID).Debug("orchestrator: dropping per-run step index on exit")
			if err := o.runStepIndex.Drop(ctx); err != nil {
				applog.WithError(err).Warn("Failed to drop per-run step index; orphan sweep will retry on next agent boot")
			}
		}()
	} else {
		applog.WithField("run_id", o.runID).Warn("orchestrator: runStepIndex is nil — analysis will use empty vector hits")
	}

	// A resumed run rebuilds its per-run step index from scratch, rather
	// than reusing whatever the previous attempt left in Qdrant.
	//
	// The surviving collection is indexed up to the step the PREVIOUS
	// attempt reached, and the replayable prefix can be shorter than that:
	// a gap or a stale tail in the checkpoints ends the prefix early, and
	// the steps after it were discarded. Reusing the collection leaves their
	// points in place, so the resumed run would be comparing its new steps
	// against work from a branch it has thrown away — Nearest would score a
	// fresh step as a repeat of a "future" point and the novelty rule could
	// accept completion early, while the analysis picker's top-K would be
	// crowded by hits for steps that are not in the result at all.
	//
	// Rebuilding costs nothing that resume was not already paying. Both
	// resume paths re-upsert every step they replay — replayPrefix per step,
	// reindexReplayedSteps in one go on the skip-exploration path — so the
	// prefix's points are rewritten either way. The only thing the drop
	// removes is the part that should not be there.
	//
	// Gated on ownership, because the drop is DESTRUCTIVE and the collection
	// is keyed on run_id alone: a superseded attempt reaching here would
	// delete the index the live attempt has already rebuilt, and the live
	// attempt would not notice — it re-indexes on replay, which it has
	// already done by then, so its novelty checks and analysis picking would
	// silently degrade to keyword-only for the rest of the run.
	//
	// Unlike the per-write gates declined above, one check fully covers this
	// one: the drop happens once, at a known point, so there is no window
	// left behind it.
	//
	// stopBefore rather than ownershipLost, because this boundary can also
	// honour a cooperative pause: on a resume everything behind it is already
	// checkpointed, so stopping here spends nothing. On a fresh run there is
	// no resume point yet and the gate carries on — see stopBefore.
	if err := o.stopBefore(ctx, "rebuilding the step index"); err != nil {
		return nil, err
	}
	o.rebuildStepIndexForResume(ctx)

	// The feed is attempt-scoped, so this attempt has to own a copy of the
	// prefix's rows or its log starts partway through. Same gate as the
	// index rebuild above covers it: one emission, at a known point.
	o.replayLiveFeedForResume(ctx)

	var explorationResult *ai.ExplorationResult
	if o.resume.explorationComplete() {
		// A previous attempt finished exploration, so there is nothing left
		// to explore: rebuild the result from the checkpoints and go
		// straight to analysis. Zero exploration LLM calls, zero warehouse
		// queries — the acceptance criterion this branch exists for.
		//
		// The engine never runs here, so nothing indexes the steps; the
		// re-index below is what keeps the analysis picker from ranking
		// against an empty collection for the whole run.
		explorationResult = o.explorationFromCheckpoints()
		// This attempt works over the exploration that summary describes,
		// so its attempt is what any analysis area this run restores — or
		// checkpoints — must be stamped with. See
		// models.ExplorationCheckpointSummary.Attempt.
		o.explorationSummaryAttempt = o.resume.Checkpoints.Summary.Attempt
		o.reindexReplayedSteps(ctx, explorationResult.Steps)
		// This path reads the checkpoints without rewriting them, so their
		// retention clock would still be running from the previous attempt.
		// Re-anchor it, or an operator resuming near the retention horizon
		// watches the rows expire mid-run and cannot resume a second time.
		o.refreshCheckpointTTL(ctx)
		applog.WithFields(applog.Fields{
			"run_id": o.runID,
			"steps":  explorationResult.TotalSteps,
		}).Info("Exploration already complete from a previous attempt — skipping Phase 3 entirely")
	} else {
		// Replaying a prefix reads those rows without rewriting them — see
		// the replay fence in exploration_resume.go — so their retention
		// clock is still running from whichever attempt wrote them. Re-anchor
		// it here, once, for the same reason the skip-exploration branch
		// above does: an operator resuming near DISCOVERY_CHECKPOINT_RETENTION
		// would otherwise watch the prefix expire while this attempt is still
		// working, and a second resume would be refused for having nothing to
		// replay — with newer checkpoints sitting right there.
		//
		// Bulk, and lineage-preserving: TouchByRun moves created_at only. It
		// does not touch `attempt`, which is the whole point of not rewriting
		// the rows.
		if len(o.resume.replayableSteps()) > 0 {
			o.refreshCheckpointTTL(ctx)
		}

		var err error
		explorationResult, err = o.explorationEngine.Explore(ctx, ai.ExplorationContext{
			ProjectID:     o.projectID,
			Dataset:       datasetsStr,
			InitialPrompt: explorationPrompt,
		})
		if err != nil {
			// Losing the run to a newer attempt is not a discovery failure.
			// Returned unwrapped so the caller can tell the two apart and
			// exit quietly instead of announcing a failed run that another
			// attempt is still working on.
			if errors.Is(err, ai.ErrAttemptSuperseded) {
				return nil, err
			}
			// A cooperative pause is not a failure either, and THIS is where
			// the status write happens — the engine only signals.
			//
			// Here rather than in the hook that discovered it, because the
			// engine goes on to record the interrupted step's counters and
			// live-feed row, and that recording writes progress through
			// UpdateStatus, whose filter excludes only a cancelled run. A
			// pause written inside the hook would therefore be overwritten
			// with `running` by the very next line of the engine's own
			// iteration, leaving a run nobody is working on looking live. By
			// the time Explore has returned, nothing further will write.
			//
			// Returning before the persistence tail is the other half: a
			// paused run saves no discovery, so there is nothing for a later
			// resume to retire, and its checkpoints survive because
			// discardCheckpoints only runs on a claimed terminal success.
			if errors.Is(err, ai.ErrPauseRequested) {
				return nil, o.pauseAttempt(ctx, o.pauseDetailFor(explorationResult))
			}
			return nil, fmt.Errorf("exploration failed: %w", err)
		}
		// Record that exploration is done BEFORE analysis starts. A run
		// that dies in analysis then resumes straight back into analysis
		// rather than re-exploring, which is the expensive mistake.
		//
		// It is also the last ownership gate before the expensive half of
		// the pipeline: everything after this — analysis, recommendations,
		// validation — would otherwise be spent by a superseded attempt on
		// a result it deletes at the tail.
		summarySignal := o.checkpointExplorationSummary(ctx, explorationResult)
		if summarySignal != nil && !errors.Is(summarySignal, ai.ErrPauseRequested) {
			return nil, summarySignal
		}
		applog.WithField("steps", explorationResult.TotalSteps).Info("Exploration completed")
		// The summary is durable and exploration's own rows are already out,
		// so a signalled stop is taken right here.
		if err := o.pauseIfSignalled(ctx, summarySignal, "Paused after exploration, before analysis — resume to continue"); err != nil {
			return nil, err
		}
	}

	// One line per executed step: the SQL, the row count, any fidelity caveat,
	// and how much of the result the digest reproduces. A no-op unless
	// DISCOVERY_TRACE is set.
	for _, st := range explorationResult.Steps {
		traceExplorationStep(st)
	}

	// Wire the exploration log into the verifier before the analysis loop
	// runs. The verifier renders the SQL of cited source_steps into its
	// generation prompt as authoritative column-grounding evidence — without
	// this wiring it would hallucinate column names on warehouses with
	// non-English / abbreviated columns (customer ticket 2026-04-30).
	// The validation agent now reads explorationResult.Steps directly via
	// the executor; the previous local rebinding here was a refactor
	// leftover (assigned but never used after the scope closed).

	// Phase 4: Analysis by area (dynamic from domain pack)
	// Filter areas if selective run requested
	runAreas := analysisAreas
	runType := "full"
	// If the run requests specific analysis areas, limit execution to
	// only those areas instead of running the full domain pack.
	if len(opts.SelectedAreas) > 0 {
		runType = "partial"
		runAreas = selectAreas(analysisAreas, opts.SelectedAreas)
		applog.WithFields(applog.Fields{
			"requested": opts.SelectedAreas,
			"matched":   len(runAreas),
		}).Info("Selective discovery — running subset of areas")
	}

	applog.Info("Phase 4: Running analysis by area")
	// The last free pause point today: exploration's summary is checkpointed
	// by now, so a run paused here resumes straight into analysis without a
	// single warehouse query. Past this the per-area work is not yet durable,
	// so the gates below stay ownershipLost — see stopBefore.
	if err := o.stopBefore(ctx, "analysis"); err != nil {
		return nil, err
	}
	// The areas a previous attempt already finished, narrowed to the ones
	// THIS run is going to restore. Empty on every run that is not a resume,
	// which is what keeps this phase on exactly the path it always took.
	completedAreas := restorableAreas(runAreas, o.loadCompletedAreas(ctx))
	// And the areas a previous attempt analysed but did not finish validating.
	// Narrowed against the completed set first: a completed checkpoint
	// describes the same area with its validation done, so it supersedes the
	// draft. See loadAreaDrafts.
	areaDrafts := restorableDrafts(runAreas, o.loadAreaDrafts(ctx, completedAreas))
	// Which of this attempt's insight ids the run's checkpoints hold under a
	// different id. Empty on a run that restores nothing, which is what keeps
	// Phase 5 on the path it always took. See storedInsightIDs.
	storedIDByLive := make(map[string]string)
	// The checkpoint writers read the same map, so they are given the same
	// one rather than a copy that could drift from it.
	o.checkpointIDByLive = storedIDByLive
	// The feed is attempt-scoped, so this attempt has to own a copy of the
	// restored areas' rows or its log shows recommendations drawn from
	// insights the operator cannot see. Once, here, in RunAt order — see
	// replayAnalysisFeedForResume.
	o.replayAnalysisFeedForResume(ctx, completedAreas)
	analysisDetail := "Analyzing discoveries by category..."
	if len(completedAreas) > 0 {
		// Same purpose as resumePhaseDetail one phase earlier: the live
		// panel explains why this run is doing less work than its area
		// count suggests, instead of looking like it skipped something.
		analysisDetail = fmt.Sprintf("Analyzing discoveries by category... (%d of %d areas already complete)",
			len(completedAreas), len(runAreas))
	}
	o.statusReporter.SetPhase(ctx, models.PhaseAnalysis, analysisDetail, 65)
	o.setLLMPhase(models.PhaseAnalysis)
	allInsights := make([]models.Insight, 0)
	analysisLog := make([]models.AnalysisStep, 0)

	// Build the validation phase helper once per run. The step index
	// is built once now and mutated as exploration proceeds (the
	// orchestrator's explorationResult.Steps slice is the live source
	// the executor reads at validation time).
	stepByID := buildStepIndex(explorationResult.Steps)
	// One plan per run, read once: the project's profile and each datasource's own.
	currencies := newCurrencyPlan(o.profile, o.warehouses)
	valPhase := &validationPhase{
		agent: o.validationAgent,
		cfg:   o.validationCfg,
		caps:  o.validationCaps,
		wh: verifier.WarehouseInfo{
			Dialect:       o.warehouse.SQLDialect(),
			QueryLanguage: gowarehouse.NonSQLLanguageOf(o.warehouseProviderSlug),
			QueryGuide:    gowarehouse.QueryGuideOf(o.warehouseProviderSlug),
			Dataset:       o.warehouse.GetDataset(),
			FilterField:   o.filterField,
			FilterValue:   o.filterValue,
		},
		disc: verifier.DiscoveryContext{
			ProjectID: o.projectID,
			RunID:     o.runID,
			Domain:    o.domain,
			Language:  o.language,
		},
		executor: &verifier.DefaultExecutor{
			SchemaProvider:      validationSchemaProvider,
			QueryExec:           executor,
			StepByID:            stepByID,
			Cfg:                 o.validationCfg.Bundle,
			MaxReadStepRowsCall: o.validationCaps.MaxReadStepRowsCall,
		},
		primaryDS: normDatasourceID(o.warehouseID),
	}
	// Multi-warehouse: verify each insight / recommendation against the
	// datasource it is about, not always the primary (a secondary-derived
	// insight validated on the primary fails / mis-verifies).
	valPhase.whByDS, valPhase.executorByDS = o.buildValidationRouting(dc, validationSchemaProvider, stepByID, o.validationCfg, o.validationCaps)
	// Seeded with what the restored areas already spent, BEFORE the loop:
	// the area order is nondeterministic, so an area this attempt still has
	// to run can come first and would otherwise validate against a budget
	// that has not yet absorbed the previous attempt's spend. See
	// restoredValidationBudget.
	// Both halves of what previous attempts already spent, and both BEFORE the
	// loop. The area order comes from a map range, so an area this attempt
	// still has to analyse can run first — against a budget that has not yet
	// absorbed a restored draft's verdicts, which is how a run exceeds the cap
	// and then has the counter topped up past it. See restoredDraftBudget.
	insightsValidatedThisRun := restoredValidationBudget(completedAreas) + restoredDraftBudget(areaDrafts)

	// Vector-ranked step picker for the analysis phase. The closure
	// over runStepIndex.Search keeps the picker decoupled from the
	// concrete index implementation — tests inject canned hits
	// directly.
	picker := NewAnalysisStepPicker(func(c context.Context, q string, sopts RunStepIndexSearchOpts) ([]RunStepIndexHit, error) {
		if o.runStepIndex == nil {
			return nil, nil
		}
		return o.runStepIndex.Search(c, q, sopts)
	})
	picker.EstimateRenderedSize = EstimateCompactedRenderedSize
	picker.SmartOverflowEnabled = opts.SmartOverflowEnabled

	// Every area of this run by id, so a document from an area the run has
	// already finished can carry its own ownership statement into the
	// consolidation pass.
	areaByID := make(map[string]AnalysisArea, len(runAreas))
	for _, a := range runAreas {
		areaByID[a.ID] = a
	}
	// The id bookkeeping of every restore this run performs: what each
	// stored insight id was reminted to, and the stored target each restored
	// mark arrived with. A consolidation mark names its canonical by the
	// stored id and a restore remints every id in the set, so this is what
	// lets such a mark survive — and settleRunMarks, below, is what decides
	// it, once no further area can change the mapping.
	restoredInsightIDs := newRestoredIDs()

	for _, area := range runAreas {
		// Per area, not just per phase: analysis is the long one, and a
		// resume landing inside it would otherwise go unnoticed until
		// Phase 5.
		if o.ownershipLost(ctx, "analysis area "+area.ID) {
			return nil, ai.ErrAttemptSuperseded
		}

		// Already analysed on a previous attempt: merge its output back in
		// and move on. The loop body produces nothing else that outlives
		// the iteration — the analysis step and its insights, both merged
		// here, and its slice of the validation budget, already seeded
		// above — so everything downstream (the validation totals, the
		// failed-area count and runType, the Phase 7 result, the split
		// logs, Phase 8) reads the union without knowing the difference.
		//
		// Nothing below runs for it, which is the point: no picker search,
		// no analysis call, no per-insight validation, and no counter bumps
		// that the run document already carries forward from the attempt
		// that earned them. Its live-feed rows were re-emitted in one pass
		// before the loop.
		if cp, ok := completedAreas[area.ID]; ok {
			var remapped map[string]string
			analysisLog, allInsights, remapped = restoreArea(cp, analysisLog, allInsights, restoredInsightIDs)
			// The ids this attempt minted for the restored insights, against
			// the ones the checkpoint holds. Phase 5 needs the mapping to
			// decide whether a stored recommendation set still describes the
			// findings this run produced, and to re-point its citations. See
			// storedInsightIDs.
			for fresh, stored := range remapped {
				storedIDByLive[fresh] = stored
			}
			applog.WithFields(applog.Fields{
				"area":               area.ID,
				"insights":           len(cp.Step.Insights),
				"insights_validated": cp.InsightsValidated,
			}).Info("Analysis area restored from a previous attempt — not re-run")
			continue
		}

		// Analysed but not finished on a previous attempt: take its output
		// and the per-insight verdicts it already paid for, and re-enter at
		// validation. Everything analyseArea does — the picker search, the
		// analysis call, the figure passes and the repair rounds — is work
		// this attempt does not repeat.
		//
		// A draft's insights keep the ids the draft holds for the whole of
		// the area's in-flight life, so this attempt's own verdict markers
		// key on the same ids a third attempt would read. They are reminted
		// where the area is merged into the run's result, below.
		step, insights, draftVerdicts, fromDraft := restoreAreaDraft(areaDrafts, area.ID)
		// Whether a draft for this area is on disk, which is what the
		// per-insight markers are allowed to be written against. A restored
		// draft is on disk by definition; a freshly analysed area only if its
		// own write landed. See checkpointAreaDraft for why a marker with no
		// draft of its own is worse than no marker at all.
		draftOnDisk := fromDraft
		if !fromDraft {
			out := o.analyseArea(ctx, areaAnalysisInput{
				area:             area,
				prompts:          prompts,
				baseContext:      baseContext,
				datasetsStr:      datasetsStr,
				refDataset:       refDataset,
				picker:           picker,
				explorationSteps: explorationResult.Steps,
				stepByID:         stepByID,
				currencies:       currencies,
				// What the areas before this one reported. allInsights is the
				// run's own accumulator, appended to at the end of each
				// iteration, so this is exactly areas 1..N-1 — and it is
				// already in hand, which is why this needed rendering rather
				// than plumbing.
				runInsights: allInsights,
			})
			switch out.disposition {
			case areaSuperseded:
				return nil, ai.ErrAttemptSuperseded
			case areaSkipped:
				continue
			case areaFailed:
				analysisLog = append(analysisLog, out.step)
				continue
			}
			step, insights = out.step, out.insights

			// Phase 4.4: consolidate before anything is validated. The area's
			// fresh insights are clustered against each other and against
			// what the earlier areas reported, the clusters are adjudicated,
			// and a restatement is marked duplicate_of its canonical.
			//
			// Here, and not a line either side of it, for three reasons.
			// step.Insights and insights are the same slice, so a mark
			// written here is in the draft the next line checkpoints — a
			// resumed attempt restores the marks rather than re-deriving them
			// and never pays the provider twice. It is before the
			// stopAfterDraft pause seam, the first point a run can stop
			// without having paid for validation, so a paused run has banked
			// the consolidation it did. And it is inside the !fromDraft
			// branch: a restored draft's marks arrive WITH the draft, and a
			// completed area was `continue`d long before this, so neither
			// re-enters the pass.
			step.Consolidation = o.consolidateArea(ctx, consolidateAreaInput{
				area:     area,
				prompts:  prompts,
				areaByID: areaByID,
				insights: insights,
				// Areas 1..N-1, the run's own accumulator. Candidates and
				// canonicals; never marked, because their verdicts are paid
				// for and their checkpoints are written.
				runInsights: allInsights,
			}).persisted()

			// The area is analysed and repaired but not yet validated, which
			// is the one point in its life where a crash loses the most for
			// the least reason. Recorded before the per-insight calls start,
			// so a resume re-enters at the first insight without a verdict.
			landed, stopAfterDraft := o.checkpointAreaDraft(ctx, step, valPhase.agent != nil)
			draftOnDisk = landed
			// A pause asked for while this area was being analysed, taken now
			// that the draft is down. Taken HERE rather than deferred to the
			// end of the iteration like the completed-area seam's, because the
			// whole point is to skip what comes next: the per-insight
			// validation calls. There are no feed rows for this area yet — a
			// crash at this exact point would leave the same state — so there
			// is nothing to emit first.
			if err := o.pauseIfSignalled(ctx, stopAfterDraft, "Paused after analysing "+area.ID+", before validating it — resume to continue"); err != nil {
				return nil, err
			}
		}

		// Phase 4.5: Validate insights via the LLM-native verifier
		// agent. Walks insights in affected_count-desc order,
		// applies the per-run cap (insightsValidatedThisRun is threaded
		// across areas), and stamps Validation on each insight in
		// place. Returns one ValidationResult per insight.

		// validatedBefore measures this area's slice of the run's
		// validation budget rather than inferring it: the difference is
		// checkpointed, so a resumed run restores the budget instead of
		// handing the areas it still has to run a fresh one. See
		// models.AnalysisAreaCheckpoint.InsightsValidated.
		validatedBefore := insightsValidatedThisRun

		if len(insights) > 0 {
			var areaResults []models.ValidationResult
			o.setLLMPhase(models.PhaseValidation)
			// The verdicts a previous attempt already paid for, and where
			// this attempt's own land as they are produced. Nil `done` on a
			// freshly analysed area, so it validates everything; nil `save`
			// never happens here, because the draft write above is what
			// gives a marker somewhere to go.
			itemCheckpoint := &perItemCheckpoint{done: draftVerdicts}
			if draftOnDisk {
				itemCheckpoint.save = func(vr models.ValidationResult) error {
					return o.checkpointInsightVerdict(ctx, area.ID, vr)
				}
			}
			var pausedMidValidation bool
			areaResults, insightsValidatedThisRun, pausedMidValidation = valPhase.validateInsights(ctx, insights, stepByID, area.ID, insightsValidatedThisRun, itemCheckpoint)
			o.setLLMPhase(models.PhaseAnalysis)
			step.ValidationResults = areaResults
			// An operator's pause honoured between two verdicts. The
			// area is NOT finished, so it deliberately gets no completed-area
			// checkpoint and its draft is deliberately kept: the draft plus the
			// verdicts already banked are what let the resumed attempt validate
			// only the remainder. Returning here is what skips both — the same
			// state a crash between two verdicts would have left.
			if pausedMidValidation {
				return nil, o.pauseAttempt(ctx, "Paused while validating "+area.ID+" — resume to continue")
			}
		}

		// Label every insight with what its evidence was worth. Derived from
		// the steps it cites rather than taken from the model: an insight
		// computed over withheld rows reads exactly like one computed over
		// complete rows, so a model that simply did not mention the caveat
		// would produce a finding indistinguishable from a sound one. Deriving
		// it means the label survives whatever the model wrote.
		attachSourceQuality(insights, stepByID)
		attachExternalSources(insights, stepByID)

		// Derive every insight's grade from the evidence the run produced --
		// the verdict its claims earned and the figures Go re-checked -- and
		// throw away whatever confidence, severity and risk score the model
		// wrote.
		//
		// Here, and not anywhere later, for two reasons that pull in opposite
		// directions and meet at this line. After attachSourceQuality,
		// because one of the deductions reads the caveat it attaches. And
		// before checkpointAnalysisArea below, because a completed area is
		// restored with `continue` at the top of this loop and never re-enters
		// the body -- so a score computed after that write would be absent
		// from every restored area, on every resumed run. The scored insights
		// ride inside the checkpoint's own step, which needs no schema change.
		//
		// The currency plan is the run's own, built once before this loop:
		// which of an insight's amounts the severity axis may compare depends
		// on which datasource each was read from.
		writer := o.figureWriter()
		scoreInsights(insights, scoringContext{
			cfg:        o.scoringCfg,
			areaRisk:   o.areaRisk,
			currencies: currencies,
			stepByID:   stepByID,
			writer:     &writer,
		})

		// Provenance of what ships: declared claims with their verdicts, then one
		// line per insight naming the steps it cited.
		//
		// After repair so it reflects the text that ships rather than the draft,
		// and after attachSourceQuality because the caveat is the single field
		// most likely to explain a later false claim -- tracing before it was
		// attached omitted `quality_caveats` from precisely the insights that
		// cited a capped or withheld step. A no-op unless DISCOVERY_TRACE is set.
		for i := range insights {
			traceClaims(area.ID, insights[i])
			traceInsight(area.ID, insights[i])
		}

		// A draft-restored area's insights still carry the ids the draft
		// holds, which is what kept this attempt's verdict markers keyed as a
		// third attempt would read them. Those ids stop being safe the moment
		// the area joins this attempt's result: a previous attempt may
		// already have persisted them, and the tail's writes are inserts. So
		// the remint happens here, at the merge, and nowhere earlier.
		//
		// An area this attempt analysed itself is NOT reminted — its ids were
		// minted here and nothing has written them.
		if fromDraft {
			var draftRemap map[string]string
			step, draftRemap = reidentifyRestoredArea(step)
			// The draft's own marks name the draft's ids, which have just
			// changed, so they are re-pointed for the same reason a restored
			// area's are — and registered the same way, because a draft id
			// can collide with a completed checkpoint's just as readily: an
			// insight id is the model's when the model supplies one.
			restoredInsightIDs.register(draftRemap, area.ID)
			repointRestoredMarks(step.Insights, restoredInsightIDs, area.ID)
			insights = step.Insights
			// And the remap is deliberately NOT recorded in storedIDByLive,
			// which is the subtle half. That map answers "which id do this
			// run's checkpoints hold for this insight", and the checkpoint
			// written three lines below holds the ids this attempt just
			// minted — so for a draft-restored area the stored id IS the live
			// id, and recording the draft's id would make Phase 5 compare its
			// insight set against ids no row carries. Only an area restored
			// from a COMPLETED checkpoint has a stored id that differs,
			// because that row is never rewritten.
		}

		analysisLog = append(analysisLog, step)
		allInsights = append(allInsights, insights...)

		// The area is finished, so record it — before the display rows
		// below, which is v1's checkpoint-before-shared-writes ordering: an
		// attempt that has lost the run stops here rather than writing rows
		// on the owner's behalf.
		// A pause signalled here is taken at the END of this iteration, after
		// the feed rows below — the same split the exploration seam uses, so
		// the paused attempt's log is not missing the area it stopped after.
		// Anything else stops now: a superseded attempt must not write rows
		// that are keyed on run_id alone.
		//
		// The area's spend is the fresh checks plus whatever its draft had
		// already paid for: the run counter arrived with the draft's markers
		// already in it, so the delta alone would under-report what this area
		// took out of the cap and a later attempt would hand the areas it
		// still has to run a budget that is too generous.
		//
		// Both returns are load-bearing and they answer different questions:
		// `checkpointed` says whether a row is on disk, which decides the
		// draft discard below; `stopAfterThisArea` carries either a real
		// failure to stop on now or the pause to take at the end of this
		// iteration. A pause comes back with checkpointed == true, because the
		// row landed before the pause was signalled.
		areaSpend := insightsValidatedThisRun - validatedBefore + len(draftVerdicts)
		checkpointed, stopAfterThisArea := o.checkpointAnalysisArea(ctx, step, areaSpend)
		if stopAfterThisArea != nil && !errors.Is(stopAfterThisArea, ai.ErrPauseRequested) {
			return nil, stopAfterThisArea
		}

		// The area's checkpoint now describes this work with its validation
		// done, so its draft is spent — but ONLY if that row actually landed.
		// A checkpoint write failure is swallowed by design, and deleting the
		// draft anyway would throw away the one recoverable copy of an area
		// this attempt has already paid to validate. Left in place, it is
		// superseded by the checkpoint whenever that write eventually
		// succeeds, and reclaimed by the TTL if it never does.
		if checkpointed {
			o.discardAreaDraft(ctx, area.ID)
		}

		// Report analysis completion and insights to status
		o.statusReporter.AddAnalysisStep(ctx, area.ID, area.Name, len(insights), "", step.TokensIn, step.TokensOut)
		for _, insight := range insights {
			o.statusReporter.AddInsightStep(ctx, insight.Name, insight.Severity, area.ID)
		}

		// Report validation results to status. Tokens come from the
		// per-insight accumulator stamped onto the ValidationResult by
		// the validator.
		for _, vr := range step.ValidationResults {
			o.statusReporter.AddValidationStep(ctx, vr.ClaimedMetric, vr.Status, vr.ClaimedCount, vr.VerifiedCount, vr.InputTokens, vr.OutputTokens)
		}

		applog.WithFields(applog.Fields{
			"area":     area.ID,
			"insights": len(insights),
		}).Info("Analysis complete for area")

		// The area is recorded everywhere it needs to be, so the operator's
		// pause can be taken. Performed here rather than in the hook for the
		// reason the exploration path gives: the status write goes last,
		// once nothing else will write.
		if stopAfterThisArea != nil {
			return nil, o.pauseAttempt(ctx, "Paused after analysing "+area.ID+" — resume to continue")
		}
	}

	// Check for analysis failures
	var analysisErrors []string
	failedAreas := 0
	for _, step := range analysisLog {
		if step.Error != "" {
			failedAreas++
			analysisErrors = append(analysisErrors, fmt.Sprintf("%s: %s", step.AreaID, step.Error))
		}
	}
	if failedAreas > 0 {
		applog.WithFields(applog.Fields{
			"failed_areas": failedAreas,
			"total_areas":  len(runAreas),
		}).Warn("Some analysis areas failed")
	}

	// Phase 5: Generate recommendations — only insights whose Combined verdict
	// is in the per-project eligibility set (o.recommendationVerdicts; default
	// {confirmed, supported}) flow to the recommender.
	applog.Info("Phase 5: Generating recommendations")
	if o.ownershipLost(ctx, "recommendations") {
		return nil, ai.ErrAttemptSuperseded
	}
	o.setLLMPhase(models.PhaseRecommendations)
	// Settle the consolidation marks across the whole run now that every
	// restored area has registered the ids this attempt minted for it. Until
	// here a mark into an area that restored LATER is correct but stale, and
	// the area order comes out of a map so "later" is not predictable. Run
	// before the eligibility filter, which reads the marks.
	if repointed, cleared := settleRunMarks(analysisLog, allInsights, restoredInsightIDs); repointed+cleared > 0 {
		applog.WithFields(applog.Fields{
			"repointed": repointed, "cleared": cleared,
		}).Info("Consolidation marks settled across the restored run")
	}

	recommenderInput := filterEligibleInsights(allInsights, o.recommendationVerdicts)
	applog.WithFields(applog.Fields{
		"total_insights":    len(allInsights),
		"eligible_insights": len(recommenderInput),
	}).Info("Filtered insights for recommendation generation")

	// The ids this attempt's insights are held under by the run's analysis
	// checkpoints, and the translation back. Both are the identity mapping on
	// a run that restored nothing. See storedInsightIDs.
	eligibleStoredIDs, liveByStored := storedInsightIDs(recommenderInput, storedIDByLive)
	// And which ANALYSIS those insights came from, which is the half an id
	// cannot carry. See analysisGenerationFingerprint.
	analysisGeneration := analysisGenerationFingerprint(recommenderInput, analysisLog)

	var recommendations []models.Recommendation
	var recStep *models.RecommendationStep

	// Generated on a previous attempt, over the insight set this attempt is
	// holding: take them, and pay only for the verdicts Phase 5.5 has not
	// reached. The checkpoint is refused outright unless every insight it was
	// reasoned from is still here — see restorableRecommendations.
	restoredRecs, recsRestored := restorableRecommendations(o.loadRecommendationCheckpoint(ctx), recommenderInput, liveByStored, analysisGeneration)
	recDetail := "Generating actionable recommendations..."
	if recsRestored {
		// Same purpose as the analysis phase's detail string: the live panel
		// explains why this run is doing less work than it looks like it
		// should, rather than appearing to skip a phase.
		recDetail = fmt.Sprintf("Validating %d recommendations restored from a previous attempt...",
			len(restoredRecs.Step.Recommendations))
	}
	o.statusReporter.SetPhase(ctx, models.PhaseRecommendations, recDetail, 85)

	// recVerdictsDone is what Phase 5.5 must not pay for again, and
	// recCheckpointOnDisk whether its verdicts have a row of their own to be
	// written to — see checkpointRecommendations for why a marker without one
	// is worse than no marker.
	var recVerdictsDone map[string]models.ValidationResult
	recCheckpointOnDisk := recsRestored
	// Carries the Phase 5 checkpoint seam's pause signal to just past the
	// phase's live row, rather than taking it at the write, so the paused
	// attempt's log is not missing the phase it stopped after.
	var recPauseSignal error

	switch {
	case recsRestored:
		// recStep points INTO the restored checkpoint, and
		// recStep.Recommendations shares its backing array with
		// recommendations — the same aliasing the live path has, and what
		// keeps the recommendation log consistent with the result once
		// Phase 5.5 stamps verdicts and the ids are reminted.
		recStep = &restoredRecs.Step
		recommendations = recStep.Recommendations
		recVerdictsDone = restoredRecommendationBudget(restoredRecs)
		applog.WithFields(applog.Fields{
			"recommendations":   len(recommendations),
			"already_validated": len(recVerdictsDone),
			"still_to_validate": recommendationsPendingValidation(recommendations, recVerdictsDone),
		}).Info("Phase 5 restored from a previous attempt — no generation call")

	// Skip recommendation generation when no insights passed validation.
	// Recommendations are only created from validated insights.
	case len(recommenderInput) == 0:
		applog.Warn("No eligible insights for recommendation generation; skipping")
		recommendations = []models.Recommendation{}
		recStep = &models.RecommendationStep{Status: statusRecommendationSkippedNoEligible, RunAt: time.Now(), InsightCount: 0}

	default:
		recommendations, recStep = o.generateRecommendations(ctx, prompts.Recommendations, recommenderInput, baseContext, datasetsStr)
		// Citation recovery (#347): salvage valid ids + fail-open backfill so a
		// small/open model that omits or slug-ifies related_insight_ids doesn't
		// lose an otherwise-good recommendation. Big models cite correctly and
		// pass through untouched (zero stats). The validateRelatedInsightIDs
		// guard below then finds every rec already valid.
		var citationStats RecommendationCitationStats
		recommendations, citationStats = recoverRelatedInsightIDs(recommendations, recommenderInput)
		if recStep != nil {
			recStep.RecommendationsCitationsSalvaged = citationStats.Salvaged
			recStep.RecommendationsCitationsBackfilled = citationStats.Backfilled
		}
		var dropStats RecommendationDropStats
		recommendations, dropStats = validateRelatedInsightIDs(recommendations, recommenderInput)
		applyRecommendationDropStats(recStep, recommendations, dropStats)

		// Resolve every figure a recommendation declared against the insights it was
		// given, adopt the values those references produced, and render the prose.
		//
		// Order matters the same way it does in the analysis phase: the figures are
		// settled and written into the text before anything downstream reads it. The
		// recommendation-validation phase below sees finished prose, and so does the
		// dashboard, the API and the exec summary -- none of them learns this format
		// exists.
		//
		// After the id validation rather than before, so a recommendation dropped for
		// citing an insight that does not exist is not first given rendered numbers.
		//
		// A code the model wrote here becomes the symbol it prints, before adoption reads
		// it. No default at this layer -- the currency belongs to the insight being
		// restated, and adoption fills it only while the field is empty.
		normalizeRecommendationFigureCurrencies(recommendations)
		figSettled, figAdopted := o.figureWriter().attachRecommendationFigureVerdicts(recommendations, recommenderInput)
		figTally := o.figureWriter().renderRecommendationFigures(recommendations)
		if recStep != nil {
			recStep.FiguresSettled = figSettled
			recStep.FiguresAdopted = figAdopted
			recStep.FiguresResolved = figTally.resolved
			recStep.FiguresUnresolved = figTally.unresolved
			recStep.FiguresInlined = figTally.inlined
		}

		// A reference the render could not resolve is a number the model
		// promised and never declared. Counting it was not enough: one run
		// shipped three recommendations carrying twelve of them, the verifier
		// read the placeholders and called two of the three supported, and a
		// reader would have seen "{{f1}}" where a currency amount belongs.
		//
		// After the render, because that is what makes a surviving reference
		// unresolved rather than merely unrendered, and after the id
		// validation for the same reason it is: a recommendation already
		// dropped for citing an insight that does not exist should not be
		// dropped twice and counted twice.
		var figDropped int
		recommendations, figDropped = dropRecommendationsWithUnresolvedFigures(recommendations)
		applyUnresolvedFigureDropStats(recStep, recommendations, figDropped)

		// The phase is finished, so record it — before the live row below,
		// which is the checkpoint-before-shared-writes ordering every other
		// seam uses. Only a phase that banked something is recorded; see
		// checkpointRecommendations.
		// In the checkpoints' id space, not this attempt's: the recommender
		// cited the live ids, and only the stored ones are stable across
		// attempts. See recommendationStepInStoredIDs.
		stored := recommendationStepInStoredIDs(*recStep, storedIDByLive)
		landed, stopAfterRecCheckpoint := o.checkpointRecommendations(ctx, &stored, eligibleStoredIDs, analysisGeneration)
		if stopAfterRecCheckpoint != nil && !errors.Is(stopAfterRecCheckpoint, ai.ErrPauseRequested) {
			return nil, stopAfterRecCheckpoint
		}
		recCheckpointOnDisk = landed
		// Carried, not taken: deferred to just past the live row below, which
		// is the same split the completed-area seam uses — the paused
		// attempt's log must not be missing the phase it stopped after.
		recPauseSignal = stopAfterRecCheckpoint
	}

	// Emit a per-call RunStep so the live UI carries the recommendation
	// LLM call's tokens alongside exploration/analysis steps. recStep
	// is non-nil when the recommendation phase ran at all —
	// generateRecommendations always returns a step (even on
	// parse/LLM failure it stamps Error). recStep.RecommendationsDropped
	// surfaces server-side filtering (e.g. recs whose related_insight_ids
	// were hallucinated as slugs by the LLM) so the dashboard can render
	// a "N dropped due to invalid related_insight_ids" hint instead of
	// silently showing fewer recs than the model emitted.
	if recStep != nil {
		// The live RunStep message attributes drops to invalid
		// related_insight_ids, so pass only those two reasons here — parse
		// drops are surfaced separately via the recommendation_parse_error
		// status and the recommendations_dropped_parse counter.
		relatedIDDrops := recStep.RecommendationsDroppedMissingIDs + recStep.RecommendationsDroppedUnknownID
		o.statusReporter.AddRecommendationStep(ctx, len(recommendations), relatedIDDrops, recStep.Error, recStep.TokensIn, recStep.TokensOut)
	}

	// The checkpoint is down and the phase's live row is out, so the operator's
	// pause can be taken. Before Phase 5.5, which is the point of it: a
	// resumed attempt restores these recommendations and validates them without
	// re-generating anything.
	if err := o.pauseIfSignalled(ctx, recPauseSignal, "Paused after generating recommendations, before validating them — resume to continue"); err != nil {
		return nil, err
	}

	// Phase 5.5: Validate recommendations via the LLM-native verifier
	// agent. Bundle's source-steps are the token-budgeted union of
	// related insights' source_steps; the agent runs verifier +
	// (optionally) refuter and stamps Validation on each rec in
	// place.
	var recValidationResults []models.ValidationResult

	// Skip recommendation validation if no recommendations were generated.
	// Validation is only meaningful when there are recommendations to verify.
	if len(recommendations) > 0 {
		o.setLLMPhase(models.PhaseValidation)
		recCheckpoint := &perItemCheckpoint{done: recVerdictsDone}
		if recCheckpointOnDisk {
			recCheckpoint.save = func(vr models.ValidationResult) error {
				return o.checkpointRecommendationVerdict(ctx, vr)
			}
		}
		var pausedMidRecValidation bool
		recValidationResults, pausedMidRecValidation = valPhase.validateRecommendations(ctx, recommendations, allInsights, stepByID, recCheckpoint)
		o.setLLMPhase(models.PhaseRecommendations)
		// Same seam on the recommendation side. Phase 5's checkpoint and
		// the verdicts already produced are on disk, so the resumed attempt
		// regenerates nothing — it picks up at the first recommendation without
		// a verdict.
		if pausedMidRecValidation {
			return nil, o.pauseAttempt(ctx, "Paused while validating recommendations — resume to continue")
		}

		// Restored recommendations still carry the ids the checkpoint holds,
		// which is what kept this attempt's verdict markers keyed as a third
		// attempt would read them. Those ids stop being safe now: the tail
		// writes them as `recommendations._id` and as Qdrant point ids under a
		// freshly minted discovery_id, and a previous attempt may already
		// have persisted them. Reminted here, after the last phase that needs
		// the stored ids and before the first that would collide on them.
		if recsRestored {
			reidentifyRestoredRecommendations(recommendations, recValidationResults)
		}

		// And the recommendation side of the same derivation: confidence from
		// each recommendation's OWN verdict, severity inherited from the
		// insights it cites. After the remint because a restored
		// recommendation's ids are only safe from this point, and after
		// validation because the verdict is what it scores.
		//
		// allInsights rather than one area's slice: a recommendation can cite
		// any insight of the run, and a citation this lookup misses is a
		// recommendation that inherits a lower severity than the finding it
		// addresses.
		scoreRecommendations(recommendations, allInsights, o.scoringCfg)
	}

	// Phase 6: Update project context with discovered patterns
	// This phase persists learning from the current run so future discoveries
	// can use historical context (e.g., recurring patterns, trends, and signals).
	applog.Info("Phase 6: Updating project context")

	// A gate here no longer protects the project context — that write has
	// moved to the terminal section, where ownership is DECIDED rather than
	// sampled. This one just stops a superseded attempt from paying for the
	// save and the embedding pass it is about to have deleted.
	if o.ownershipLost(ctx, "saving the result") {
		return nil, ai.ErrAttemptSuperseded
	}

	// Phase 7: Save discovery result
	applog.Info("Phase 7: Saving discovery result")

	// Update UI to show that we are now saving final results
	o.statusReporter.SetPhase(ctx, models.PhaseSaving, "Saving discovery results...", 95)

	// Combine validation results from all analysis areas and recommendation phase
	allValidation := make([]models.ValidationResult, 0)
	for _, step := range analysisLog {
		allValidation = append(allValidation, step.ValidationResults...)
	}
	allValidation = append(allValidation, recValidationResults...)

	// Decide final run status based on whether any or all analysis areas failed
	if failedAreas > 0 && failedAreas == len(runAreas) {
		// All areas failed — mark as failed run
		runType = "failed"
	} else if failedAreas > 0 && runType != "partial" {
		// Some areas failed — mark as partial
		runType = "partial"
	}

	// Create final result object that will be saved and returned
	// Contains all insights, recommendations, and execution metadata
	result := &models.DiscoveryResult{
		ProjectID:   o.projectID,
		WarehouseID: o.warehouseID,
		// The back-reference that lets this run find the results it
		// produced — needed to retire a superseded attempt's partial
		// result, and to keep that result out of this run's own
		// previously-discovered context.
		RunID: o.runID,
		// Which attempt produced it, so a previous attempt's late cleanup
		// can tell this result from one of its own. See DiscoveryResult.Attempt.
		Attempt:        o.resume.attemptNumber(),
		Domain:         o.domain,
		Category:       o.category,
		RunType:        runType,
		AreasRequested: opts.SelectedAreas,
		DiscoveryDate:  time.Now(),
		TotalSteps:     explorationResult.TotalSteps,
		// Cumulative ACTIVE time across attempts, not this process's
		// elapsed: a run resumed the next morning must not report the hours
		// it spent waiting for someone to notice it had failed.
		Duration:        o.cumulativeDuration(time.Since(startTime)),
		Schemas:         schemas,
		Insights:        allInsights,
		Recommendations: recommendations,
		Summary: models.Summary{
			Date:                 time.Now(),
			TotalInsights:        len(allInsights),
			TotalRecommendations: len(recommendations),
			QueriesExecuted:      explorationResult.TotalSteps,
			Errors:               analysisErrors,
		},
		CreatedAt: time.Now(),
		UpdatedAt: time.Now(),
	}

	// Capture compute-phase ctx error BEFORE switching to the
	// dedicated persistence ctx. If DISCOVERY_MAX_DURATION (or any
	// other parent ctx cancellation) expired during analysis /
	// recommendations, the LLM calls returned context.DeadlineExceeded
	// and those errors are already recorded in the result. We still
	// owe durability for the partial result — the user should see
	// what was discovered before the cap was hit — but the run is
	// NOT a success: we Fail it (not Complete it) and propagate the
	// error so the caller fires the EventDiscoveryFailed notification
	// rather than EventDiscoveryCompleted.

	// Check if discovery was cancelled or timed out during execution
	computeErr := ctx.Err()

	// Persistence runs under a dedicated budget — see persistContext
	// for why it is independent of the compute-phase ctx. The
	// embed/index phase dominates this budget on large results
	// (embedding-API calls plus Qdrant upsert).

	// Create separate context for persistence so saving is not affected by compute timeout
	persistCtx, persistCancel := persistContext(ctx)
	defer persistCancel()

	// Save final discovery result to repository/database
	if err := o.discoveryRepo.Save(persistCtx, result); err != nil {
		return nil, err
	}

	// Store detailed execution logs (exploration, analysis, validation) for debugging.
	// A clean insert under a freshly minted discovery_id, which is what makes
	// the unique index on discovery_recommendation_log.discovery_id
	// unviolatable on a resumed run rather than merely unviolated.
	o.persistSplitLogs(persistCtx, result.ID, explorationResult.Steps, analysisLog, allValidation, recStep)

	// Phase 8: Embed & Index (non-fatal — errors logged, discovery still completes).
	// Skipped when compute was cancelled — embedding & dedup against
	// partial / inconsistent data is wasteful and the indexes would
	// be stale for the next run anyway. Runs BEFORE Complete on the
	// happy path because Phase 8's first call is
	// statusReporter.SetPhase(PhaseEmbedIndex, …, 97) which writes
	// RunStatusRunning. If Complete ran first, SetPhase would silently
	// downgrade the just-completed run back to "running" with no
	// follow-up Complete, leaving every successful discovery stuck
	// non-terminal.
	if computeErr == nil && o.embedIndexStore != nil {

		// Run embedding + indexing step to store discovery results for future retrieval/search
		o.runPhaseEmbedIndex(persistCtx, result)
	}

	// Record this attempt's own compute time and the transition, before the
	// status flip. A resumed run needs both: the cumulative total so elapsed
	// time means something across attempts, and the per-attempt event so
	// "which model ran which attempt" is answerable.
	o.recordAttemptOutcome(persistCtx, time.Since(startTime), computeErr)

	// The ledger update this run is about to owe goes up BEFORE the run reads
	// as completed, so nothing that sees the completed run sees a ledger that
	// claims to be current. See markReflectionPending.
	if computeErr == nil {
		o.markReflectionPending(persistCtx)
	}

	// Final step: update run status (success or failure) based on execution
	// result. It runs BEFORE the cleanup below, and that order is load-bearing:
	// the terminal write is attempt-fenced, so whether it landed is this
	// attempt's claim on the run — and the cleanup deletes data.
	outcome, err := finalizeStatus(ctx, o.statusReporter, computeErr, result, len(allInsights))

	// Retire the results of this run's earlier attempts, now that this
	// attempt's result is fully written AND this attempt is provably the one
	// that owns the run. A no-op on every run that was not resumed, and on a
	// resumed run whose previous attempt died before it saved anything —
	// which is the common case.
	//
	// Gated on the claim because retire deletes by run_id: an orphaned
	// previous attempt reaching here after the live one had already saved
	// would otherwise delete the LIVE attempt's discovery, split logs,
	// standalone docs and vectors, and keep its own. Losing the good result
	// to the dead attempt's cleanup is far worse than leaving a stale one
	// behind — so a superseded attempt cleans up after ITSELF instead, which
	// is the branch below.
	switch outcome {
	case terminalClaimed:
		o.recordProjectLearning(persistCtx, projectCtx, allInsights)
		o.retireSupersededAttempts(persistCtx, result.ID)

	case terminalSuperseded:
		// This attempt lost the run — but it has already written its own
		// discovery, split logs, standalone docs and vectors above, because
		// all of that happens before the terminal write that establishes
		// ownership. Leaving them is worse than the problem the claim gate
		// solves: the orphan's discovery_date is typically LATER than the
		// owner's, so its result becomes the project's latest and the dead
		// attempt wins the display.
		//
		// So it deletes its OWN output and nothing else. The owner's result
		// is untouched either way.
		o.retireOwnResult(persistCtx, result.ID)

		// The entry markReflectionPending raised is deliberately LEFT UP here,
		// and that is the opposite of what this branch first did.
		//
		// It is keyed on (project, run), not on the attempt, so it is shared
		// with whichever attempt now owns the run — and this branch is the one
		// case where we positively know that is somebody else. Taking it down
		// is not the harmless, self-correcting act it looks like: the entry is
		// what tells the dashboard an update is still being written, and both
		// the ledger page and UpcomingInvestigation STOP POLLING once it
		// disappears ("an update finished, or the run did: reload ... if not,
		// stop"). Clearing it mid-reflection therefore makes the owner's
		// half-written findings, threads and proposals read as the finished
		// article until somebody reloads the page.
		//
		// Leaving it is the conservative failure, and it is usually not a
		// failure at all: the owner is on the SAME run, so its own
		// BeginReflection / TouchReflection / endReflectionMarker cycle ends
		// this very entry. Only one ordering leaks — this attempt raising the
		// entry after the owner had already finished reflecting — and that
		// shows a stale "updating" and holds the backfill off for a
		// ReflectionMarkerTTL. Visibly wrong and bounded beats silently
		// presenting an incomplete reflection as complete.

		// And it must NOT fall through to the success path. Compute may have
		// gone perfectly — err is nil here — but the result it produced has
		// just been deleted, so reporting success would have the entrypoint
		// send a completed notification and run the post-completion phases
		// (clarifying questions, reflection) against a discovery id that no
		// longer exists, for a run another attempt owns.
		return result, ai.ErrAttemptSuperseded

	case terminalUnknown:
		// This attempt's terminal outcome was not recorded, and it has NOT
		// been shown to have lost the run. Delete nothing — see
		// terminalOutcome for why guessing here destroys results.
		//
		// Deliberately does not say WHY, because two causes land here and
		// this branch cannot tell them apart: the write errored, or the
		// write was declined because the run document was already terminal
		// (the API's startup sweep marking in-flight runs `failed` without
		// reaping their agents). StatusReporter has already logged which,
		// one line further up; claiming "the write failed" here would send
		// an operator hunting a Mongo failure that never happened in the
		// commoner of the two cases.
		//
		// Reported rather than exited quietly either way: the result is on
		// disk and reachable by run_id, the checkpoints are kept, so the
		// run is resumable — but nothing has recorded what this attempt
		// actually did, and that is the operator's problem to see.
		applog.WithFields(applog.Fields{
			"run_id":       o.runID,
			"discovery_id": result.ID,
		}).Error("this attempt's terminal run-status write did not land; the result is saved but the run document does not reflect this attempt's outcome")

		// The result is kept on this path, so the learning drawn from it is
		// kept too. The rule is not "only the claimant writes context" but
		// "nobody writes context for a result that is about to be deleted",
		// and the deletion only happens under terminalSuperseded. Dropping
		// it here would quietly cost the project every lesson from a run the
		// startup sweep marked failed while its agent was still working —
		// the commoner of the two causes that land on this branch.
		o.recordProjectLearning(persistCtx, projectCtx, allInsights)

		// Gated on POSITIVE ownership, not on the absence of evidence that we
		// lost the run. Two causes reach this branch: the ownership read said
		// the run is still this attempt's, or nothing established anything
		// (the terminal write errored, or the read itself did). In the first
		// there is no other holder of the entry and clearing it is both safe
		// and necessary — this attempt raised it and is about to abandon the
		// hop, and agentserver skips RunPhaseReflection on every error
		// return, so nothing else will take it down before its TTL. In the
		// second, clearing it risks exactly what the superseded branch above
		// refuses to risk: the entry is keyed on (project, run), and its
		// disappearance is what stops the dashboard polling.
		if o.reflectionPending && o.statusReporter.StillOwnsRun() {
			o.endReflectionMarker(persistCtx)
		}

		if err == nil {
			return result, fmt.Errorf("run %s: discovery completed but its terminal status write did not land", o.runID)
		}
		return result, err
	}

	if err != nil {
		// The run is ending resumable. Keep the checkpoints (and the per-run
		// vector index) so an operator can resume it rather than paying for
		// exploration again.
		return result, err
	}

	// The run reached a terminal success, so there is nothing left to resume
	// from. Discarding the checkpoints also re-arms the deferred Drop of the
	// per-run vector collection. Gated on the claim for the same reason: a
	// superseded attempt must not delete the live one's checkpoints, and an
	// attempt that could not determine ownership must not either.
	if outcome == terminalClaimed {
		o.discardCheckpoints(persistCtx, "run completed")
	}

	// The clarifying-questions hop (RunPhaseQuestions) is deliberately NOT invoked
	// here: agentserver calls it AFTER RunDiscovery returns and the completion
	// event + telemetry have fired, so a slow (or timed-out) generation call never
	// delays the user-facing "discovery completed" notification. It reads findings
	// from the persisted result, so it needs nothing from this function's locals.

	applog.WithFields(applog.Fields{
		"project_id":      o.projectID,
		"insights":        len(allInsights),
		"recommendations": len(recommendations),
		"validations":     len(allValidation),
		"duration":        time.Since(startTime).String(),
	}).Info("Discovery run completed")

	// Return final discovery result to caller
	return result, nil
}

// recordProjectLearning merges this run's findings into the project's
// long-term pattern memory and persists it.
//
// Called from the terminal section, after ownership has been DECIDED, and
// that placement is the point. Project context is the one write a superseded
// attempt could not take back: everything else it produces is either
// attempt-fenced or deleted by retireOwnResult at the tail, but this is
// keyed on the PROJECT, so patterns merged from a discovery that is about to
// be deleted outlive it and steer every future run.
//
// A gate before the write could only narrow that window, never close it —
// there is always a gap between reading ownership and writing. Deciding
// first removes the gap: this runs when the attempt claimed the run, and
// when the claim was undetermined but the result is being KEPT, and never
// when the result is about to go.
//
// Best-effort, as it was before: a project that cannot record its learning
// still produced a discovery, and failing the run over it would be the wrong
// trade.
func (o *Orchestrator) recordProjectLearning(ctx context.Context, projectCtx *models.ProjectContext, insights []models.Insight) {
	if projectCtx == nil || o.contextRepo == nil {
		return
	}
	projectCtx.RecordDiscovery(true)
	projectCtx.UpdatePatterns(insights)
	if err := o.saveProjectContext(ctx, projectCtx); err != nil {
		applog.WithError(err).Warn("Failed to save project context")
	}
}

// persistSplitLogs writes the per-step / per-area / per-result rows into
// their dedicated collections. Failures are logged and swallowed: the parent
// DiscoveryResult is already persisted, and rolling back over a log-write
// hiccup would lose the structured outputs (insights, recommendations,
// summary). Background: embedded arrays previously here blew past the 16MB
// BSON document limit on long runs. See database/discovery_log_repo.go.
//
// When discoveryLogRepo is nil (test or single-binary builds without
// MongoDB), this is a no-op.
func (o *Orchestrator) persistSplitLogs(
	ctx context.Context,
	discoveryID string,
	explorationSteps []models.ExplorationStep,
	analysisSteps []models.AnalysisStep,
	validations []models.ValidationResult,
	recStep *models.RecommendationStep,
) {
	if o.discoveryLogRepo == nil {
		return
	}
	// Tag each exploration step with the datasource this discovery ran against
	// (multi-warehouse). A discovery runs against exactly one warehouse, so every
	// step shares o.warehouseID; downstream SQL-example validation / fine-tuning
	// uses the tag to route each statement to the right datasource. Only set it
	// when unset so a future per-step source isn't clobbered.
	for i := range explorationSteps {
		if explorationSteps[i].WarehouseID == "" {
			explorationSteps[i].WarehouseID = o.warehouseID
		}
	}
	if err := o.discoveryLogRepo.SaveExplorationSteps(ctx, o.projectID, discoveryID, o.runID, explorationSteps); err != nil {
		applog.WithError(err).Warn("Failed to persist exploration steps to split collection")
	}
	if err := o.discoveryLogRepo.SaveAnalysisSteps(ctx, o.projectID, discoveryID, o.runID, analysisSteps); err != nil {
		applog.WithError(err).Warn("Failed to persist analysis steps to split collection")
	}
	if err := o.discoveryLogRepo.SaveValidationResults(ctx, o.projectID, discoveryID, o.runID, validations); err != nil {
		applog.WithError(err).Warn("Failed to persist validation results to split collection")
	}
	if err := o.discoveryLogRepo.SaveRecommendationLog(ctx, o.projectID, discoveryID, o.runID, recStep); err != nil {
		applog.WithError(err).Warn("Failed to persist recommendation log to split collection")
	}
}

// recommenderInsight is the projection of models.Insight sent to the
// recommendation prompt as INSIGHTS_DATA: an explicit allow-list of the fields
// the recommender reasons over.
//
// It is an allow-list rather than a copy-and-clear because the prompt used to
// carry the whole struct, so every field added to models.Insight reached the
// prompt whether the recommender had a use for it or not. The cost stayed
// invisible until it was fatal: the verifier and refuter transcripts attached
// to Validation made up roughly 80% of the prompt (51,135 of 63,658 tokens on a
// 14-insight run), a model with a 40,960-token window rejected the request, and
// the run finished with zero recommendations. A field this struct does not name
// cannot reach the prompt, so sending a new one is a decision someone makes
// here rather than a side effect of adding it to the model.
//
// Clearing fields on a copy could not have expressed the same thing anyway:
// DiscoveredAt's tag carries no omitempty, and encoding/json does not apply
// omitempty to a time.Time, so a zeroed value still renders as
// "discovered_at": "0001-01-01T00:00:00Z".
//
// Figures is the one derived-looking field that is sent, and it has to be: the
// recommendation contract tells the model to reference an insight's figures by
// id rather than retype their values, so an allow-list that dropped them would
// leave every reference naming an id the prompt never showed. The three records
// derived FROM them are dropped, for the reason the repair record is -- a
// verdict carries the original refuted value in `claimed` and the original
// rendered text in `display`, so a number this pipeline corrected would still
// be in the prompt for the recommender to build on.
//
// The json tags mirror models.Insight exactly, so INSIGHTS_DATA is unchanged
// for every field the recommender does use — including the key order, which
// follows the model's own declaration order.
// TestRecommenderInsightProjectionIsExhaustive holds both halves of that
// contract: every models.Insight field is either listed here or named as
// deliberately dropped, and every tag here exists on the model under the same
// name.
//
// discipline.RecommendationsRules() is kept in step with this list: its rules 3
// and 6 bind every figure to the cited insight's own fields, because these
// insights are the only evidence the recommendation prompt carries.
type recommenderInsight struct {
	ID            string                      `json:"id"`
	AnalysisArea  string                      `json:"analysis_area"`
	Name          string                      `json:"name"`
	Description   string                      `json:"description"`
	Severity      string                      `json:"severity"`
	AffectedCount int                         `json:"affected_count"`
	RiskScore     float64                     `json:"risk_score"`
	Metrics       map[string]interface{}      `json:"metrics,omitempty"`
	Indicators    []string                    `json:"indicators,omitempty"`
	TargetSegment string                      `json:"target_segment,omitempty"`
	Quality       []gowarehouse.QualityCaveat `json:"evidence_quality,omitempty"`
	Figures       []models.Figure             `json:"figures,omitempty"`
}

// insightsForRecommenderPrompt projects insights onto recommenderInsight. The
// argument is read, never written: the caller's insights keep description_md,
// validation, source_steps, sql_metadata and discovered_at for storage, the
// dashboard, and the recommendation-validation phase, which unions their
// SourceSteps after this call.
//
// Metrics, Indicators and Quality are carried by reference, as the previous
// slice copy also did. Nothing between here and json.Marshal writes them.
// Figures is a fresh slice, because it is filtered.
func (w figureWriter) insightsForRecommenderPrompt(insights []models.Insight) []recommenderInsight {
	out := make([]recommenderInsight, 0, len(insights))
	for i := range insights {
		in := &insights[i]
		out = append(out, recommenderInsight{
			ID:            in.ID,
			AnalysisArea:  in.AnalysisArea,
			Name:          in.Name,
			Description:   in.Description,
			Severity:      in.Severity,
			AffectedCount: in.AffectedCount,
			RiskScore:     in.RiskScore,
			Metrics:       in.Metrics,
			Indicators:    in.Indicators,
			TargetSegment: in.TargetSegment,
			Quality:       in.Quality,
			Figures:       w.figuresForRecommenderPrompt(*in),
		})
	}
	return out
}

// figuresForRecommenderPrompt is the figure set an insight advertises to the
// recommender: the ones a reference can name and still resolve.
//
// Two filters, and both exist because a model that follows the contract exactly
// ships "{{f1}}" to a reader when the id it was shown resolves to nothing.
//
// usableFigures is the same gate the renderer and the reference index use, and
// it is applied to every insight rather than only a repaired one. A figure
// whose id the reference grammar cannot express -- `revenue-total` -- was
// advertised unchanged, and the contract tells the model to copy that id
// verbatim; reference resolution then refuses it. Same for a duplicated id and
// a figure with no value: all three are unreferenceable, and advertising any of
// them breaks the rule this filter exists to keep.
//
// figuresBrokenByRepair withholds the figures whose sentences repair rewrote.
// buildFigureRefIndex refuses those, because the figure no longer matches a
// sentence a reader sees, so withholding here keeps the two ends in step --
// withheld at both or at neither, through the same predicate.
//
// That second filter used to be a blanket rule, any repair withdrawing every
// figure of that insight, and the cost was measured: a run dropped one
// indicator carrying no figure at all and withdrew eight true, held figures
// with it, after which the model borrowed a wrong id and shipped an empty
// reference. The number still being in the prose is not the fallback it reads
// like; a model denied an id does not go back to typing, it finds another id.
func (w figureWriter) figuresForRecommenderPrompt(ins models.Insight) []models.Figure {
	usable := usableFigures(ins.Figures)
	broken := w.figuresBrokenByRepair(ins)
	if len(broken) == 0 {
		return usable
	}
	kept := make([]models.Figure, 0, len(usable))
	for _, f := range usable {
		if !broken[f.ID] {
			kept = append(kept, f)
		}
	}
	return kept
}

// splitMarkdownDescription reduces an authored Markdown description to plain
// text and returns (plain, md). md is empty when the input carried no
// formatting (plain == reduction), so unformatted descriptions and legacy
// data keep a single field and the dashboard falls back to `description`.
func splitMarkdownDescription(authored string) (plain, md string) {
	plain = mdtext.ToPlainText(authored)
	if plain != authored {
		md = authored
	}
	return plain, md
}

// parseInsights decodes the analysis response tolerantly and per-item. It
// accepts either the {"insights": [...]} envelope or a bare top-level array
// (some models emit the array directly — both shapes appear in
// discovery_analysis_steps). Each element is decoded on its own through the
// tolerant models.Insight.UnmarshalJSON, so a single malformed insight is
// skipped and counted rather than discarding the whole area (the insight
// analogue of the recommendation loss fixed in issue #342). Mirrors
// parseRecommendations.
//
// Returns the kept insights, the number of per-item drops, and a non-nil error
// only when the response is not recognizable as insights at all (neither the
// envelope nor a bare array). A well-formed but empty result returns
// (empty, 0, nil) so callers can distinguish "no insights" from "could not
// parse".
// internalInsightKeys are the fields of the stored insight shape that an
// analysis response may not set: the two marks the duplicate check owns, and
// the consolidation adjudicator's refusal. Cleared after the decode wherever
// one arrives, and dropped from the item when their TYPE is what made the item
// undecodable — see decodeInsightItems.
var internalInsightKeys = []string{"duplicate_of", "similarity_score", "stands_on_adjudication"}

// decodeWithoutClaims re-decodes one insight with its `quantifier_claims` key
// removed, for the case where that optional advisory field is the only thing the
// strict decoder choked on. Reports false when the rest of the object does not
// decode either, which is a genuinely unparseable insight.
//
// The declaration is dropped rather than coerced on purpose: a coerced claim is a
// predicate nobody wrote, evaluated against real rows, and a wrong verdict is
// worse than no verdict. An insight that arrives here ships with no evidence check
// -- which is the state every insight that declares nothing is already in.
func decodeWithoutClaims(raw json.RawMessage) (*models.Insight, bool) {
	return decodeWithout(raw, "quantifier_claims")
}

// decodeWithout decodes one insight with the named keys dropped from the item.
//
// Through the JSON structure rather than over the text, and only ever after a
// straight decode of the item has already failed: dropping a key means
// re-marshalling the object, which reorders the rest, and field matching is
// case-insensitive and takes the LAST match — so an item carrying two case
// variants of one field would ship the other value. Reordering is acceptable
// when the alternative is losing the finding; it is not acceptable as the
// ordinary path.
func decodeWithout(raw json.RawMessage, keys ...string) (*models.Insight, bool) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, false
	}
	found := false
	for k := range fields {
		for _, drop := range keys {
			if strings.EqualFold(k, drop) {
				delete(fields, k)
				found = true
			}
		}
	}
	if !found {
		return nil, false
	}
	stripped, err := json.Marshal(fields)
	if err != nil {
		return nil, false
	}
	var insight models.Insight
	if err := json.Unmarshal(stripped, &insight); err != nil {
		return nil, false
	}
	return &insight, true
}

// parseInsights reads an analysis response, keeping every insight it can. An
// insight whose only defect is an unparseable `quantifier_claims` is salvaged
// without it -- at first write, losing an advisory check costs less than losing the
// finding.
func (o *Orchestrator) parseInsights(response string, areaID string) ([]models.Insight, int, error) {
	return o.parseInsightsWith(response, areaID, true, true)
}

// parseInsightsStrict is parseInsights with the salvage off, for the repair path.
//
// The salvage is right at first write and wrong during repair. A repair response
// carrying a corrected sentence and malformed declarations would have its
// declarations stripped, leave zero claims, evaluate zero verdicts, and be accepted
// with the original refuted claim recorded as FIXED -- no predicate rechecked. That
// is exactly the hole the round-one acceptance rule closed, reopened through the
// salvage: a rewrite would pass by losing its checks rather than by passing them.
// So during repair a declaration that will not parse fails the round.
func (o *Orchestrator) parseInsightsStrict(response string, areaID string) ([]models.Insight, int, error) {
	return o.parseInsightsWith(response, areaID, false, false)
}

func (o *Orchestrator) parseInsightsWith(response string, areaID string, salvage, requireTitle bool) ([]models.Insight, int, error) {
	vals, ferr := jsonValues(cleanJSONResponse(response))
	if len(vals) == 0 {
		if ferr == nil {
			ferr = fmt.Errorf("no JSON value in response")
		}
		return nil, 0, fmt.Errorf("failed to parse analysis response: %w", ferr)
	}

	// The first value that actually produces a finding is the answer. Anything before
	// it that yielded nothing was a placeholder or prose, and is passed over without
	// being judged -- see response_values.go for why judging it was abandoned.
	var firstInsights []models.Insight
	var firstDropped int
	var firstErr error
	for i, val := range vals {
		raws, err := envelopeItems(val, "insights")
		if err != nil {
			if i == 0 {
				firstErr = err
			}
			continue
		}
		kept, dropped := o.decodeInsightItems(raws, areaID, salvage, requireTitle)
		if len(kept) > 0 {
			return kept, dropped, nil
		}
		if i == 0 {
			firstInsights, firstDropped = kept, dropped
		}
	}
	// Nothing produced a finding. Report the first value's own complaint if it had one,
	// so "missing the insights key" still reads as that rather than as an empty area.
	if firstErr != nil {
		return nil, 0, firstErr
	}
	return firstInsights, firstDropped, nil
}

// decodeInsightItems decodes the items of one insights array, dropping what cannot ship
// and counting each drop.
func (o *Orchestrator) decodeInsightItems(raws []json.RawMessage, areaID string, salvage, requireTitle bool) ([]models.Insight, int) {
	insights := make([]models.Insight, 0, len(raws))
	dropped := 0
	for i, raw := range raws {
		// A null element unmarshals into a zero-value Insight without error, so it
		// shipped as a finding with no name, no body and no cited step. Reachable
		// both as `[null]` and, once the string unwrap existed, as `"[null]"`.
		if strings.TrimSpace(string(raw)) == "null" {
			dropped++
			applog.WithFields(applog.Fields{"area": areaID, "index": i}).
				Warn("Dropping a null insight element; keeping the rest of the area")
			continue
		}
		var insight models.Insight
		if err := json.Unmarshal(raw, &insight); err != nil {
			// Two retries, each dropping one thing the finding does not
			// depend on, before the finding itself is dropped.
			//
			// FIRST the fields a model may not write. Their types are ours and
			// the response is not always held to a schema, so an authored
			// `"stands_on_adjudication": "true"` failed the decode on its type
			// and cost the whole finding — a worse outcome than the value it
			// was trying to set, and worse than the unknown key it would have
			// been before the field existed. Here rather than stripped ahead
			// of every decode, so a well-formed item is still decoded from the
			// bytes the model sent: see decodeWithout.
			salvaged, ok := decodeWithout(raw, internalInsightKeys...)
			// THEN quantifier_claims, which is optional and advisory: it buys
			// an evidence check, and losing the check is a far smaller loss
			// than losing the finding. The prompt asks the model to author it,
			// so a slightly off shape -- a single object instead of an array,
			// a string-typed step -- is reachable, and a strict decode would
			// discard the name, body, metrics and indicators to protect a
			// field none of them depend on.
			if !ok {
				if withoutClaims, okClaims := decodeWithoutClaims(raw); okClaims && salvage {
					applog.WithFields(applog.Fields{
						"area":    areaID,
						"index":   i,
						"insight": withoutClaims.Name,
						"reason":  err.Error(),
					}).Warn("Dropped an unparseable quantifier_claims declaration and kept the insight; it ships unchecked")
					salvaged, ok = withoutClaims, true
				}
			}
			if !ok {
				dropped++
				applog.WithFields(applog.Fields{
					"area":   areaID,
					"index":  i,
					"reason": err.Error(),
				}).Warn("Dropping unparseable insight; keeping the rest of the area")
				continue
			}
			insight = *salvaged
		}

		// Whatever the model may have put here, it is not evidence about the
		// evidence. This field is derived from the cited steps further down;
		// clearing it means an authored value cannot survive even if the
		// output happened to use the field's own name.
		insight.Quality = nil
		// The same holds for outside sources: derived from the cited web
		// steps (attachExternalSources), never authored.
		insight.ExternalSources = nil

		insight.AnalysisArea = areaID
		if insight.DiscoveredAt.IsZero() {
			insight.DiscoveredAt = time.Now()
		}
		// An insight with no name is not shippable. The insights page deduplicates
		// on `${analysis_area}:${insight.name}`, so every titleless insight in an
		// area collapses into one, and it renders `{insight.name}` as the visible
		// label and the search seed title -- so what survives is a blank row that
		// hides its siblings.
		//
		// This is narrower than it first was. The first version kept a bodied
		// insight with no title, reasoning that a model asked to write the body
		// before the title might omit the title and still have produced the
		// analysis. That trade only makes sense if the result can be read, and it
		// cannot. Nothing observed emits one either: every insight across 12
		// replays and both adjudicated runs carried a name. Synthesising a title
		// from the body would keep the content, and is recorded as a follow-up
		// rather than done here, because a parser is the wrong place to author
		// prose.
		if requireTitle && strings.TrimSpace(insight.Name) == "" {
			dropped++
			applog.WithFields(applog.Fields{"area": areaID, "index": i}).
				Warn("Dropping an insight with no name; keeping the rest of the area")
			continue
		}

		// Split the authored description: the LLM writes Markdown into
		// `description`; keep that rendition in DescriptionMd for the
		// dashboard, and reduce Description to the plain-text form that API
		// consumers, previews, and embeddings read.
		insight.Description, insight.DescriptionMd =
			splitMarkdownDescription(insight.Description)
		// Assign a UUID if the LLM didn't give one. The same UUID is later
		// reused as the standalone `insights._id` and the Qdrant point id, so
		// every link built from a search hit (Ask sources, related cards) can
		// use the existing /discoveries/{did}/insights/{id} route without any
		// client-side fallback. Qdrant only accepts UUID / uint64 point ids,
		// which is why the embedded id itself has to be a UUID.
		if insight.ID == "" {
			insight.ID = uuid.New().String()
		}

		// Phase 9's marks are not the model's to write. This struct is both the
		// stored shape and the parse target for the analysis response, so a
		// model emitting duplicate_of would mark its own finding a restatement
		// of any id it cared to name — hiding a finding from every default list
		// by inventing a reference. Cleared at the boundary rather than trusted
		// and checked later: the only thing that may set these is the duplicate
		// check, over documents it has actually compared.
		//
		// The consolidation adjudicator's refusal neither: it is a decision
		// about a PAIR of findings, taken by something that was shown both, and
		// a finding claiming it for itself would exempt itself from
		// consolidation and from the end-of-run check at once. Analysis is not
		// always held to a schema — structured output can be off, or
		// unenforced by the model — so none of the three is trusted to be
		// absent: they are stripped from the item above and cleared again
		// here, which also covers an item that reached this decode by some
		// other path.
		insight.DuplicateOf, insight.SimilarityScore = "", 0
		insight.StandsOnAdjudication = false

		insights = append(insights, insight)
	}

	return insights, dropped
}

// attachSourceQuality stamps each insight with the union of the quality
// caveats carried by the steps it was drawn from.
//
// Deduplicated by kind and detail, because several steps hitting the same
// threshold is one fact about the evidence, not three. Order follows the
// insight's own source steps so the output is stable across runs.
//
// An insight citing no steps, or citing steps that carried no caveats, is left
// untouched — the overwhelming majority, since a SQL warehouse never reports
// one.
func attachSourceQuality(insights []models.Insight, stepByID map[int]*models.ExplorationStep) {
	for i := range insights {
		// Taken as a pointer rather than indexed twice: the write has to reach
		// the caller's slice, and one binding is clearer than repeating the
		// subscript for the read and the write.
		ins := &insights[i]

		var caveats []gowarehouse.QualityCaveat
		seen := make(map[gowarehouse.QualityCaveat]bool)
		for _, id := range ins.SourceSteps {
			step, ok := stepByID[id]
			if !ok || step == nil {
				continue
			}
			for _, c := range step.Quality {
				if seen[c] {
					continue
				}
				seen[c] = true
				caveats = append(caveats, c)
			}
		}
		if len(caveats) > 0 {
			ins.Quality = caveats
		}
	}
}

// attachExternalSources sets an insight's ExternalSources to the outside web
// pages among the steps it cites — a web_search or web_fetch step — deduped by
// URL in citation order. Derived, like Quality, because a finding that rests
// on the web must say so wherever it is shown, and the model cannot be relied
// on to carry that itself.
func attachExternalSources(insights []models.Insight, stepByID map[int]*models.ExplorationStep) {
	for i := range insights {
		ins := &insights[i]
		var sources []gomodels.WebSource
		seen := make(map[string]bool)
		for _, id := range ins.SourceSteps {
			step, ok := stepByID[id]
			if !ok || step == nil {
				continue
			}
			for _, src := range step.WebSources {
				if src.URL == "" || seen[src.URL] {
					continue
				}
				seen[src.URL] = true
				sources = append(sources, src)
			}
		}
		if len(sources) > 0 {
			ins.ExternalSources = sources
		}
	}
}

// analysisParseOutcome carries the result of one analysis area's chat +
// per-item parse + self-heal loop, so the loop can be unit-tested in isolation
// (mirrors how generateRecommendations is testable). parseErr is set only when
// the area produced zero insights because of a parse failure (not a
// legitimately empty area); chatErr is a transport/model error that skips the
// area outright.
type analysisParseOutcome struct {
	insights     []models.Insight
	response     string
	tokensIn     int
	tokensOut    int
	durationMs   int64
	parseRetries int
	droppedParse int
	chatErr      error
	parseErr     error
}

// analyzeAreaInsights runs one analysis area: a first plain Chat (no structured
// output, so big models that already work stay byte-identical), then — only if
// that first response yields zero parseable insights from a response that
// wasn't a legitimately empty area — up to ANALYSIS_PARSE_MAX_RETRIES
// corrective re-prompts. The retry appends analysisRepairSuffix and uses
// ChatWithFormat with a schema-constrained insight envelope, which self-gates
// on SupportsStructuredOutput (a safe no-op on providers without it, where the
// tolerant per-item parser remains the net). Mirrors generateRecommendations'
// self-heal loop.
func (o *Orchestrator) analyzeAreaInsights(ctx context.Context, areaID, prompt string, maxTokens int) analysisParseOutcome {
	maxRetries := goconfig.GetEnvAsInt(analysisParseMaxRetriesEnv, defaultAnalysisParseMaxRetries)
	if maxRetries < 0 {
		maxRetries = 0
	}
	insightFormat := insightResponseFormat()

	var out analysisParseOutcome
	var lastParseErr error
	for attempt := 0; attempt <= maxRetries; attempt++ {
		var (
			chatResult *ai.ChatResult
			err        error
		)
		if attempt == 0 {
			// The first call carries the schema too, where the provider supports it.
			//
			// It did not, and the reason it did not was measured to be worth nothing: the
			// schema was attached on a corrective retry alone, and across 189 recorded
			// analysis steps exactly one ever retried -- none on either arm of any
			// two-model round, and that one kept zero insights anyway. So every field
			// description in insightResponseSchema, including the rule that a number read
			// from the rows is named rather than typed, was text no model saw on the call
			// that writes the insights. The recommendation phase has sent its schema from
			// attempt 0 since platform#340.
			//
			// ChatWithFormat self-gates on SupportsStructuredOutput, so this stays a no-op
			// on providers without it and the tolerant per-item parser remains the net
			// everywhere. Reversible without a rebuild through analysisStructuredOutputEnv,
			// because this changes the shape of every analysis call rather than its text:
			// on the Anthropic wire a response format is a forced tool's input schema.
			//
			// Both branches go through the analysis layer's own client, which is what makes
			// the gate correct now that each layer can have its own provider: the capability
			// is read off the receiver, so a layer whose provider cannot take a schema drops
			// it while the rest of the run keeps one. Reading it from the default client
			// instead would ask the wrong model and send a schema that cannot be honoured.
			if analysisStructuredOutputEnabled() {
				chatResult, err = o.ai(llmlayer.LayerAnalysis).ChatWithFormat(ctx, prompt, "", maxTokens, insightFormat)
			} else {
				chatResult, err = o.ai(llmlayer.LayerAnalysis).Chat(ctx, prompt, "", maxTokens)
			}
		} else {
			out.parseRetries = attempt
			attemptPrompt := prompt + analysisRepairSuffix(lastParseErr)
			applog.WithFields(applog.Fields{
				"area":    areaID,
				"attempt": attempt,
				"reason":  errString(lastParseErr),
			}).Warn("Re-prompting for insights after unparseable response")
			chatResult, err = o.ai(llmlayer.LayerAnalysis).ChatWithFormat(ctx, attemptPrompt, "", maxTokens, insightFormat)
		}
		if err != nil {
			out.chatErr = err
			return out
		}

		out.response = chatResult.Content
		if attempt == 0 {
			out.tokensIn = chatResult.TokensIn
			out.tokensOut = chatResult.TokensOut
			out.durationMs = chatResult.DurationMs
		} else {
			out.tokensIn += chatResult.TokensIn
			out.tokensOut += chatResult.TokensOut
			out.durationMs += chatResult.DurationMs
		}

		parsed, dropped, perr := o.parseInsights(chatResult.Content, areaID)
		if perr == nil {
			out.droppedParse = dropped
			if len(parsed) > 0 || dropped == 0 {
				// >=1 kept, or a legitimately empty area — accept either.
				out.insights = parsed
				return out
			}
			lastParseErr = fmt.Errorf("all %d insight(s) failed to parse", dropped)
		} else {
			lastParseErr = perr
		}
	}

	out.parseErr = lastParseErr
	return out
}

// generateRecommendations generates actionable recommendations and captures the full dialog.
func (o *Orchestrator) generateRecommendations(
	ctx context.Context,
	promptTemplate string,
	insights []models.Insight,
	baseContext string,
	datasetsStr string,
) ([]models.Recommendation, *models.RecommendationStep) {
	step := &models.RecommendationStep{
		RunAt:        time.Now(),
		InsightCount: len(insights),
	}

	if len(insights) == 0 {
		return make([]models.Recommendation, 0), step
	}

	insightsJSON, _ := json.MarshalIndent(o.figureWriter().insightsForRecommenderPrompt(insights), "", "  ")

	// Build insights summary
	areaCounts := make(map[string]int)
	for _, i := range insights {
		areaCounts[i.AnalysisArea]++
	}
	parts := make([]string, 0)
	for area, count := range areaCounts {
		parts = append(parts, fmt.Sprintf("%s: %d", area, count))
	}
	summary := fmt.Sprintf("Total: %d insights (%s)", len(insights), strings.Join(parts, ", "))

	refDataset := ""
	if len(o.datasets) > 0 {
		refDataset = o.datasets[0]
	}

	// The one phase whose variable payload nothing bounds: analysis has an
	// evidence budget that shrinks to fit, recommendations carry every insight
	// the run produced. So the prior-knowledge block is checked against the
	// prompt as it really stands, and resized if it does not fit.
	baseContext, carried := o.refitForRecommendations(ctx, baseContext, promptTemplate, summary, string(insightsJSON), refDataset)

	prompt := o.buildRecommendationsPrompt(baseContext, promptTemplate, summary, string(insightsJSON), refDataset)

	// Inject project knowledge sources relevant to the discovered insights.
	// Recommendations often need broader business context (constraints, prior
	// initiatives, tone) so we use a higher top-K than analysis prompts.
	recommendationQuery := o.recommendationsKnowledgeQuery(insights)
	// carried, not baseContextFindingIDs: the refit above may have left fewer
	// findings in THIS prompt, and retrieval must not skip what it no longer
	// holds.
	prompt = o.injectKnowledgeSources(ctx, prompt, recommendationQuery, knowledgeTopKRecommendations, llmlayer.LayerRecommendations, carried)

	step.Prompt = prompt

	// Budget the recommendation output against the measured input (same
	// root cause as the analysis phase, issue #347): a large insights-JSON
	// prompt plus a fixed output cap can overflow the model window. The
	// adaptive context-overflow retry is the net.
	recWindow, recOutputCap := o.budgetFor(llmlayer.LayerRecommendations)
	maxTokens := budgetedMaxOutputTokens(recWindow, approxTokens(ctx, prompt), recOutputCap, analysisMinOutputTokens())

	// Layer 1 (prevention): constrain the recommendation shape at generation
	// time where the provider supports it (issue #342). ChatWithFormat
	// self-gates on SupportsStructuredOutput, so this is a safe no-op on
	// providers without it (vertex-ai, azure-foundry) — the tolerant parser
	// below is the always-on net.
	format := recommendationResponseFormat()
	if o.ai(llmlayer.LayerRecommendations).SupportsStructuredOutput() {
		applog.Info("Recommendation generation using schema-constrained output")
	}

	// Layer 3 (self-heal): if a response yields zero parseable recommendations,
	// re-ask with the specific reason before giving up. Mirrors the exploration
	// engine's runStepWithRetry. Fires only on a parse failure, never on a
	// legitimately empty result. Bounded and env-overridable (Rule 2).
	maxRetries := goconfig.GetEnvAsInt(recommendationParseMaxRetriesEnv, defaultRecommendationParseMaxRetries)
	if maxRetries < 0 {
		maxRetries = 0
	}

	var (
		recs         []models.Recommendation
		parseDropped int
		lastParseErr error
	)
	for attempt := 0; attempt <= maxRetries; attempt++ {
		attemptPrompt := prompt
		if attempt > 0 {
			step.RecommendationParseRetries = attempt
			attemptPrompt = prompt + recommendationRepairSuffix(lastParseErr)
			applog.WithFields(applog.Fields{
				"attempt": attempt,
				"reason":  errString(lastParseErr),
			}).Warn("Re-prompting for recommendations after unparseable response")
		}

		chatResult, err := o.ai(llmlayer.LayerRecommendations).ChatWithFormat(ctx, attemptPrompt, "", maxTokens, format)
		if err != nil {
			step.Error = err.Error()
			applog.WithError(err).Warn("Failed to generate recommendations")
			return make([]models.Recommendation, 0), step
		}

		step.Response = chatResult.Content
		step.TokensIn += chatResult.TokensIn
		step.TokensOut += chatResult.TokensOut
		step.DurationMs += chatResult.DurationMs

		parsed, dropped, perr := parseRecommendations(chatResult.Content)
		if perr == nil {
			// The response was a recognizable envelope/array; record how many
			// items it dropped even when every one failed, so the telemetry
			// is stamped on the parse-error path below too.
			parseDropped = dropped
			if len(parsed) > 0 || dropped == 0 {
				// >=1 kept, or a legitimately empty result — accept either.
				recs, lastParseErr = parsed, nil
				break
			}
			lastParseErr = fmt.Errorf("all %d recommendation(s) failed to parse", dropped)
		} else {
			lastParseErr = perr
		}
	}

	// Layer 4 (surface): a zero-recommendations result caused by a parse
	// failure is stamped with a status + error the dashboard renders, instead
	// of silently showing an empty section (issue #342).
	if len(recs) == 0 && lastParseErr != nil {
		step.RecommendationsDroppedParse = parseDropped
		step.Error = fmt.Sprintf("parse error: %s", lastParseErr.Error())
		step.Status = statusRecommendationParseError
		applog.WithError(lastParseErr).Warn("Failed to parse recommendations")
		return make([]models.Recommendation, 0), step
	}

	// Layer 3b (citation self-heal, #347): the batch parsed, but if NO
	// recommendation cites an eligible insight id, re-ask once with the eligible
	// UUIDs spelled out — real citations beat the downstream blunt backfill.
	// Fires only when zero recs are cited (the small/open-model case, e.g.
	// DeepSeek-V3.1 which omits related_insight_ids); a big model cites on the
	// first try and skips this. Bounded + env-overridable (Rule 2). On failure
	// we keep the uncited batch — recoverRelatedInsightIDs backfills it, so a
	// recommendation is never lost.
	citationRetries := goconfig.GetEnvAsInt(recommendationCitationMaxRetriesEnv, defaultRecommendationCitationMaxRetries)
	if citationRetries < 0 {
		citationRetries = 0
	}
	if len(recs) > 0 && citationRetries > 0 && !anyRecCitesEligible(recs, insights) {
		for cAttempt := 1; cAttempt <= citationRetries; cAttempt++ {
			step.RecommendationCitationRetries = cAttempt
			applog.WithFields(applog.Fields{"attempt": cAttempt}).Warn(
				"Re-prompting for recommendations: response cited no eligible insight id")
			chatResult, err := o.ai(llmlayer.LayerRecommendations).ChatWithFormat(ctx, prompt+recommendationCitationRepairSuffix(insights), "", maxTokens, format)
			if err != nil {
				break // keep the uncited batch; backfill grounds it downstream
			}
			step.TokensIn += chatResult.TokensIn
			step.TokensOut += chatResult.TokensOut
			step.DurationMs += chatResult.DurationMs
			parsed, _, perr := parseRecommendations(chatResult.Content)
			if perr == nil && len(parsed) > 0 && anyRecCitesEligible(parsed, insights) {
				// Adopt the re-prompt only when it actually recovered a citation.
				recs = parsed
				step.Response = chatResult.Content
				break
			}
		}
	}

	for i := range recs {
		if recs[i].CreatedAt.IsZero() {
			recs[i].CreatedAt = time.Now()
		}
		// Same description split as insights: Markdown rendition into
		// DescriptionMd, plain reduction into Description.
		recs[i].Description, recs[i].DescriptionMd = splitMarkdownDescription(recs[i].Description)
		// Assign a UUID if the LLM didn't give one. Same rationale as for
		// insights: the UUID is reused as the standalone `recommendations._id`
		// and Qdrant point id, so URLs that hit the embedded array match
		// without a fallback. Prior to this, the embedded `id` was "", which
		// meant list → detail navigation was silently falling back to the
		// array index and Ask source links to recommendations never worked.
		if recs[i].ID == "" {
			recs[i].ID = uuid.New().String()
		}
		// See parseInsights: the duplicate marks are Phase 9's alone.
		recs[i].DuplicateOf, recs[i].SimilarityScore = "", 0
	}

	step.RecommendationsDroppedParse = parseDropped
	step.Recommendations = recs
	return recs, step
}

// Analysis-parse tunables (small/open-model insight recovery). Mirror the
// recommendation-parse knobs below; the first analysis call stays a plain Chat
// (byte-identical for big models), and these govern only the corrective retry.
const (
	// defaultAnalysisParseMaxRetries bounds how many corrective re-prompts an
	// analysis area issues when a non-empty response yields zero parseable
	// insights. One extra shot by default — mirrors the recommendation phase.
	// A legitimately empty area (the model found nothing) never retries.
	defaultAnalysisParseMaxRetries = 1

	// analysisParseMaxRetriesEnv overrides defaultAnalysisParseMaxRetries.
	analysisParseMaxRetriesEnv = "ANALYSIS_PARSE_MAX_RETRIES"

	// analysisStructuredOutputEnv turns off sending the insight schema on the first
	// analysis call, restoring the plain Chat that attempt 0 used to make.
	//
	// A switch rather than a constant because this is the one change in this layer that
	// alters the shape of a call instead of its text: on the Anthropic wire a response
	// format is a forced tool's input schema, and the analysis phase is the phase that
	// was deliberately left byte-identical for models already producing good results. If
	// a deployment regresses, it has to be recoverable without waiting for an image.
	analysisStructuredOutputEnv = "ANALYSIS_STRUCTURED_OUTPUT"
)

// analysisStructuredOutputEnabled reports whether the first analysis call carries the
// insight schema. Default on: the schema is where the field descriptions live, and a
// description on a call no model receives is not a contract.
func analysisStructuredOutputEnabled() bool {
	return goconfig.GetEnvAsBool(analysisStructuredOutputEnv, true)
}

// Recommendation-parse tunables (issue #342).
const (
	// statusRecommendationParseError marks a RecommendationStep whose phase
	// produced zero recommendations because the LLM response could not be
	// parsed. The dashboard renders it as the reason for the empty section.
	statusRecommendationParseError = "recommendation_parse_error"

	// statusRecommendationFiguresUnresolved marks a RecommendationStep
	// emptied by the figure gate: the model produced recommendations, and
	// every one of them referenced a number it never declared.
	//
	// Stamped because the gate introduces the failure mode this pipeline has
	// fought hardest -- an empty section with no reason. A run that drops
	// every recommendation for a cause the counters know about must not render
	// as "none found"; that is indistinguishable from a model that had nothing
	// to say.
	statusRecommendationFiguresUnresolved = "recommendation_figures_unresolved"

	// statusRecommendationSkippedNoEligible marks a Phase 5 that never ran
	// because no insight survived the eligibility filter. Named rather than
	// written twice because the recommendation checkpoint has to recognise it:
	// the phase made no LLM call, so there is nothing to protect.
	statusRecommendationSkippedNoEligible = "skipped_no_eligible_insights"

	// defaultRecommendationParseMaxRetries bounds how many corrective
	// re-prompts the recommendation phase issues when a response yields zero
	// parseable recommendations. One extra shot by default — the recommendation
	// call is a single large-output batch, so extra rounds are expensive.
	// Lower than exploration's maxParseRetries for that reason.
	defaultRecommendationParseMaxRetries = 1

	// recommendationParseMaxRetriesEnv overrides defaultRecommendationParseMaxRetries.
	recommendationParseMaxRetriesEnv = "RECOMMENDATION_PARSE_MAX_RETRIES"

	// defaultRecommendationCitationMaxRetries bounds the citation self-heal
	// re-prompt (#347): when a parsed batch cites no eligible insight id, re-ask
	// once with the eligible UUIDs spelled out before falling back to backfill.
	// One extra shot — the call is a large-output batch and backfill is the net.
	defaultRecommendationCitationMaxRetries = 1

	// recommendationCitationMaxRetriesEnv overrides defaultRecommendationCitationMaxRetries.
	recommendationCitationMaxRetriesEnv = "RECOMMENDATION_CITATION_MAX_RETRIES"
)

// anyRecCitesEligible reports whether at least one recommendation cites an
// insight id in the eligible set — the trigger for the citation self-heal
// (false → the whole batch is uncited, the small/open-model failure mode).
func anyRecCitesEligible(recs []models.Recommendation, eligible []models.Insight) bool {
	set := make(map[string]struct{}, len(eligible))
	for _, ins := range eligible {
		if ins.ID != "" {
			set[ins.ID] = struct{}{}
		}
	}
	for _, r := range recs {
		for _, id := range r.RelatedInsightIDs {
			if _, ok := set[id]; ok {
				return true
			}
		}
	}
	return false
}

// recommendationCitationRepairSuffix builds the corrective instruction for the
// citation self-heal: it names the failure and lists the exact eligible insight
// UUIDs the model must copy into related_insight_ids.
func recommendationCitationRepairSuffix(insights []models.Insight) string {
	ids := make([]string, 0, len(insights))
	for _, ins := range insights {
		if ins.ID != "" {
			ids = append(ids, ins.ID)
		}
	}
	return "\n\nYour previous response cited no valid insight. Every recommendation MUST " +
		"include a `related_insight_ids` array containing one or more of these EXACT insight " +
		"ids, copied verbatim — do NOT invent ids, abbreviate them, or use category/severity/" +
		"theme slugs:\n" + strings.Join(ids, "\n") +
		"\n\nRe-emit the full JSON object {\"recommendations\": [ ... ]} with valid related_insight_ids on every item."
}

// parseRecommendations decodes the recommendation response tolerantly and
// per-item. It accepts either the {"recommendations": [...]} envelope or a bare
// top-level array (some models emit the array directly — both shapes are
// present in discovery_recommendation_log). Each element is decoded on its own,
// so a single malformed recommendation is skipped and counted rather than
// discarding the whole batch (issue #342 — combined with the tolerant
// Impact.UnmarshalJSON, a prose expected_impact is coerced, not dropped).
//
// Returns the kept recommendations, the number of per-item drops, and a non-nil
// error only when the response is not recognizable as recommendations at all
// (neither the envelope nor a bare array). A well-formed but empty result
// returns (empty, 0, nil) so callers can distinguish "no recommendations" from
// "could not parse".
func parseRecommendations(response string) ([]models.Recommendation, int, error) {
	vals, ferr := jsonValues(cleanJSONResponse(response))
	if len(vals) == 0 {
		if ferr == nil {
			ferr = fmt.Errorf("no JSON value in response")
		}
		return nil, 0, ferr
	}
	// First value that produces a recommendation wins -- see response_values.go.
	var firstRecs []models.Recommendation
	var firstDropped int
	var firstErr error
	for i, val := range vals {
		raws, err := envelopeItems(val, "recommendations")
		if err != nil {
			if i == 0 {
				firstErr = err
			}
			continue
		}
		kept, dropped := decodeRecommendationItems(raws)
		if len(kept) > 0 {
			return kept, dropped, nil
		}
		if i == 0 {
			firstRecs, firstDropped = kept, dropped
		}
	}
	if firstErr != nil {
		return nil, 0, firstErr
	}
	return firstRecs, firstDropped, nil
}

// decodeRecommendationItems decodes the items of one recommendations array, dropping
// what cannot ship and counting each drop.
func decodeRecommendationItems(raws []json.RawMessage) ([]models.Recommendation, int) {
	recs := make([]models.Recommendation, 0, len(raws))
	dropped := 0
	for i, raw := range raws {
		// The same two guards the insight loop carries, for the same reasons. A null
		// element unmarshals into a zero-value Recommendation without error, and
		// generateRecommendations accepts a batch because it is non-empty -- so a blank
		// recommendation would be assigned an ID and reach citation recovery.
		if strings.TrimSpace(string(raw)) == "null" {
			dropped++
			applog.WithFields(applog.Fields{"index": i}).
				Warn("Dropping a null recommendation element; keeping the rest of the batch")
			continue
		}
		var rec models.Recommendation
		if err := json.Unmarshal(raw, &rec); err != nil {
			dropped++
			applog.WithFields(applog.Fields{
				"index":  i,
				"reason": err.Error(),
			}).Warn("Dropping unparseable recommendation; keeping the rest of the batch")
			continue
		}
		// Same as insights, and the breakage was found here first: the run page
		// renders the recommendation link from `rec.title`, and the recommendations
		// page deduplicates by title, so every titleless recommendation collapses
		// under the same empty-string key.
		if strings.TrimSpace(rec.Title) == "" {
			dropped++
			applog.WithFields(applog.Fields{"index": i}).
				Warn("Dropping a recommendation with no title; keeping the rest of the batch")
			continue
		}
		recs = append(recs, rec)
	}
	return recs, dropped
}

// recommendationRepairSuffix builds the reason-aware corrective instruction
// appended to the prompt on a re-prompt. It names the specific failure and
// pins the two shapes that trip the parser most (a prose expected_impact and a
// bare top-level array).
func recommendationRepairSuffix(err error) string {
	reason := "it could not be parsed as JSON"
	if err != nil {
		reason = err.Error()
	}
	return "\n\nYour previous response could not be used: " + reason + ".\n" +
		`Respond with ONLY a single JSON object of the form {"recommendations": [ ... ]} ` +
		"— no prose, no markdown fences, and not a bare top-level array. Each " +
		"recommendation's `expected_impact` MUST be an object with `metric`, " +
		"`estimated_improvement`, and `reasoning` string fields, never a bare string."
}

// analysisRepairSuffix builds the reason-aware corrective instruction appended
// to an analysis-area prompt on a re-prompt. It names the specific failure and
// pins the two shapes that trip the parser most (a bare top-level array and
// off-typed scalar fields the tolerant decoder still could not salvage).
func analysisRepairSuffix(err error) string {
	reason := "it could not be parsed as JSON"
	if err != nil {
		reason = err.Error()
	}
	return "\n\nYour previous response could not be used: " + reason + ".\n" +
		`Respond with ONLY a single JSON object of the form {"insights": [ ... ]} ` +
		"— no prose, no markdown fences, and not a bare top-level array. In each " +
		"insight, `affected_count` MUST be a plain integer, `risk_score` and " +
		"`confidence` plain numbers between 0 and 1, `source_steps` an array of " +
		"integers, and `indicators` an array of strings."
}

// errString renders an error for structured logging, empty when nil.
func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// --- Helper methods ---

// resolvePrompts extracts prompts and analysis areas from project configuration.
// All prompts are fully seeded at project creation from the domain pack.
func (o *Orchestrator) resolvePrompts() (ResolvedPrompts, []AnalysisArea) {
	if o.projectPrompts == nil {
		return ResolvedPrompts{}, nil
	}

	// Build a unified prompt structure used by LLM across all phases
	resolved := ResolvedPrompts{
		Exploration:     o.projectPrompts.Exploration,
		Recommendations: o.projectPrompts.Recommendations,
		BaseContext:     o.projectPrompts.BaseContext,
		AnalysisAreas:   make(map[string]string),
	}

	var areas []AnalysisArea
	// Convert enabled analysis areas into runtime execution format used by analysis engine
	for id, cfg := range o.projectPrompts.AnalysisAreas {
		if !cfg.Enabled {
			continue
		}
		resolved.AnalysisAreas[id] = cfg.Prompt
		areas = append(areas, AnalysisArea{
			ID:          id,
			Name:        cfg.Name,
			Description: cfg.Description,
			Keywords:    cfg.Keywords,
			IsBase:      cfg.IsBase,
			Priority:    cfg.Priority,
		})
	}
	sortAreasByID(areas)

	return resolved, areas
}

// sortAreasByID fixes the order the run works through the areas.
//
// It expresses no preference between them. The areas arrive from a map, and a
// Go map is ranged in a randomised order, so without this the order differs
// from one run of the same project to the next — and so does which areas reach
// the validation budget before it is spent. Two runs of one project then
// cannot be compared, which a before-and-after of any change to the pack or
// the pipeline depends on.
//
// By id, deliberately, and not by the pack's priority field: which areas matter
// more is a product decision nobody has made here, and a sort that read
// priority would quietly make it.
func sortAreasByID(areas []AnalysisArea) {
	sort.SliceStable(areas, func(i, j int) bool {
		return areas[i].ID < areas[j].ID
	})
}

// buildBaseContext renders the per-run base context: applies template
// substitutions, dialect tokens, and the platform-enforced claim-discipline
// rules (rules 1, 2, 7, 8). The returned string is prepended to every
// downstream prompt, so the rule cascade reaches exploration, analysis
// areas, and recommendations through this single function.
func (o *Orchestrator) buildBaseContext(template, profileStr, previousContext, language, refDataset string) string {
	base := template
	base = strings.ReplaceAll(base, "{{PROFILE}}", profileStr)
	base = strings.ReplaceAll(base, previousContextToken, previousContext)
	base = strings.ReplaceAll(base, "{{LANGUAGE}}", language)
	base = substituteDialectTokens(base, o.warehouse, refDataset)
	return discipline.AppendBaseContextRules(base)
}

// buildAnalysisAreaPrompt renders one analysis-area prompt: combines the
// already-built base context with the area's content, substitutes per-area
// template variables, and appends the platform-enforced insight-writing
// discipline rules (3, 4, 5, 6). Called once per analysis area inside the
// run loop — user-added custom areas flow through the same path, so they
// inherit the rules regardless of pack content.
func (o *Orchestrator) buildAnalysisAreaPrompt(baseContext, areaPrompt, datasetsStr string, totalQueries int, queryResultsJSON, refDataset string, soFar runFindingsSoFar) string {
	prompt := baseContext + "\n\n" + areaPrompt
	prompt = strings.ReplaceAll(prompt, "{{DATASET}}", datasetsStr)
	prompt = strings.ReplaceAll(prompt, "{{TOTAL_QUERIES}}", fmt.Sprintf("%d", totalQueries))
	// The legend goes immediately in front of the digest rather than into the
	// domain-pack templates, so one wording covers every pack and a pack
	// author cannot ship an area prompt that renders the digest unexplained.
	prompt = strings.ReplaceAll(prompt, "{{QUERY_RESULTS}}", digestLegend+queryResultsJSON)
	// What the areas before this one already reported, so this one can go
	// somewhere else. Appended in code rather than substituted into a pack
	// template, for the reason the contracts below are: a section that lives
	// only in templates is one a custom area does not have.
	if soFar != "" {
		prompt += "\n\n" + string(soFar)
	}

	// Appended after the area body for the same reason the discipline rules
	// are: a contract that lives only in pack templates is one a custom area
	// does not have.
	prompt += "\n\n" + quantifierContract
	// And the figure contract, for the same reason, immediately after it: the two
	// ask for the same kind of declaration about different statements, and a model
	// reading them together writes both arrays or neither.
	prompt += "\n\n" + figureContract
	prompt = substituteDialectTokens(prompt, o.warehouse, refDataset)
	return discipline.AppendAnalysisRules(prompt)
}

// buildRecommendationsPrompt renders the recommendations prompt: combines
// the already-built base context with the recommendations template,
// substitutes recommendation-specific template variables, and appends the
// platform-enforced recommendation discipline rules (3, 4, 5, 6 framed for
// the recommendation schema + non-dramatic-language reiteration).
func (o *Orchestrator) buildRecommendationsPrompt(baseContext, template, insightsSummary, insightsJSON, refDataset string) string {
	prompt := baseContext + "\n\n" + template
	prompt = strings.ReplaceAll(prompt, "{{DISCOVERY_DATE}}", time.Now().Format("2006-01-02"))
	prompt = strings.ReplaceAll(prompt, "{{INSIGHTS_SUMMARY}}", insightsSummary)
	prompt = strings.ReplaceAll(prompt, "{{INSIGHTS_DATA}}", insightsJSON)
	// Appended in code rather than added to the pack templates, for the reason the
	// analysis contracts are: a pack file can be edited and a custom template skips
	// pack content, so a contract that only lives in templates is one some runs do
	// not have.
	prompt += "\n\n" + recommendationFigureContract
	prompt = substituteDialectTokens(prompt, o.warehouse, refDataset)
	return discipline.AppendRecommendationsRules(prompt)
}

func (o *Orchestrator) buildFilterClause() string {
	if o.filterField == "" || o.filterValue == "" {
		return ""
	}
	return fmt.Sprintf("WHERE %s = '%s'", o.filterField, o.filterValue)
}

// buildFilterContext returns a natural-language instruction injected into LLM prompts
// to ensure all generated queries respect the required dataset filter constraint.
func (o *Orchestrator) buildFilterContext() string {
	if o.filterField == "" {
		return ""
	}
	return fmt.Sprintf("**Filter**: All queries must include `%s = '%s'`", o.filterField, o.filterValue)
}

// buildFilterRule returns a strict LLM instruction enforcing query-level filtering rules.
// This ensures generated SQL always respects project data isolation constraints.
func (o *Orchestrator) buildFilterRule() string {
	if o.filterField == "" {
		return "**No filter required**: This dataset contains only this project's data."
	}
	return fmt.Sprintf("**ALWAYS filter by %s**: `WHERE %s = '%s'`", o.filterField, o.filterField, o.filterValue)
}

// buildAnalysisAreasDescription converts analysis areas into a numbered markdown list
// used in LLM prompts to describe available analysis categories.
func (o *Orchestrator) buildAnalysisAreasDescription(areas []AnalysisArea) string {
	var sb strings.Builder
	for i, area := range areas {
		fmt.Fprintf(&sb, "%d. **%s** - %s\n", i+1, area.Name, area.Description)
	}
	return sb.String()
}

// buildPreviousContext builds a rich context from previous discoveries and user feedback.
// This prevents duplicate insights, respects user feedback, and helps the LLM focus on new findings.
// previousContextFrame is the prior-knowledge block with a hole where the
// findings go: head is what sits above them (the coverage map and the
// saturation reading, which steer what the run does with them), tail is
// everything below (user feedback, earlier recommendations, the open-thread
// queue, trends and agent observations).
//
// It exists so the findings can be budgeted against the rest of the block they
// sit in. They could not be, and that was the fifth consecutive review finding
// on this change where the answer to "what else is in this prompt" was
// something nobody was counting: forty open threads of 1,500 characters are
// 15,000 tokens rendered right underneath a findings block sized as though the
// whole window were free.
type previousContextFrame struct {
	head, tail string
	// empty is a project with no discoveries and no ledger: there is nothing to
	// say, and the block is omitted rather than rendered as a header with
	// nothing under it.
	empty bool
}

// cost is the frame's own contribution to the prompt, for the budget.
func (f previousContextFrame) cost() string { return f.head + f.tail }

// with closes the frame around the findings block.
func (f previousContextFrame) with(findings string) string {
	if f.empty {
		return ""
	}
	return f.head + findings + f.tail
}

// selectAreas narrows areas to the ids requested, preserving pack order. An
// empty request means every area, which is the ordinary full run.
//
// One function for the budget and the loop, because they were doing this
// separately and only the loop was doing it: the budget took the widest
// template of every ENABLED area while the run analysed only the selected
// ones.
func selectAreas(areas []AnalysisArea, requested []string) []AnalysisArea {
	if len(requested) == 0 {
		return areas
	}
	want := make(map[string]bool, len(requested))
	for _, id := range requested {
		want[id] = true
	}
	out := make([]AnalysisArea, 0, len(requested))
	for _, a := range areas {
		if want[a.ID] {
			out = append(out, a)
		}
	}
	return out
}

// buildPreviousContext renders the whole block, findings included. Kept as the
// one entry point for callers that do not budget — the frame and the findings
// are assembled separately only where the budget needs the frame's size first.
func (o *Orchestrator) buildPreviousContext(
	pctx *models.ProjectContext,
	prevInsights []models.InsightSummary,
	prevRecs []models.RecommendationSummary,
	feedback []models.FeedbackSummary,
	lrc *ledgerReadContext,
	areas []AnalysisArea,
) string {
	frame := o.previousContextFrame(pctx, prevRecs, feedback, lrc, areas)
	return frame.with(renderPriorFindingsSlot(lrc, prevInsights))
}

// renderPriorFindingsSlot is what fills the hole in the frame: the budgeted
// ledger findings, or — for a project with no ledger at all — the older capped
// insight dump.
//
// A project that HAS a ledger never falls back, even when the budget chose to
// carry no findings. That case is a decision, not an absence: either the
// operator set the share to zero, or the window has no room — and answering it
// with an unbudgeted thirty-insight dump would undo the opt-out and feed the
// smallest models the very block the budget exists to keep out of them.
func renderPriorFindingsSlot(lrc *ledgerReadContext, prevInsights []models.InsightSummary) string {
	if lrc != nil && lrc.hasLedger {
		if len(lrc.findings) == 0 {
			return ""
		}
		return renderLedgerFindings(lrc.findings, lrc.descChars)
	}
	if len(prevInsights) == 0 {
		return ""
	}
	var sb strings.Builder
	sb.WriteString("### Previously Found Insights\n")
	sb.WriteString("These insights were already discovered. Build on them — go deeper or check whether they changed — rather than repeating them.\n\n")
	for _, ins := range prevInsights {
		fmt.Fprintf(&sb, "- **%s** [%s, %s] — %d affected (%s)\n",
			ins.Name, ins.AnalysisArea, ins.Severity, ins.AffectedCount, ins.Date)
	}
	sb.WriteString("\n")
	return sb.String()
}

func (o *Orchestrator) previousContextFrame(
	pctx *models.ProjectContext,
	prevRecs []models.RecommendationSummary,
	feedback []models.FeedbackSummary,
	lrc *ledgerReadContext,
	areas []AnalysisArea,
) previousContextFrame {
	hasLedger := lrc != nil && lrc.hasLedger
	discoveries := 0
	if pctx != nil {
		discoveries = pctx.TotalDiscoveries
	}
	if discoveries == 0 && !hasLedger {
		return previousContextFrame{empty: true}
	}

	var sb strings.Builder
	sb.WriteString("## Investigation so far\n\n")
	sb.WriteString("You are CONTINUING a standing investigation of this warehouse, not starting from scratch. Build on what earlier runs established: drill into open threads, tile territory that has not been explored yet, and check whether known findings have changed. Do not simply re-report what is already known.\n\n")
	if pctx != nil && discoveries > 0 {
		fmt.Fprintf(&sb, "This is discovery run #%d. Last discovery: %s.\n\n", discoveries+1, pctx.LastDiscoveryDate.Format("2006-01-02"))
	}

	// Coverage map (from the ledger): explored territory vs. the frontier.
	if hasLedger {
		if s := renderCoverage(lrc.coverage); s != "" {
			sb.WriteString(s)
		}
		// What the ledger already measures about whether this investigation is
		// still finding anything. Immediately after the coverage map because
		// the two are one picture, and before the findings because it steers
		// what the run does with them.
		if s := renderSaturation(lrc.convergence, lrc.coverage.AreaDepth, areas); s != "" {
			sb.WriteString(s)
		}
	}

	// The findings go here, between the saturation reading that steers what the
	// run does with them and the feedback that qualifies them. Everything from
	// this point is the tail.
	head := sb.String()
	sb.Reset()

	// User feedback. One entry per finding — buildFeedbackSummaries has
	// already folded each finding's readers together — so a finding appears in
	// exactly one of the two sections, never in both.
	disliked := make([]models.FeedbackSummary, 0)
	liked := make([]models.FeedbackSummary, 0)
	for _, f := range feedback {
		if f.Rating == feedbackRatingDislike {
			disliked = append(disliked, f)
		} else {
			liked = append(liked, f)
		}
	}

	if len(disliked) > 0 {
		sb.WriteString("### User Feedback — Disliked Insights (AVOID)\n")
		sb.WriteString("Readers marked these insights as NOT useful. Avoid similar conclusions or address the feedback.\n\n")
		for _, f := range disliked {
			fmt.Fprintf(&sb, "- **%s** — %s", f.InsightName, renderFeedbackTally(f))
			if f.Comment != "" {
				fmt.Fprintf(&sb, " — reader comments: \"%s\"", f.Comment)
			}
			sb.WriteString("\n")
		}
		sb.WriteString("\n")
	}

	if len(liked) > 0 {
		sb.WriteString("### User Feedback — Liked Insights (MONITOR)\n")
		sb.WriteString("Readers found these valuable. Check if they have changed or evolved.\n\n")
		for _, f := range liked {
			fmt.Fprintf(&sb, "- **%s** — %s", f.InsightName, renderFeedbackTally(f))
			if f.Comment != "" {
				fmt.Fprintf(&sb, " — reader comments: \"%s\"", f.Comment)
			}
			sb.WriteString("\n")
		}
		sb.WriteString("\n")
	}

	// Previous recommendations
	if len(prevRecs) > 0 {
		sb.WriteString("### Previously Given Recommendations\n")
		sb.WriteString("Don't repeat these unless the situation has changed.\n\n")
		for _, rec := range prevRecs {
			fmt.Fprintf(&sb, "- P%d: %s (%s)\n", rec.Priority, rec.Title, rec.Category)
		}
		sb.WriteString("\n")
	}

	// Open investigation threads (the ledger's next-task queue) — concrete things
	// earlier runs flagged to pursue. Steers this run toward the frontier /
	// unfinished work instead of re-treading covered ground.
	if hasLedger && len(lrc.tasks) > 0 {
		sb.WriteString(renderLedgerTasks(lrc.tasks))
	}

	// Recurring / trending patterns — read back from HistoricalPatterns (written
	// every run by UpdatePatterns) so the next run narrates how a known finding is
	// evolving instead of re-reporting it cold. Recurring = seen in more than one
	// run; the ledger's finding statuses supersede this going forward, but the
	// pattern history remains a cheap, always-available trend signal.
	// pctx can be nil here: the early return above only fires when there is
	// neither a discovery nor a ledger, so a project with a ledger and no
	// project-context document reaches this line.
	if pctx != nil {
		if trend := renderHistoricalPatterns(pctx.HistoricalPatterns); trend != "" {
			sb.WriteString(trend)
		}
	}

	// Agent observations are auto-learnings the orchestrator records during
	// discovery (separate from user-authored knowledge sources, which render
	// under "## Project Knowledge").
	if pctx != nil && len(pctx.Notes) > 0 {
		sb.WriteString("### Agent observations\n")
		shown := 0
		for i := len(pctx.Notes) - 1; i >= 0 && shown < 10; i-- {
			note := pctx.Notes[i]
			if note.Relevance >= 0.5 {
				fmt.Fprintf(&sb, "- %s\n", note.Note)
				shown++
			}
		}
	}

	return previousContextFrame{head: head, tail: sb.String()}
}

// maxHistoricalPatternsInPrompt caps how many recurring/worsening patterns the
// trend block renders. A long-lived project accumulates up to 200 patterns
// (UpdatePatterns trims to that); rendering all would bloat the prompt, so we
// show the most-recently-seen recurring ones.
const maxHistoricalPatternsInPrompt = 10

// renderHistoricalPatterns builds the "Recurring / trending findings" block from
// the project's pattern history. Only patterns seen in more than one run (or
// explicitly flagged worsening/improving) are worth narrating as a trend — a
// pattern seen once is just a prior insight, already covered above. Returns an
// empty string when there is nothing to narrate.
func renderHistoricalPatterns(patterns []models.HistoricalPattern) string {
	trending := make([]models.HistoricalPattern, 0, len(patterns))
	for _, p := range patterns {
		if p.SeenCount > 1 || p.Status == "worsening" || p.Status == "improving" {
			trending = append(trending, p)
		}
	}
	if len(trending) == 0 {
		return ""
	}
	// Most-recently-seen first, so the cap keeps the freshest trends.
	sort.SliceStable(trending, func(i, j int) bool {
		return trending[i].LastSeen.After(trending[j].LastSeen)
	})
	if len(trending) > maxHistoricalPatternsInPrompt {
		trending = trending[:maxHistoricalPatternsInPrompt]
	}

	var sb strings.Builder
	sb.WriteString("### Recurring / trending findings\n")
	sb.WriteString("These patterns have recurred across runs. Check whether each has changed since last time and narrate the trend (worsened / improved / stable) rather than re-reporting it as new.\n\n")
	for _, p := range trending {
		label := p.Name
		if p.AnalysisArea != "" {
			label = fmt.Sprintf("%s [%s]", p.Name, p.AnalysisArea)
		}
		status := p.Status
		if status == "" {
			status = "recurring"
		}
		fmt.Fprintf(&sb, "- **%s** — seen in %d runs, status: %s\n", label, p.SeenCount, status)
	}
	sb.WriteString("\n")
	return sb.String()
}

func (o *Orchestrator) loadProjectContext(ctx context.Context) (*models.ProjectContext, error) {
	return o.contextRepo.GetByProjectID(ctx, o.projectID)
}

func (o *Orchestrator) saveProjectContext(ctx context.Context, pctx *models.ProjectContext) error {
	return o.contextRepo.Save(ctx, pctx)
}

// loadPreviousDiscoveryContext fetches recent discoveries + feedback and builds compact summaries.
func (o *Orchestrator) loadPreviousDiscoveryContext(ctx context.Context) (
	[]models.InsightSummary, []models.RecommendationSummary, []models.FeedbackSummary,
) {
	// Load last 5 discoveries
	recentDiscoveries, err := o.discoveryRepo.ListRecent(ctx, o.projectID, 5)
	if err != nil {
		applog.WithError(err).Warn("Failed to load recent discoveries for context")
		return nil, nil, nil
	}

	// Drop this run's OWN results. The list feeds the exploration and
	// analysis prompts as "previously discovered — do not re-tread these",
	// and on a resumed run the partial result its previous attempt saved is
	// in it. Left alone, the run would be instructed not to repeat its own
	// findings: it would skip the very ground it was resumed to finish, and
	// the operator would get a resumed run that found less than the attempt
	// that crashed.
	//
	// Filtered here rather than in the repository because this is the only
	// caller for which the run's own result is not legitimate history.
	// Historical documents carry no run_id and so are never matched.
	if o.runID != "" {
		kept := recentDiscoveries[:0]
		for _, disc := range recentDiscoveries {
			if disc.RunID == o.runID {
				applog.WithFields(applog.Fields{
					"run_id":       o.runID,
					"discovery_id": disc.ID,
				}).Info("excluding this run's own earlier result from previous-discovery context")
				continue
			}
			kept = append(kept, disc)
		}
		recentDiscoveries = kept
	}

	if len(recentDiscoveries) == 0 {
		return nil, nil, nil
	}

	// Build insight summaries (deduped by name)
	seenInsights := make(map[string]bool)
	insightSummaries := make([]models.InsightSummary, 0)
	recSummaries := make([]models.RecommendationSummary, 0)
	seenRecs := make(map[string]bool)

	for _, disc := range recentDiscoveries {
		dateStr := disc.DiscoveryDate.Format("2006-01-02")
		for _, ins := range disc.Insights {
			key := ins.AnalysisArea + ":" + ins.Name
			if seenInsights[key] {
				continue
			}
			seenInsights[key] = true
			insightSummaries = append(insightSummaries, models.InsightSummary{
				Name:          ins.Name,
				AnalysisArea:  ins.AnalysisArea,
				Severity:      ins.Severity,
				AffectedCount: ins.AffectedCount,
				Date:          dateStr,
			})
		}
		for _, rec := range disc.Recommendations {
			if seenRecs[rec.Title] {
				continue
			}
			seenRecs[rec.Title] = true
			recSummaries = append(recSummaries, models.RecommendationSummary{
				Title:    rec.Title,
				Category: rec.Category,
				Priority: rec.Priority,
			})
		}
	}

	// Load feedback for these discoveries
	feedbackSummaries := make([]models.FeedbackSummary, 0)
	if o.feedbackRepo != nil {
		discoveryIDs := make([]string, 0, len(recentDiscoveries))
		for _, d := range recentDiscoveries {
			if d.ID != "" {
				discoveryIDs = append(discoveryIDs, d.ID)
			}
		}

		fbEntries, err := o.feedbackRepo.ListByDiscoveryIDs(ctx, discoveryIDs)
		if err != nil {
			applog.WithError(err).Warn("Failed to load feedback for context")
		} else {
			feedbackSummaries = buildFeedbackSummaries(recentDiscoveries, fbEntries)
		}
	}

	// Cap summaries to avoid prompt bloat
	if len(insightSummaries) > 30 {
		insightSummaries = insightSummaries[:30]
	}
	if len(recSummaries) > 15 {
		recSummaries = recSummaries[:15]
	}

	return insightSummaries, recSummaries, feedbackSummaries
}

// buildFeedbackSummaries folds the feedback rows of recent discoveries into
// ONE summary per rated finding, resolved to that finding's name.
//
// Feedback is stored per reader, so a finding can have as many rows as there
// are readers. Emitting one summary per row — which is what this did while a
// finding had a single shared rating — would repeat a finding in the prompt
// once per reader, list a finding its readers disagree about under BOTH
// "disliked (AVOID)" and "liked (MONITOR)" at the same time, and grow the
// prompt with the size of the team. Grouping restores the one-entry-per-finding
// shape the prompt was written for.
//
// The aggregate verdict is "dislike" only when dislikes OUTNUMBER likes. A tie
// reads as "like"/MONITOR on purpose: AVOID tells the next run to suppress a
// line of enquiry, which is the lossy direction, and an even split is not a
// mandate to drop anything. The counts travel with it so the prompt can say
// how strong the signal is.
//
// Name resolution is unchanged: the dashboard saves an item's id as target_id;
// older rows used the item's index in the stored list, so both keys are
// mapped.
func buildFeedbackSummaries(discoveries []*models.DiscoveryResult, entries []database.FeedbackEntry) []models.FeedbackSummary {
	nameByKey := make(map[string]string)
	for _, disc := range discoveries {
		for i, ins := range disc.Insights {
			nameByKey[disc.ID+":insight:"+fmt.Sprintf("%d", i)] = ins.Name
			if ins.ID != "" {
				nameByKey[disc.ID+":insight:"+ins.ID] = ins.Name
			}
		}
		for i, rec := range disc.Recommendations {
			nameByKey[disc.ID+":recommendation:"+fmt.Sprintf("%d", i)] = rec.Title
			if rec.ID != "" {
				nameByKey[disc.ID+":recommendation:"+rec.ID] = rec.Title
			}
		}
	}

	// Group by the finding, preserving first-seen order so the prompt is
	// stable across runs that read the same rows back in a different order.
	// Recency rank of each discovery: 0 is the newest. discoveries arrives
	// newest-first, and the feedback rows do NOT — ListByDiscoveryIDs issues
	// an unsorted Find — so without this the cap below would keep whichever
	// rows Mongo happened to return first.
	rankOf := make(map[string]int, len(discoveries))
	for i, disc := range discoveries {
		if _, seen := rankOf[disc.ID]; !seen {
			rankOf[disc.ID] = i
		}
	}

	type agg struct {
		name         string
		resolved     bool
		rank         int
		seq          int
		likes        int
		dislikes     int
		comments     []string
		commentChars int
		seen         map[string]bool
	}
	order := make([]string, 0, len(entries))
	byTarget := make(map[string]*agg, len(entries))

	for _, fb := range entries {
		key := fb.DiscoveryID + ":" + fb.TargetType + ":" + fb.TargetID
		a := byTarget[key]
		if a == nil {
			name, resolved := nameByKey[key]
			if !resolved || name == "" {
				name = fb.TargetType + " #" + fb.TargetID
				resolved = false
			}
			rank, known := rankOf[fb.DiscoveryID]
			if !known {
				// A row whose run is not among the recent discoveries sorts
				// last rather than first.
				rank = len(discoveries)
			}
			a = &agg{
				name:     name,
				resolved: resolved,
				rank:     rank,
				seq:      len(order),
				seen:     map[string]bool{},
			}
			byTarget[key] = a
			order = append(order, key)
		}
		if fb.Rating == feedbackRatingDislike {
			a.dislikes++
		} else {
			a.likes++
		}
		// Every reader's comment is carried, whichever way they voted — a
		// reservation attached to a "useful" is still the most actionable
		// thing in the row. Two readers can write the same reason, so each
		// reason is carried once, and the per-finding total is bounded: a
		// finding has as many comments as it has readers, and this text is
		// FIXED context in the previous-context frame (the budget's refit
		// drops prior findings, not this), so unbounded here means a prompt
		// that overflows on a well-read project.
		if fb.Comment != "" && !a.seen[fb.Comment] {
			a.seen[fb.Comment] = true
			a.comments, a.commentChars = appendBoundedReason(a.comments, a.commentChars, fb.Comment)
		}
	}

	// What the cap keeps, in priority order:
	//
	//  1. findings whose target RESOLVED to a real insight or recommendation.
	//     A rating can be left on any target id the API accepted, and the API
	//     cannot tell a fabricated one from a legitimate one it cannot see (an
	//     exploration step lives in its own collection, and an older row is
	//     keyed by list index) — so the defence belongs here, where what a
	//     target resolves to IS known.
	//  2. then the most RECENT discovery's, because the latest correction is
	//     the one the next run most needs to hear and the rows arrive in no
	//     particular order.
	//  3. then first-seen, so the same rows render the same way twice.
	ranked := make([]string, len(order))
	copy(ranked, order)
	sort.SliceStable(ranked, func(i, j int) bool {
		a, b := byTarget[ranked[i]], byTarget[ranked[j]]
		if a.resolved != b.resolved {
			return a.resolved
		}
		if a.rank != b.rank {
			return a.rank < b.rank
		}
		return a.seq < b.seq
	})

	summaries := make([]models.FeedbackSummary, 0, len(order))
	for _, key := range ranked {
		// Capped like the insight and recommendation summaries beside it: this
		// block is FIXED context in the previous-context frame, and the number
		// of rated targets is bounded only by how many target ids have been
		// written, which is not the agent's to control.
		if len(summaries) >= maxFeedbackSummaries {
			break
		}
		a := byTarget[key]
		rating := feedbackRatingLike
		if a.dislikes > a.likes {
			rating = feedbackRatingDislike
		}
		summaries = append(summaries, models.FeedbackSummary{
			InsightName: a.name,
			Rating:      rating,
			Comment:     strings.Join(a.comments, feedbackReasonSep),
			Likes:       a.likes,
			Dislikes:    a.dislikes,
		})
	}
	return summaries
}

// appendBoundedReason adds one reader's reason to a finding's reasons,
// TRUNCATED to whatever the per-finding budget still allows, and returns the
// new joined length.
//
// Truncating the appended text, not just refusing to start a new reason, is
// the difference that matters: feedback written before this release had no
// length limit at all, so a single historical comment can be arbitrarily long
// and a budget that only checks the total BEFORE appending lets the first one
// through whole.
func appendBoundedReason(reasons []string, used int, reason string) ([]string, int) {
	remaining := maxFeedbackCommentChars - used
	if len(reasons) > 0 {
		remaining -= utf8.RuneCountInString(feedbackReasonSep)
	}
	if remaining <= 0 {
		return reasons, used
	}

	runes := []rune(reason)
	if len(runes) > remaining {
		reason = string(runes[:remaining])
	}
	reasons = append(reasons, reason)
	// used is the length of the joined result in CHARACTERS, separators
	// included — len() would measure the UTF-8 encoding and make the budget
	// three times tighter for a language that needs three bytes a character.
	return reasons, utf8.RuneCountInString(strings.Join(reasons, feedbackReasonSep))
}

// renderFeedbackTally says how strong a finding's feedback signal is, in words
// rather than as a bare verdict.
//
// A single reader's thumb and a unanimous nine read very differently, and so
// do "3 of 4 found this not useful" and "1 of 9". Before feedback was per
// reader there was only ever one rating, so the prompt could only ever say
// "marked not useful" — and that line now has to carry the split or the next
// run treats a lone objection as a mandate.
func renderFeedbackTally(f models.FeedbackSummary) string {
	total := f.Likes + f.Dislikes
	if f.Rating == feedbackRatingDislike {
		if total <= 1 {
			return "marked not useful"
		}
		return fmt.Sprintf("marked not useful by %d of %d readers", f.Dislikes, total)
	}
	if total <= 1 {
		return "marked useful"
	}
	return fmt.Sprintf("marked useful by %d of %d readers", f.Likes, total)
}

// maxFeedbackCommentChars bounds the reasons carried for ONE finding.
//
// The vote counts are never dropped — they are the signal, and they cost a
// dozen characters. It is the free text that has to be bounded, because a
// finding now carries one comment per reader and the API lets each be long.
// Once a finding's reasons reach this much text the rest are left out: the
// prompt is being told why readers objected, and the first few distinct
// reasons say that as well as ten do.
const maxFeedbackCommentChars = 500

// feedbackReasonSep joins one finding's reasons.
const feedbackReasonSep = "; "

// maxFeedbackSummaries bounds how many rated findings reach the prompt, the
// way the insight and recommendation summaries beside it are bounded. Without
// it the block grows with the number of distinct target ids anyone has rated.
const maxFeedbackSummaries = 30

// The two ratings a reader can give a finding, as the API stores them.
// Duplicated as constants here rather than spelled inline: the agent reads the
// feedback collection directly and must not drift from the writer.
const (
	feedbackRatingLike    = "like"
	feedbackRatingDislike = "dislike"
)

// discoverSchemas loads the schemas map from the project's schema cache
// and returns it as-is. The cache is the single source of truth — there
// is no live-warehouse fallback, by design:
//   - The discovery API gates on schema_index_status == "ready", so the
//     cache is guaranteed to be populated by the time we run.
//   - Falling back to live re-discovery would issue ~one SELECT per
//     table (the legacy SchemaDiscovery path), which on a 1,400-table
//     warehouse takes ~50 minutes and is exactly what the
//     schema-retrieval feature replaces.
//
// A cache miss here means an invariant has been violated upstream
// (warehouse config changed without a re-index, the indexer wrote
// nothing, the cache was cleared) — surface it as a hard error so the
// user reaches for /reindex rather than silently waiting an hour.
// catalogRefsByDatasource assembles the catalog authority the schema provider
// filters hits against, keyed by owning datasource.
//
// On a single-datasource run that is this datasource's own refs. On a
// multi-datasource run the provider searches across every datasource, so it
// needs every datasource's refs — keyed, so a ref name shared between them
// cannot let one vouch for another.
func (o *Orchestrator) catalogRefsByDatasource(dc *datasourceContext) map[string][]string {
	if dc != nil && len(dc.catalogRefs) > 0 {
		return dc.catalogRefs
	}
	if len(o.catalogRefs) == 0 {
		return nil
	}
	return map[string][]string{normDatasourceID(o.warehouseID): o.catalogRefs}
}

// indexedCatalogRefs returns the items this datasource offers, or nil when it
// has no indexed catalog — which is what distinguishes "has no tables, by
// nature" from "was never indexed".
//
// Best-effort: a cache that cannot answer, or one that does not support
// catalogs at all, returns nil, which preserves the pre-existing re-index
// error for every source that had it before. Guessing "catalog" on a failed
// lookup would silently swallow a genuinely missing index.
func (o *Orchestrator) indexedCatalogRefs(ctx context.Context) []string {
	cc, ok := o.schemaCache.(CatalogCache)
	if !ok {
		return nil
	}
	refs, err := cc.FindCatalog(ctx, o.projectID, o.warehouseID, o.warehouseHash)
	if err != nil {
		applog.WithError(err).Debug("catalog cache lookup failed while checking for an indexed catalog")
		return nil
	}
	return refs
}

func (o *Orchestrator) discoverSchemas(ctx context.Context) (map[string]models.TableSchema, error) {
	if o.schemaCache == nil {
		return nil, fmt.Errorf("schema cache not wired into orchestrator (programmer error)")
	}
	if o.warehouseHash == "" {
		return nil, fmt.Errorf("warehouse hash not set on orchestrator (programmer error)")
	}
	schemas, err := o.schemaCache.Find(ctx, o.projectID, o.warehouseID, o.warehouseHash)
	if err != nil {
		return nil, fmt.Errorf("read schema cache: %w", err)
	}
	if len(schemas) == 0 {
		// A catalog source has no tables, so an empty table cache is its
		// normal state rather than evidence of a missing index. Reporting
		// "re-index required" for one would send the operator to re-run an
		// index that already succeeded, and would do it every time.
		if refs := o.indexedCatalogRefs(ctx); len(refs) > 0 {
			// Keep them: the schema provider built later filters catalog hits
			// against exactly this list, so discarding them here would let
			// discovery start and then return nothing from every search.
			o.catalogRefs = refs
			applog.WithFields(applog.Fields{
				"warehouse_id":  o.warehouseID,
				"catalog_items": len(refs),
			}).Info("Datasource has no tables but an indexed catalog; continuing with an empty table map")
			return map[string]models.TableSchema{}, nil
		}
		return nil, fmt.Errorf("schema cache is empty for this project — re-index required (POST /api/v1/projects/%s/reindex)", o.projectID)
	}
	applog.WithField("cached_tables", len(schemas)).Info("Loaded schemas from cache")

	// Run any registered cached-schema filters (e.g. discovery-scope)
	// so per-project allow / deny lists shrink the catalog the LLM
	// sees on this run. Filters are silent on no-op (zero filters
	// registered, or scope mode == none); when they shrink the set we
	// log before/after so an operator who set a scope can confirm it
	// took effect for this run without grepping.
	//
	// Sort the keys before invoking filters so input order is
	// deterministic across runs — Go map iteration is randomised, and
	// downstream filters (or their logs / metrics) shouldn't see a
	// different order each time the same set of tables flows through.
	keys := make([]string, 0, len(schemas))
	for k := range schemas {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	kept, ferr := agentplugin.ApplyCachedSchemaFilters(ctx, o.projectID, keys)
	if ferr != nil {
		return nil, fmt.Errorf("cached-schema filter: %w", ferr)
	}
	// Subset validation: a filter is allowed to shrink the input but
	// MUST NOT add tables we never had in the cache. Catching this
	// here prevents a misbehaving plugin from inventing a key that
	// looks the right shape but has no schema attached, which would
	// surface to the LLM as a "schema for X" prompt with no X in the
	// catalog.
	inputSet := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		inputSet[k] = struct{}{}
	}
	for _, k := range kept {
		if _, ok := inputSet[k]; !ok {
			return nil, fmt.Errorf("cached-schema filter returned %q which was not in the input set; filters may only shrink the catalog", k)
		}
	}
	if len(kept) != len(keys) {
		keptSet := make(map[string]struct{}, len(kept))
		for _, k := range kept {
			keptSet[k] = struct{}{}
		}
		filtered := make(map[string]models.TableSchema, len(kept))
		for k, v := range schemas {
			if _, ok := keptSet[k]; ok {
				filtered[k] = v
			}
		}
		applog.WithFields(applog.Fields{
			"before": len(keys),
			"after":  len(filtered),
		}).Info("Cached-schema filter applied")
		if len(filtered) == 0 {
			return nil, fmt.Errorf("cached-schema filter dropped every table for this project — review the discovery scope (POST /api/v1/projects/%s/discovery-scope) or set mode=none", o.projectID)
		}
		return filtered, nil
	}
	return schemas, nil
}

// countingStepIndexer wraps a RunStepIndex and bumps the run's
// analysis_step_index_upserts counter on every successful upsert.
// Lives next to the orchestrator because that is the only place the
// StatusReporter and RunStepIndex come together — the engine itself
// stays decoupled from telemetry plumbing.
type countingStepIndexer struct {
	inner    RunStepIndex
	reporter *StatusReporter
	ctx      context.Context
	// unusable, once set, makes this decorator refuse both operations.
	//
	// A pointer because the decorator is held by value: the engine captures
	// a copy at construction, and the orchestrator can only reach that copy
	// through shared state. Set when a resume could not drop the previous
	// attempt's collection — see rebuildStepIndexForResume.
	unusable *atomic.Bool
}

// errStepIndexUnusable is what both methods answer with once the index has
// been declared unusable for this attempt.
//
// An error rather than a silent no-op, because the engine already knows what
// to do with an index that errors, and both answers are the ones wanted here.
// A failing Nearest makes the step neither new nor repeated — unjudgeable —
// so the novelty rule cannot fire on evidence this attempt should not see. A
// failing Upsert feeds recordIndexOutcome, and an index that never keeps
// anything makes noveltyMeasurable false, which stands the rule down at the
// point the decision is made. Both roads lead to the same place: the run can
// only get longer, never shorter.
//
// Search is deliberately NOT stood down with them, and it is not an
// oversight. The analysis picker reaches the index directly, and a Search
// error makes it SKIP THE AREA — every area, which is a discovery with no
// insights at all. Far worse than what the stale points can do to it: hits
// are filtered against the run's own step list, so a phantom is dropped and
// the worst surviving case is a score computed from an older step that
// happened to carry the same number. Content always comes from the live step
// list, the keyword boost backs the ranking up, and a mis-ranked area still
// gets analysed.
var errStepIndexUnusable = errors.New("the per-run step index is unusable for this attempt: a previous attempt's points could not be dropped")

// Upsert delegates to the wrapped index; on success bumps the
// per-run upsert counter. Errors from the inner Upsert propagate
// untouched so the engine logs them.
func (c countingStepIndexer) Upsert(ctx context.Context, step models.ExplorationStep) error {
	if c.unusable != nil && c.unusable.Load() {
		return errStepIndexUnusable
	}
	if err := c.inner.Upsert(ctx, step); err != nil {
		return err
	}
	if c.reporter != nil {
		c.reporter.IncrementAnalysisCounter(c.ctx, "step_index_upserts", 1)
	}
	return nil
}

// Nearest delegates to the wrapped index. Forwarded explicitly because a
// decorator that omits a method of the interface it stands in for removes
// that capability from everything downstream — here, the novelty rule the
// cube stopping decision reads, which would silently fall back to the step
// floor with nothing to notice it.
func (c countingStepIndexer) Nearest(ctx context.Context, step models.ExplorationStep) (float64, bool, error) {
	if c.unusable != nil && c.unusable.Load() {
		return 0, false, errStepIndexUnusable
	}
	return c.inner.Nearest(ctx, step)
}

// stepsFromPickResult flattens PickResult.Picked back to plain
// ExplorationSteps so the renderer + the prompt counters can consume
// them without knowing about pick scores.
func stepsFromPickResult(pr *PickResult) []models.ExplorationStep {
	out := make([]models.ExplorationStep, 0, len(pr.Picked))
	for _, p := range pr.Picked {
		out = append(out, p.Step)
	}
	return out
}

// pickedToTelemetry serialises PickedStep for the analysis-log
// telemetry record. The dashboard's debug view surfaces it as a
// per-area "what fed the LLM" breakdown.
func pickedToTelemetry(picked []PickedStep) []models.SelectedStep {
	out := make([]models.SelectedStep, 0, len(picked))
	for _, p := range picked {
		out = append(out, models.SelectedStep{
			Step:   p.Step.Step,
			Score:  p.Score,
			Source: string(p.Source),
		})
	}
	return out
}

// droppedToTelemetry mirrors pickedToTelemetry for the dropped list.
func droppedToTelemetry(dropped []DroppedStep) []models.DroppedAnalysisStep {
	out := make([]models.DroppedAnalysisStep, 0, len(dropped))
	for _, d := range dropped {
		out = append(out, models.DroppedAnalysisStep{
			Step:   d.StepNumber,
			Score:  d.Score,
			Reason: string(d.Reason),
		})
	}
	return out
}

// cleanJSONResponse extracts the JSON a model response carries and makes its string
// literals legal (escapeControlCharsInStrings).
func cleanJSONResponse(response string) string {
	return escapeControlCharsInStrings(extractJSONText(response))
}

func extractJSONText(response string) string {
	response = strings.TrimSpace(response)

	// A response that already opens with JSON is the answer, and a fence later in it is
	// something the model is quoting -- an example of an empty envelope, a schema it is
	// referring to. Preferring the fence discarded the real answer and returned the
	// example, so the leading value wins whenever there is one.
	if strings.HasPrefix(response, "{") || strings.HasPrefix(response, "[") {
		return response
	}

	if idx := strings.Index(response, "```json"); idx >= 0 {
		start := idx + len("```json")
		if end := strings.Index(response[start:], "```"); end >= 0 {
			return strings.TrimSpace(response[start : start+end])
		}
	}

	if idx := strings.Index(response, "```"); idx >= 0 {
		start := idx + len("```")
		if nl := strings.Index(response[start:], "\n"); nl >= 0 {
			start += nl + 1
		}
		if end := strings.Index(response[start:], "```"); end >= 0 {
			return strings.TrimSpace(response[start : start+end])
		}
	}

	for i, c := range response {
		if c == '{' || c == '[' {
			return response[i:]
		}
	}

	return response
}

// --- Knowledge sources injection ---

// Top-K values per phase. Tuned based on prompt size:
//   - Exploration prompts already include schema + analysis areas → keep small.
//   - Analysis prompts add query results → moderate.
//   - Recommendation prompts often need broader business context → larger.
//
// These bound the providers that return a fixed handful of items — a few
// knowledge chunks, a few hints — and for those they are the right shape: the
// cost of one item is roughly known and a small count is what the prompt wants.
//
// They are no longer the only budget in play. A retrieval provider built to
// scale with the context window is sized by ContextProviderOpts.TokenBudget
// instead (see contextProviderBudget), because handing such a provider a
// top-N of 5 was the defect: it then competed for the same five slots as a
// provider that needs exactly five, and the long tail it exists to surface
// could never reach the prompt.
const (
	knowledgeTopKExploration     = 3
	knowledgeTopKAnalysis        = 5
	knowledgeTopKRecommendations = 8
	knowledgeMinScore            = 0.4
)

// defaultCorrelationLookupTimeout bounds one call to the correlation provider.
//
// Needed because the surrounding error handling degrades a failed read to
// "unread", and a provider that HANGS never fails: it would hold the run for
// the whole run context, which defaults to 24 hours and can be turned off
// entirely. A timeout is what turns a hang back into the failure the rest of
// this code already knows how to handle.
//
// Wider than the knowledge-retrieval budget next door because a provider may
// open its own store on first use, and a cold connect is the slowest call it
// will make. Env-overridable (Rule 2) for a deployment whose store is further
// away than that.
const defaultCorrelationLookupTimeout = 15 * time.Second

// correlationLookupTimeoutEnv overrides it, in seconds.
const correlationLookupTimeoutEnv = "DISCOVERY_CORRELATION_LOOKUP_TIMEOUT_SECONDS"

func correlationLookupTimeout() time.Duration {
	if v := goconfig.GetEnvAsInt(correlationLookupTimeoutEnv, 0); v > 0 {
		return time.Duration(v) * time.Second
	}
	return defaultCorrelationLookupTimeout
}

// correlationGuidance is what a run knows about reviewed correlation keys
// before it starts.
//
// Two fields rather than one slice, because "nothing came back" has two causes
// that must not be treated alike. Nobody having reviewed anything is a project
// to leave alone. A read that FAILED has established nothing of the sort — and
// treating it as the first would drop every recorded rejection for the length
// of a run, silently, which is the outcome this whole feature exists to stop.
type correlationGuidance struct {
	keys   []agentplugin.CorrelationKey
	unread bool
}

// offered reports whether this run gets the get_correlations action at all.
//
// A failed read still offers it: the store may answer the next time it is
// asked, and a per-pair call during the run is the only way to find out.
func (g correlationGuidance) offered() bool { return len(g.keys) > 0 || g.unread }

// curatedCorrelations reads what somebody has decided about correlating this
// run's datasources, for the routing contract to name.
//
// Once per run, over every datasource on it. The action re-reads per pair while
// the run is in flight, so this is not a cache — it is the answer to a
// different question: is there anything to tell the model about at all.
//
// A failure is a warning, never a stopped run: failing a discovery somebody
// launched because a decision store hiccuped would be the worse trade. It is
// reported as unread rather than as empty, so the contract says which.
func (o *Orchestrator) curatedCorrelations(ctx context.Context, dc *datasourceContext) correlationGuidance {
	ids := make([]string, 0, len(dc.descriptors))
	for _, d := range dc.descriptors {
		ids = append(ids, d.id)
	}
	readCtx, cancel := context.WithTimeout(ctx, correlationLookupTimeout())
	defer cancel()
	keys, err := agentplugin.Correlations(readCtx, agentplugin.CorrelationRequest{
		ProjectID:     o.projectID,
		DatasourceIDs: ids,
	})
	if err != nil {
		applog.WithError(err).Warn("multi-warehouse discovery: could not read the reviewed correlation keys; " +
			"the routing contract will say so and the agent can retry per pair")
		return correlationGuidance{unread: true}
	}
	return correlationGuidance{keys: keys}
}

// logCorrelationContract records what the run was told about reviewed keys.
//
// Without it, "the model ignored the contract" and "the contract was never
// rendered" look identical afterwards: the exploration prompt is not
// persisted, and the per-action counter only counts calls that happened. One
// line, at the moment the decision is made, is what makes the two
// distinguishable — and the whole feature rests on which of them it is.
func (o *Orchestrator) logCorrelationContract(dc *datasourceContext, guidance correlationGuidance) {
	applog.WithFields(applog.Fields{
		"offered":           correlatable(dc) && guidance.offered(),
		"routable":          len(dc.descriptors),
		"reviewed_keys":     len(guidance.keys),
		"usable_pairings":   len(usablePairings(guidance.keys)),
		"rejected_pairings": len(rejectedPairings(guidance.keys)),
		"decisions_unread":  guidance.unread,
	}).Info("multi-warehouse discovery: reviewed-correlation-key contract")
}

// correlationLookup is what serves the agent's get_correlations action.
//
// A closure over the project rather than the seam itself, so the exploration
// engine neither imports the plugin registry nor carries a project id.
//
// Wired exactly when the routing contract TAUGHT the action — a single
// datasource has nothing to correlate with, and a run whose project has no
// decisions was never offered it. One rule rather than two: the engine
// announces a budget for this action whenever the lookup is wired, so a run
// that is not offered the action must not be told what it may spend on it.
// Without that, every deployment with no provider at all — and every project
// that has curated nothing — would have its opening message changed to
// advertise an action that can only ever answer "nothing".
//
// A run whose decisions could not be READ is offered it, because that is the
// case where asking again is worth something.
//
// A model that invents the action anyway is answered "not available on this
// run", which is what it is.
func (o *Orchestrator) correlationLookup(dc *datasourceContext, guidance correlationGuidance) ai.CorrelationLookupFunc {
	if !correlatable(dc) || !guidance.offered() {
		return nil
	}
	projectID := o.projectID
	return func(ctx context.Context, a, b string) ([]agentplugin.CorrelationKey, error) {
		// Bounded for the same reason the startup read is: the engine reports a
		// failed lookup to the model and carries on, and a hang is the one
		// outcome it cannot report.
		lookupCtx, cancel := context.WithTimeout(ctx, correlationLookupTimeout())
		defer cancel()
		return agentplugin.Correlations(lookupCtx, agentplugin.CorrelationRequest{
			ProjectID:     projectID,
			DatasourceIDs: []string{a, b},
		})
	}
}

// webAction binds the build's web lookup to this run, or returns nil when the
// build has none or the project has not switched web tools on. Asked once,
// when the run starts, like the correlation lookup.
func (o *Orchestrator) webAction(ctx context.Context, fetch bool) ai.WebActionFunc {
	lookup := agentplugin.GetWebLookup()
	if lookup == nil || !lookup.Offered(ctx, o.projectID) {
		return nil
	}
	projectID, runID := o.projectID, o.runID
	return func(ctx context.Context, input string, observed []string) (string, []gomodels.WebSource, error) {
		req := agentplugin.WebRequest{ProjectID: projectID, RunID: runID, Input: input, Observed: observed}
		var resp agentplugin.WebResponse
		var err error
		if fetch {
			resp, err = lookup.Fetch(ctx, req)
		} else {
			resp, err = lookup.Search(ctx, req)
		}
		if err != nil {
			return "", nil, err
		}
		return resp.Text, resp.Sources, nil
	}
}

// injectKnowledgeSources walks every registered agentplugin context provider
// (knowledge sources today; column hints / area priority later) and prepends
// their concatenated markdown sections to the prompt.
//
// The hook is always called; with no providers loaded — or when every
// provider returns an empty section — the prompt is returned unchanged.
// Per-provider errors are logged but never returned: failure inside one
// provider must not abort discovery, and must not suppress sections from
// other providers.
//
// layer is which model's prompt this is. It decides the token budget the
// providers are offered, so it has to be the layer that will actually receive
// the prompt — the same reason the output budget is resolved per layer.
//
// excludeIDs are items THIS prompt already carries, and the caller has to say
// so rather than this function assuming: the base context reaches exploration,
// analysis and recommendations, but the clarifying-questions prompt is built
// without it, so excluding the base context's findings there would suppress
// relevant prior knowledge that the prompt does not in fact contain. Pass nil
// from a prompt that does not carry them.
func (o *Orchestrator) injectKnowledgeSources(ctx context.Context, prompt, query string, topK int, layer string, excludeIDs []string) string {
	if query == "" || topK <= 0 {
		return prompt
	}

	// Sized from what this layer's window still has free beside the prompt that
	// already exists, so a provider that can scale is not held to a top-N and
	// not allowed to overflow either.
	budget, headroom := o.contextProviderBudget(ctx, layer, prompt)

	// No room, or an operator who set the share to zero. Either way the answer
	// is the same and it is not "retrieve anyway": a provider that ignores the
	// budget would be injected into a prompt with nothing left to spend, which
	// is the overflow this sizing exists to prevent, and a share of zero is a
	// request to spend nothing on composed context rather than a request to
	// spend it unmeasured. Returning here also saves the retrieval round-trip
	// whose result could not be used.
	if budget <= 0 {
		applog.WithFields(applog.Fields{"project_id": o.projectID, "layer": layer}).
			Debug("No room for composed context in this prompt; skipping the context providers")
		return prompt
	}

	// Bounded so a slow retrieval cannot stall a phase. Generous enough for a
	// budget-sized one: this path degrades a timeout to "no section", so a
	// bound that is too tight does not slow the prompt down, it silently
	// empties it.
	retrieveCtx, cancel := context.WithTimeout(ctx, contextRetrievalTimeout())
	defer cancel()

	section := agentplugin.RenderSections(retrieveCtx, o.projectID, query, agentplugin.ContextProviderOpts{
		Limit:       topK,
		MinScore:    knowledgeMinScore,
		TokenBudget: &budget,
		// What this prompt already carries. A provider that can tell its items
		// apart spends its budget on the ones relevant to what is being
		// analysed now, instead of re-printing what the prompt states above it.
		ExcludeIDs: excludeIDs,
	}, func(name string, err error) {
		applog.WithFields(applog.Fields{
			"project_id":       o.projectID,
			"context_provider": name,
			"error":            err.Error(),
		}).Warn("Context provider failed; continuing without its section")
	})

	if section == "" {
		return prompt
	}

	// What came back, against what the prompt can actually afford. The budget
	// above is per provider and only binds the ones that honour it: the
	// knowledge-sources provider is bounded by its own top-N and returns
	// whatever those items are, which on a project with large source chunks is
	// more than the headroom. Measuring the composed sections is the only thing
	// that can catch that, and it is the last point at which anything can.
	//
	// Dropped whole rather than cut: a half-rendered knowledge chunk is worse
	// than none, because the model cannot tell it was truncated. This fires
	// only where the alternative is a prompt over its window.
	if cost := approxTokens(ctx, section); cost > headroom {
		applog.WithFields(applog.Fields{
			"project_id": o.projectID,
			"layer":      layer,
			"section":    cost,
			"headroom":   headroom,
		}).Warn("Composed context does not fit what is left of this prompt; dropping it")
		return prompt
	}

	// agentplugin.RenderSections appends a single trailing newline. Preserve
	// the historical "section + blank line + prompt" layout the orchestrator
	// produced before the registry refactor.
	return section + "\n" + prompt
}

// areaNamesCSV returns a comma-separated list of analysis area names for use
// in knowledge retrieval queries.
func (o *Orchestrator) areaNamesCSV(areas []AnalysisArea) string {
	names := make([]string, 0, len(areas))
	for _, a := range areas {
		names = append(names, a.Name)
	}
	return strings.Join(names, ", ")
}

// collectAreaKeywords flattens the keyword lists from every analysis area
// into one de-duplicated slice. Used by the schema-context builder for
// Level 0 hint tagging and Level 1 sparse-keyword re-rank.
func (o *Orchestrator) collectAreaKeywords(areas []AnalysisArea) []string {
	seen := make(map[string]struct{}, 4*len(areas))
	out := make([]string, 0, 4*len(areas))
	for _, a := range areas {
		for _, k := range a.Keywords {
			k = strings.TrimSpace(k)
			if k == "" {
				continue
			}
			if _, dup := seen[k]; dup {
				continue
			}
			seen[k] = struct{}{}
			out = append(out, k)
		}
	}
	return out
}

// recommendationsKnowledgeQuery builds the retrieval query string for the
// recommendations prompt by joining insight names. Capped at 200 chars to
// stay within typical embedding model input limits.
func (o *Orchestrator) recommendationsKnowledgeQuery(insights []models.Insight) string {
	if len(insights) == 0 {
		return ""
	}
	names := make([]string, 0, len(insights))
	for _, i := range insights {
		if i.Name != "" {
			names = append(names, i.Name)
		}
	}
	q := "recommendations for: " + strings.Join(names, ", ")
	if len(q) > 200 {
		q = q[:200]
	}
	return q
}

// figureWriter writes this run's numbers the way its output language does. Resolved from
// the same field as {{LANGUAGE}}, so the prose and the figure table cannot disagree about
// notation -- there is one writer and everything that prints a number goes through it.
func (o *Orchestrator) figureWriter() figureWriter {
	return newFigureWriter(o.language)
}
