package database

import (
	"context"
	"time"

	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// ProjectRepo abstracts project CRUD operations for handler unit testing.
// ProjectWriteOptions are the LLM-configuration concerns of a project write.
//
// They are options on the WRITE rather than properties of the project because
// each is about what this particular request may do, which the document
// cannot say.
type ProjectWriteOptions struct {
	// ExpectLLMConfigRevision, when set, makes the write apply only while the
	// stored llm_config_revision still equals it, and returns
	// ErrLLMConfigRevisionConflict otherwise. The handler compares the
	// revision too, against the document it read — but that alone leaves a
	// window one request wide in which two saves both pass and the second
	// silently replaces the first.
	ExpectLLMConfigRevision *int
	// AdvanceLLMConfigRevision increments the stored revision as part of the
	// write. Set when this request CHANGED the configuration, so that two
	// concurrent changes cannot publish different configurations under one
	// revision — which would make a stale pin acceptable.
	AdvanceLLMConfigRevision bool
	// Baseline is the project as the caller READ it, before merging the
	// request onto it. When set, the write carries only the fields this
	// request actually changed.
	//
	// This is what stops a write replaying its own stale copy of fields it
	// never touched. The update handler reads the project, merges a request
	// onto it and hands the whole struct back here — so without a baseline
	// every write is a whole-document write, and a rename made from a read
	// taken before someone else's save silently reverted it. That is one
	// hazard with as many entrances as there are fields and callers; scoping
	// the write to the diff closes all of them at once, and needs nothing
	// from the caller except the truth about what it read.
	//
	// Nil means the old behaviour: write the document whole. Kept for the
	// paths that legitimately own every field, such as a create.
	Baseline *models.Project
}

type ProjectRepo interface {
	Create(ctx context.Context, p *models.Project) error
	GetByID(ctx context.Context, id string) (*models.Project, error)
	List(ctx context.Context, limit, offset int) ([]*models.Project, error)
	Update(ctx context.Context, id string, p *models.Project) error
	// UpdateProjectWrite writes a project, with the revision options below
	// and against a BASELINE: the project as this request read it, before it
	// merged anything onto it.
	//
	// The baseline is what makes the write field-scoped. See
	// ProjectWriteOptions.Baseline.
	UpdateProjectWrite(ctx context.Context, id string, p *models.Project, opts ProjectWriteOptions) error
	Delete(ctx context.Context, id string) error
	// DeleteCascade removes the project AND all rows in its
	// project-scoped child collections + feedback by discovery_id.
	// Idempotent on missing/already-deleted projects. See
	// database.ProjectRepository.DeleteCascade for the full collection
	// list and ordering invariants.
	DeleteCascade(ctx context.Context, id string) error
	Count(ctx context.Context) (int, error)
	CountWithWarehouse(ctx context.Context) (int, error)
	// SetSchemaIndexStatus transitions the project's schema-indexing
	// lifecycle. See database.ProjectRepository.SetSchemaIndexStatus for
	// invariants (ready stamps updated_at, failed carries the error,
	// others clear it).
	SetSchemaIndexStatus(ctx context.Context, id, status, errMsg string) error
	// BeginReindex atomically locks a project into "indexing" for the re-index
	// cleanup, claiming any non-indexing status or a stale "indexing" row (older
	// than staleIndexingBefore) and refusing a fresh one — returning false when
	// another cleanup is in progress. See database.ProjectRepository.BeginReindex.
	BeginReindex(ctx context.Context, id string, staleIndexingBefore time.Time) (bool, error)
	// RequestForcedReindex marks the project's next index run as forced: it
	// must rebuild every datasource regardless of whether its structure has
	// changed. Called while /reindex holds the project in the cleanup lock, so
	// no worker can claim the run in between; cleared by the run's terminal
	// transition. See database.ProjectRepository.RequestForcedReindex.
	RequestForcedReindex(ctx context.Context, id string) error
}

// DiscoveryRepo abstracts discovery read operations for handler unit testing.
type DiscoveryRepo interface {
	GetByID(ctx context.Context, id string) (*models.DiscoveryResult, error)
	GetLatest(ctx context.Context, projectID string) (*models.DiscoveryResult, error)
	GetByDate(ctx context.Context, projectID string, date time.Time) (*models.DiscoveryResult, error)
	List(ctx context.Context, projectID string, limit int) ([]*models.DiscoveryResult, error)
	// HasResultForRun reports whether a discovery is stored for this run.
	//
	// Needed because a run's own discovery_id is not a reliable answer:
	// BeginResume clears it, so a run that saved a partial result and was
	// then resumed carries an empty pointer while the earlier discovery is
	// still stored against its run_id.
	HasResultForRun(ctx context.Context, runID string) (bool, error)
}

// RunRepo abstracts discovery run operations for handler unit testing.
type RunRepo interface {
	Create(ctx context.Context, projectID string, params models.RunParams) (string, error)
	// BeginResume atomically flips a failed run back to running for a new
	// attempt. Returns ErrNoResumableRun when the run was not in `failed`
	// — which is what the losing side of a double-clicked Resume sees.
	BeginResume(ctx context.Context, runID string) (*models.DiscoveryRun, error)
	// RequestPause stamps an operator's cooperative-stop request on a live
	// run and returns the updated document. Returns ErrNoPausableRun when the
	// run is not active, was discarded, has moved to another attempt, or
	// already has a pause pending that has not lapsed. The agent reads the
	// request at its next checkpointed seam and writes `paused` itself.
	RequestPause(ctx context.Context, runID string, attempt int, deadline time.Time) (*models.DiscoveryRun, error)
	GetByID(ctx context.Context, runID string) (*models.DiscoveryRun, error)
	GetLatestByProject(ctx context.Context, projectID string) (*models.DiscoveryRun, error)
	// Discard takes the attempt the caller read, so a resume racing the
	// decision makes the write match nothing rather than apply to an
	// attempt nobody evaluated.
	Discard(ctx context.Context, runID string, attempt int) error
	GetRunningByProject(ctx context.Context, projectID string) (*models.DiscoveryRun, error)
	// GetOtherRunningByProject answers "is another run active for this
	// project", excluding one. The resume path needs the exclusion: by the
	// time it re-checks, its own run is already `running`.
	GetOtherRunningByProject(ctx context.Context, projectID, excludeRunID string) (*models.DiscoveryRun, error)
	Fail(ctx context.Context, runID string, errMsg string) error
	// FailAttempt marks a run failed only if it is still on the given
	// attempt, and reports whether it applied. Used by the runner's
	// asynchronous OnFailure callback, which can outlive the attempt it
	// belongs to once a run can be resumed.
	FailAttempt(ctx context.Context, runID string, attempt int, errMsg string) (bool, error)
	Cancel(ctx context.Context, runID string) error
	SetPolicyReservationID(ctx context.Context, runID, reservationID string) error
	ListTerminalWithReservation(ctx context.Context, limit int) ([]*models.DiscoveryRun, error)
	ClearPolicyReservationID(ctx context.Context, runID string) error
	// ClearExplorationCheckpointMarker zeroes the field the dashboard reads
	// to offer Resume, for a failed run proven to have nothing to replay.
	ClearExplorationCheckpointMarker(ctx context.Context, runID string) error
	// StampReservationOwnerEndedAt preserves when the attempt holding the
	// run's reservation stopped, written once so later resumes cannot
	// overwrite it with their own time.
	StampReservationOwnerEndedAt(ctx context.Context, runID string, endedAt time.Time) error
	ListTerminalWithoutCompletionHook(ctx context.Context, limit int) ([]*models.DiscoveryRun, error)
	// MarkCompletionHooksFired stamps the hook marker, fenced on the
	// terminal status AND the attempt the caller selected — a resume between
	// the dispatcher's read and its mark would otherwise stamp an attempt
	// whose hooks never fired.
	MarkCompletionHooksFired(ctx context.Context, runID string, attempt int) error
}

// CheckpointRepo abstracts the exploration-checkpoint read / purge paths the
// discovery handlers use: whether a failed run has something to resume from,
// and discarding the rows when a run is cancelled. Backed by
// DiscoveryCheckpointRepository. Nil disables the resume endpoint (it then
// refuses with "no checkpoint"), which is what a build without the agent's
// checkpoint collection wants.
type CheckpointRepo interface {
	ResumeState(ctx context.Context, runID string) (prefixLen int, explorationComplete bool, err error)
	DeleteByRun(ctx context.Context, runID string) (int64, error)
}

// DebugLogRepo abstracts debug log read operations for handler unit testing.
type DebugLogRepo interface {
	ListByRun(ctx context.Context, runID string, since time.Time, limit int) ([]models.DebugLogEntry, error)
}

// DiscoveryLogRepo abstracts the per-step / per-area / per-result split-log
// read paths for handler unit testing. Backed by DiscoveryLogRepository.
type DiscoveryLogRepo interface {
	ListExplorationSteps(ctx context.Context, discoveryID string, limit int) ([]models.ExplorationStep, error)
	ListAnalysisSteps(ctx context.Context, discoveryID string) ([]models.AnalysisStep, error)
	ListValidationResults(ctx context.Context, discoveryID string) ([]models.ValidationLogEntry, error)
	GetRecommendationLog(ctx context.Context, discoveryID string) (*RecommendationLogEntry, error)
}

// RunStepRepo abstracts the per-step run-log read path for handler unit
// testing. Backed by RunStepRepository. The cursor (sinceID) is the
// last RunStepDoc.IDHex the caller has — empty for the first poll.
type RunStepRepo interface {
	ListByRun(ctx context.Context, runID, sinceID string, limit, attempt int) ([]RunStepDoc, error)
}

// FeedbackRepo abstracts feedback operations for handler unit testing.
//
// Every per-reader method takes the caller's id, because a rating belongs to
// its author and the author is part of the lookup key. The signatures took the
// author as a new ARGUMENT rather than an option precisely so the compiler
// enumerates every call site: a feedback read or write that forgot to say who
// is asking used to be the bug, not a compile error.
//
// The reads return models.TargetFeedback — the caller's own rating plus the
// totals — never the rows, so no caller can accidentally serve one reader's
// comment to another.
type FeedbackRepo interface {
	Upsert(ctx context.Context, fb *models.Feedback) (*models.TargetFeedback, error)
	ListByDiscovery(ctx context.Context, discoveryID, userID string) ([]*models.TargetFeedback, error)
	// ListRowsByDiscovery is the un-aggregated read, authors and comments
	// included. Only an admin-gated route may serve it — see the repository.
	ListRowsByDiscovery(ctx context.Context, discoveryID string) ([]*models.Feedback, error)
	DeleteMine(ctx context.Context, discoveryID, userID, targetType, targetID string) (*models.TargetFeedback, error)
	Delete(ctx context.Context, id string) error
}

// PricingRepo abstracts pricing operations for handler unit testing.
type PricingRepo interface {
	Get(ctx context.Context) (*models.Pricing, error)
	Save(ctx context.Context, pricing *models.Pricing) error
}

// InsightRepo abstracts insight operations for handler unit testing.
type InsightRepo interface {
	Create(ctx context.Context, insight *commonmodels.StandaloneInsight) error
	CreateMany(ctx context.Context, insights []*commonmodels.StandaloneInsight) error
	GetByID(ctx context.Context, id string) (*commonmodels.StandaloneInsight, error)
	ListByProject(ctx context.Context, projectID string, limit, offset int, sort string) ([]*commonmodels.StandaloneInsight, error)
	ListByDiscovery(ctx context.Context, discoveryID string) ([]*commonmodels.StandaloneInsight, error)
	CountByProject(ctx context.Context, projectID string) (int64, error)
	// The Filtered forms state what the three above leave implicit: marked
	// duplicates are excluded. Handlers that expose an opt-in call these.
	ListByProjectFiltered(ctx context.Context, projectID string, limit, offset int, sort string, f ListFilter) ([]*commonmodels.StandaloneInsight, error)
	ListByDiscoveryFiltered(ctx context.Context, discoveryID string, f ListFilter) ([]*commonmodels.StandaloneInsight, error)
	CountByProjectFiltered(ctx context.Context, projectID string, f ListFilter) (int64, error)
	UpdateEmbedding(ctx context.Context, id string, embeddingText, embeddingModel string) error
	UpdateDuplicate(ctx context.Context, id string, duplicateOf string, score float64) error
	GetLatestEmbeddingModel(ctx context.Context, projectID string) (string, error)
}

// RecommendationRepo abstracts recommendation operations for handler unit testing.
type RecommendationRepo interface {
	Create(ctx context.Context, rec *commonmodels.StandaloneRecommendation) error
	CreateMany(ctx context.Context, recs []*commonmodels.StandaloneRecommendation) error
	GetByID(ctx context.Context, id string) (*commonmodels.StandaloneRecommendation, error)
	ListByProject(ctx context.Context, projectID string, limit, offset int, sort string) ([]*commonmodels.StandaloneRecommendation, error)
	ListByDiscovery(ctx context.Context, discoveryID string) ([]*commonmodels.StandaloneRecommendation, error)
	CountByProject(ctx context.Context, projectID string) (int64, error)
	// The Filtered forms state what the three above leave implicit: marked
	// duplicates are excluded. Handlers that expose an opt-in call these.
	ListByProjectFiltered(ctx context.Context, projectID string, limit, offset int, sort string, f ListFilter) ([]*commonmodels.StandaloneRecommendation, error)
	ListByDiscoveryFiltered(ctx context.Context, discoveryID string, f ListFilter) ([]*commonmodels.StandaloneRecommendation, error)
	CountByProjectFiltered(ctx context.Context, projectID string, f ListFilter) (int64, error)
	UpdateEmbedding(ctx context.Context, id string, embeddingText, embeddingModel string) error
	UpdateDuplicate(ctx context.Context, id string, duplicateOf string, score float64) error
}

// SearchHistoryRepo abstracts search history operations.
type SearchHistoryRepo interface {
	Save(ctx context.Context, entry *commonmodels.SearchHistory) error
	ListByUser(ctx context.Context, userID string, limit int) ([]*commonmodels.SearchHistory, error)
	ListByProject(ctx context.Context, projectID string, limit int) ([]*commonmodels.SearchHistory, error)
}

// AskSessionRepo abstracts ask session (conversation) operations. Every lookup
// takes the owner alongside the project, so a conversation is reachable only by
// the person who started it; userID == "" skips the owner filter, for internal
// callers that have already established access (see sessionFilter).
type AskSessionRepo interface {
	Create(ctx context.Context, session *commonmodels.AskSession) error
	AppendMessage(ctx context.Context, projectID, userID, sessionID string, msg commonmodels.AskSessionMessage) error
	GetByID(ctx context.Context, projectID, userID, sessionID string) (*commonmodels.AskSession, error)
	ListByProject(ctx context.Context, projectID, userID string, limit int, seedType, seedID, surface string) ([]*commonmodels.AskSession, error)
	UpdateTitle(ctx context.Context, projectID, userID, sessionID, title string) error
	Delete(ctx context.Context, projectID, userID, sessionID string) error
}

// BookmarkListRepo abstracts bookmark list operations for handler unit testing.
type BookmarkListRepo interface {
	Create(ctx context.Context, list *models.BookmarkList) error
	GetByID(ctx context.Context, projectID, userID, listID string) (*models.BookmarkList, error)
	List(ctx context.Context, projectID, userID string) ([]*models.BookmarkList, error)
	Update(ctx context.Context, projectID, userID, listID string, patch UpdateFields) (*models.BookmarkList, error)
	Delete(ctx context.Context, projectID, userID, listID string) error
}

// BookmarkRepo abstracts bookmark operations for handler unit testing.
type BookmarkRepo interface {
	Add(ctx context.Context, bm *models.Bookmark) (*models.Bookmark, error)
	ListByList(ctx context.Context, listID string) ([]*models.Bookmark, error)
	Delete(ctx context.Context, projectID, userID, listID, bookmarkID string) error
	ListsContaining(ctx context.Context, projectID, userID, targetType, targetID string) ([]string, error)
}

// ReadMarkRepo abstracts read-state operations for handler unit testing.
type ReadMarkRepo interface {
	Upsert(ctx context.Context, mark *models.ReadMark) error
	Delete(ctx context.Context, projectID, userID, targetType, targetID string) error
	ListReadIDs(ctx context.Context, projectID, userID, targetType string) ([]string, error)
}

// SchemaIndexProgressRepo abstracts live schema-indexing progress operations.
// One document per project, upserted by (project_id). Reset at the start of
// each indexing run.
type SchemaIndexProgressRepo interface {
	Reset(ctx context.Context, projectID, runID string) error
	SetPhase(ctx context.Context, projectID, phase string) error
	UpdateTables(ctx context.Context, projectID string, total, done int) error
	IncrementDone(ctx context.Context, projectID string, delta int) error
	RecordError(ctx context.Context, projectID, msg string) error
	Get(ctx context.Context, projectID string) (*models.SchemaIndexProgress, error)
	Delete(ctx context.Context, projectID string) error
}

// SchemaIndexRunRepo abstracts the durable per-datasource run-history read
// path. Backed by SchemaIndexRunRepository; the agent is the writer.
type SchemaIndexRunRepo interface {
	List(ctx context.Context, projectID, datasourceID string, limit int) ([]models.SchemaIndexRun, error)
	LatestByDatasource(ctx context.Context, projectID string) ([]models.SchemaIndexRun, error)
}

// ValidationJobRepo abstracts the manual-validation queue + state
// machine for handler unit testing. Backed by ValidationJobRepository.
// Worker tests and integration tests bind against the concrete struct
// (see schemaindex.Worker for the analogous pattern); only HTTP
// handlers go through this interface so they can be mocked.
type ValidationJobRepo interface {
	Enqueue(ctx context.Context, job *models.ValidationJob) error
	GetByID(ctx context.Context, id string) (*models.ValidationJob, error)
	ListByDoc(ctx context.Context, discoveryID, docKind, docID string, limit int) ([]models.ValidationJob, error)
	Cancel(ctx context.Context, id string) error
	CountActiveByDoc(ctx context.Context, discoveryID, docKind, docID string) (int64, error)
}

// DomainPackRepo abstracts domain pack CRUD operations for handler unit testing.
type DomainPackRepo interface {
	Create(ctx context.Context, pack *models.DomainPack) error
	GetBySlug(ctx context.Context, slug string) (*models.DomainPack, error)
	GetByID(ctx context.Context, id string) (*models.DomainPack, error)
	List(ctx context.Context, publishedOnly bool) ([]*models.DomainPack, error)
	Update(ctx context.Context, slug string, pack *models.DomainPack, atRevision int, rev *models.PackRevision) error
	Delete(ctx context.Context, slug string) error
}

// Compile-time checks: concrete repos satisfy interfaces.
var (
	_ ProjectRepo             = (*ProjectRepository)(nil)
	_ DiscoveryRepo           = (*DiscoveryRepository)(nil)
	_ RunRepo                 = (*RunRepository)(nil)
	_ DiscoveryLogRepo        = (*DiscoveryLogRepository)(nil)
	_ RunStepRepo             = (*RunStepRepository)(nil)
	_ FeedbackRepo            = (*FeedbackRepository)(nil)
	_ PricingRepo             = (*PricingRepository)(nil)
	_ InsightRepo             = (*InsightRepository)(nil)
	_ RecommendationRepo      = (*RecommendationRepository)(nil)
	_ SearchHistoryRepo       = (*SearchHistoryRepository)(nil)
	_ AskSessionRepo          = (*AskSessionRepository)(nil)
	_ DomainPackRepo          = (*DomainPackRepository)(nil)
	_ BookmarkListRepo        = (*BookmarkListRepository)(nil)
	_ BookmarkRepo            = (*BookmarkRepository)(nil)
	_ ReadMarkRepo            = (*ReadMarkRepository)(nil)
	_ SchemaIndexProgressRepo = (*SchemaIndexProgressRepository)(nil)
	_ SchemaIndexRunRepo      = (*SchemaIndexRunRepository)(nil)
	_ ValidationJobRepo       = (*ValidationJobRepository)(nil)
)
