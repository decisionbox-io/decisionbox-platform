package server

import (
	"context"
	"net/http"
	"os"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	"github.com/decisionbox-io/decisionbox/libs/go-common/health"
	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	"github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/internal/askoverride"
	"github.com/decisionbox-io/decisionbox/services/api/internal/discoverytrigger"
	"github.com/decisionbox-io/decisionbox/services/api/internal/handler"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runhooks"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// New creates an HTTP server with all routes registered.
// Cleans up stale discovery runs from previous container lifecycle.
//
// A non-nil schemaCollectionDropper enables POST /projects/{id}/reindex
// to clear the per-project Qdrant collection before re-enqueuing. Pass
// nil when Qdrant is not configured; /reindex then relies on the
// worker's pre-run drop as the source of truth.
func New(db *database.DB, healthHandler *health.Handler, secretProvider secrets.Provider, authProvider auth.Provider, schemaCollectionDropper handler.CollectionDropper, indexCanceller handler.IndexCanceller, vectorStore ...vectorstore.Provider) http.Handler {
	return NewWithRouteGroups(db, healthHandler, secretProvider, authProvider, schemaCollectionDropper, indexCanceller, nil, nil, vectorStore...)
}

// NewWithRouteGroups is New with an explicit slice of additional route
// groups to mount on the authenticated mux. Groups are mounted after
// built-in routes so a group cannot shadow an existing API endpoint
// (the longest-match net/http rule keeps built-in routes preferred for
// the exact prefixes they own).
//
// The community Run() retrieves its groups from apiserver's registry and
// forwards them here; tests pass groups directly to avoid touching the
// global registry.
func NewWithRouteGroups(db *database.DB, healthHandler *health.Handler, secretProvider secrets.Provider, authProvider auth.Provider, schemaCollectionDropper handler.CollectionDropper, indexCanceller handler.IndexCanceller, validationCanceller handler.ValidationJobCanceller, routeGroups []RouteGroup, vectorStore ...vectorstore.Provider) http.Handler {
	var vs vectorstore.Provider
	if len(vectorStore) > 0 {
		vs = vectorStore[0]
	}
	mux := http.NewServeMux()

	// Repos
	projectRepo := database.NewProjectRepository(db)
	discoveryRepo := database.NewDiscoveryRepository(db)
	runRepo := database.NewRunRepository(db)
	debugLogRepo := database.NewDebugLogRepository(db)
	// Per-step / per-area / per-result repositories that back the
	// paginated split-log endpoints. The agent owns the writers; here
	// they're read-only.
	discoveryLogRepo := database.NewDiscoveryLogRepository(db)
	runStepRepo := database.NewRunStepRepository(db)
	// Read / purge side of the exploration checkpoints the agent writes:
	// whether a failed run has anything to resume from, and dropping the
	// rows when a run is cancelled.
	checkpointRepo := database.NewDiscoveryCheckpointRepository(db)
	feedbackRepo := database.NewFeedbackRepository(db)
	pricingRepo := database.NewPricingRepository(db)
	insightRepo := database.NewInsightRepository(db)
	recommendationRepo := database.NewRecommendationRepository(db)
	domainPackRepo := database.NewDomainPackRepository(db)
	bookmarkListRepo := database.NewBookmarkListRepository(db)
	bookmarkRepo := database.NewBookmarkRepository(db)
	readMarkRepo := database.NewReadMarkRepository(db)

	// Clean up stale runs from previous container lifecycle
	cleaned, err := runRepo.CleanupStaleRuns(context.Background())
	if err != nil {
		apilog.WithError(err).Warn("Failed to cleanup stale runs")
	} else if cleaned > 0 {
		apilog.WithField("count", cleaned).Info("Cleaned up stale discovery runs")
	}

	// Create agent runner (subprocess, docker, or K8s based on RUNNER_MODE env)
	runnerCfg := runner.LoadConfig()
	agentRunner, err := runner.New(runnerCfg)
	if err != nil {
		// An explicit non-subprocess mode that fails to initialise (e.g.
		// docker with an unreachable socket, or kubernetes outside a
		// cluster) must NOT silently downgrade to the in-process binary —
		// that runs the wrong isolation mode / wrong image. Only the
		// default (subprocess / empty) mode is safe to fall back to.
		if runnerCfg.Mode == "" || runnerCfg.Mode == "subprocess" {
			apilog.WithError(err).Error("Failed to create agent runner; falling back to subprocess")
			agentRunner = runner.NewSubprocessRunner()
		} else {
			apilog.WithFields(apilog.Fields{
				"runner_mode": runnerCfg.Mode, "error": err.Error(),
			}).Error("Failed to create agent runner for the configured RUNNER_MODE; refusing to silently downgrade to subprocess")
			os.Exit(1)
		}
	}

	// Policy-plugin reconciliation + post-completion confirmer only
	// run when a non-default Checker is registered. On self-hosted the
	// Noop drops every call, so the background Mongo queries would be
	// pure waste.
	if policy.HasRegisteredChecker() {
		startCounterReconciliation(projectRepo)
		startRunConfirmer(runRepo)
	}

	// Run completion hook dispatcher (plugin-hooks.md Hook 5). Only
	// spin up when at least one hook is registered — with zero hooks
	// the dispatcher would issue Mongo scans for no benefit. Plugins
	// register from init() which runs before New(), so checking here
	// captures every binary that links a hook in.
	if runhooks.HasRegistered() {
		startRunCompletionDispatcher(context.Background(), runRepo)
	}

	// Seed pricing from registered providers (if not yet in MongoDB)
	handler.SeedPricingFromProviders(context.Background(), pricingRepo)

	// Seed built-in domain packs (if not yet in MongoDB)
	handler.SeedBuiltInPacks(context.Background(), domainPackRepo)

	// Handlers
	providers := handler.NewProvidersHandlerWithProject(projectRepo, secretProvider)
	domains := handler.NewDomainsHandler(domainPackRepo)
	domainPacks := handler.NewDomainPacksHandler(domainPackRepo)
	projects := handler.NewProjectsHandler(projectRepo, domainPackRepo).
		WithDeleteCascadeDeps(schemaCollectionDropper, secretProvider, indexCanceller).
		WithRunSummaries(runRepo)
	discoveries := handler.NewDiscoveriesHandler(discoveryRepo, projectRepo, runRepo, debugLogRepo, discoveryLogRepo, runStepRepo, agentRunner).
		WithCheckpoints(checkpointRepo)
	// Expose the discovery-run trigger in-process so composed binaries
	// (e.g. the enterprise scheduler) can start a run through the exact
	// same path as POST /api/v1/projects/{id}/discover, reusing all
	// lifecycle/schema-index gating, run reservation, and policy checks.
	discoverytrigger.Register(discoveries.StartRun)
	feedback := handler.NewFeedbackHandler(feedbackRepo, discoveryRepo, projectRepo)
	pricing := handler.NewPricingHandler(pricingRepo)
	secretsHandler := handler.NewSecretsHandler(secretProvider, projectRepo)
	testConn := handler.NewTestConnectionHandler(projectRepo, agentRunner).
		WithCandidates(database.NewWarehouseCandidateRepository(db))
	insights := handler.NewInsightsHandler(insightRepo)
	recommendations := handler.NewRecommendationsHandler(recommendationRepo)
	lists := handler.NewListsHandler(bookmarkListRepo, bookmarkRepo, insightRepo, recommendationRepo, discoveryRepo)
	reads := handler.NewReadsHandler(readMarkRepo)
	searchHistoryRepo := database.NewSearchHistoryRepository(db)
	askSessionRepo := database.NewAskSessionRepository(db)
	search := handler.NewSearchHandler(projectRepo, insightRepo, recommendationRepo, searchHistoryRepo, askSessionRepo, secretProvider, vs)
	schemaIndexProgressRepo := database.NewSchemaIndexProgressRepository(db)
	schemaIndexLogRepo := database.NewSchemaIndexLogRepository(db)
	schemaIndexRunRepo := database.NewSchemaIndexRunRepository(db)
	schemaCacheRepo := database.NewSchemaCacheRepository(db)
	schemaIndex := handler.NewSchemaIndexHandler(projectRepo, schemaIndexProgressRepo, schemaCollectionDropper, schemaIndexLogRepo, indexCanceller, schemaCacheRepo, schemaIndexRunRepo)

	// Schema editor (Data Warehouse → advanced): browse/edit/delete indexed
	// tables + blurbs. It needs the concrete Qdrant point operations, which the
	// vectorstore.Provider interface doesn't expose — recover them from the
	// live provider via a type assertion (nil for a mock / no-vector build, so
	// the editor endpoints return 503 rather than panicking).
	schemaEditRepo := database.NewSchemaEditRepository(db)
	schemaVectors, _ := vs.(handler.SchemaVectorEditor)
	schemaEditor := handler.NewSchemaEditorHandler(projectRepo, schemaCacheRepo, schemaEditRepo, schemaVectors, secretProvider)
	// Live table listing so the discovery-scope picker is populated before the
	// first index exists (the schema cache is empty until then). Guarded so a
	// nil runner leaves the lister unset (avoids a typed-nil interface); the
	// picker then just shows indexed tables (its prior behaviour).
	if tableLister := handler.NewAgentTableLister(agentRunner); tableLister != nil {
		schemaIndex.SetTableLister(tableLister)
	}
	validationJobsRepo := database.NewValidationJobRepository(db)
	validationJobs := handler.NewValidationJobsHandler(validationJobsRepo, discoveryRepo, projectRepo)
	if validationCanceller != nil {
		validationJobs = validationJobs.WithCanceller(validationCanceller)
	}

	// RBAC helpers — wrap a handler with role-based access control.
	// With NoAuth (default), all requests get "admin" role — all routes pass.
	viewer := auth.RequireRole("viewer")
	member := auth.RequireRole("member")
	admin := auth.RequireRole("admin")

	// Permission gates for the routes that belong to a permission. With a
	// registered PermissionResolver the permission decides; without one, the
	// tier named here does, which is the tier each route had before. Routes
	// that belong to no permission keep the plain tier gates above.
	canView := auth.RequirePermission(auth.PermProjectView, "viewer")
	canAsk := auth.RequirePermission(auth.PermAskQuery, "viewer")
	canGiveFeedback := auth.RequirePermission(auth.PermFeedbackGive, "viewer")
	canCreateProject := auth.RequirePermission(auth.PermProjectCreate, "member")
	canEditProject := auth.RequirePermission(auth.PermProjectEdit, "member")
	canRunDiscovery := auth.RequirePermission(auth.PermDiscoveryRun, "member")
	canEditPlaybook := auth.RequirePermission(auth.PermPlaybookEdit, "member")
	canDeleteProject := auth.RequirePermission(auth.PermProjectDelete, "admin")
	canManageSettings := auth.RequirePermission(auth.PermSettingsManage, "admin")

	withRole := func(mw func(http.Handler) http.Handler, fn http.HandlerFunc) http.HandlerFunc {
		wrapped := mw(fn)
		return wrapped.ServeHTTP
	}

	// Health endpoints — no auth required (separate mux for K8s probes)
	healthMux := http.NewServeMux()
	if healthHandler != nil {
		healthMux.HandleFunc("GET /health", healthHandler.LivenessHandler())
		healthMux.HandleFunc("GET /health/ready", healthHandler.ReadinessHandler())
		healthMux.HandleFunc("GET /api/v1/health", healthHandler.ReadinessHandler())
	} else {
		healthMux.HandleFunc("GET /api/v1/health", handler.HealthCheck)
	}

	// Authenticated principal — any authenticated user can ask "who am I".
	// Any auth backend works identically: the middleware writes the
	// principal into the request context, this handler reads it back.
	mux.HandleFunc("GET /api/v1/me", withRole(viewer, handler.Me))

	// System inventory — component + worker versions (viewer). Built
	// from the systeminfo registry; the handler holds no component list.
	mux.HandleFunc("GET /api/v1/system", withRole(viewer, handler.SystemInfo))

	// Deployment capability flags for the dashboard (viewer). Currently
	// carries ai_config_managed so the UI hides AI-config surfaces when
	// inference is routed through a managed gateway.
	mux.HandleFunc("GET /api/v1/config", withRole(viewer, handler.AppConfig))

	// The confidence engine's calibration, per engine version (viewer).
	// Serves the one line a scored document cannot carry itself — which
	// cutoff its score crossed — so the dashboard holds no copy of the
	// cutoffs and a document scored by an earlier version is explained with
	// the numbers that actually scored it.
	mux.HandleFunc("GET /api/v1/scoring/engines", withRole(viewer, handler.ScoringEngines))

	// Providers — viewer
	mux.HandleFunc("GET /api/v1/providers/llm", withRole(viewer, providers.ListLLMProviders))
	mux.HandleFunc("POST /api/v1/providers/llm/{id}/models/live", withRole(viewer, providers.ListLiveLLMModels))
	mux.HandleFunc("POST /api/v1/projects/{id}/providers/llm/models/live", withRole(canView, providers.ListLiveLLMModelsForProject))
	mux.HandleFunc("GET /api/v1/projects/{id}/llm/extended-models", withRole(canView, providers.ListExtendedLLMModels))
	// The layer vocabulary as data (per-layer models, #407), so the dashboard
	// holds no copy of the list and a layer added server-side shows up in the
	// UI without a front-end release.
	mux.HandleFunc("GET /api/v1/llm/layers", withRole(viewer, providers.ListLLMLayers))
	mux.HandleFunc("GET /api/v1/providers/warehouse", withRole(viewer, providers.ListWarehouseProviders))
	mux.HandleFunc("GET /api/v1/providers/embedding", withRole(viewer, providers.ListEmbeddingProviders))
	mux.HandleFunc("POST /api/v1/providers/embedding/{id}/models/live", withRole(viewer, providers.ListLiveEmbeddingModels))
	mux.HandleFunc("POST /api/v1/projects/{id}/providers/embedding/models/live", withRole(canView, providers.ListLiveEmbeddingModelsForProject))

	// Domain packs — viewer for read, admin for write
	mux.HandleFunc("GET /api/v1/domain-packs", withRole(viewer, domainPacks.List))
	mux.HandleFunc("GET /api/v1/domain-packs/{slug}/export", withRole(viewer, domainPacks.Export))
	mux.HandleFunc("GET /api/v1/domain-packs/{slug}", withRole(viewer, domainPacks.Get))
	mux.HandleFunc("POST /api/v1/domain-packs/import", withRole(canManageSettings, domainPacks.Import))
	mux.HandleFunc("POST /api/v1/domain-packs", withRole(canManageSettings, domainPacks.Create))
	mux.HandleFunc("PUT /api/v1/domain-packs/{slug}", withRole(canManageSettings, domainPacks.Update))
	mux.HandleFunc("DELETE /api/v1/domain-packs/{slug}", withRole(canManageSettings, domainPacks.Delete))

	// Domains — viewer (backward-compatible endpoints for project creation flow)
	mux.HandleFunc("GET /api/v1/domains", withRole(viewer, domains.ListDomains))
	mux.HandleFunc("GET /api/v1/domains/{domain}/categories", withRole(viewer, domains.ListCategories))
	mux.HandleFunc("GET /api/v1/domains/{domain}/categories/{category}/schema", withRole(viewer, domains.GetProfileSchema))
	mux.HandleFunc("GET /api/v1/domains/{domain}/categories/{category}/areas", withRole(viewer, domains.GetAnalysisAreas))

	// Projects — viewer for read, member for write, admin for delete
	mux.HandleFunc("POST /api/v1/projects", withRole(canCreateProject, projects.Create))
	mux.HandleFunc("GET /api/v1/projects", withRole(canView, projects.List))
	mux.HandleFunc("GET /api/v1/projects/{id}", withRole(canView, projects.Get))
	// The per-layer LLM configuration for the settings page, seeded from the
	// legacy fields when the project has never been configured. Separate from
	// GET /projects/{id} so a client that round-trips the project document
	// into a PUT cannot silently configure it and skip the review the
	// configuration gate exists to force.
	mux.HandleFunc("GET /api/v1/projects/{id}/llm/config", withRole(canView, projects.GetProjectLLMConfig))
	mux.HandleFunc("PUT /api/v1/projects/{id}", withRole(canEditProject, projects.Update))
	mux.HandleFunc("DELETE /api/v1/projects/{id}", withRole(canDeleteProject, projects.Delete))

	// Schema-index lifecycle — viewer for status, member for retry/reindex
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-index/status", withRole(canView, schemaIndex.GetStatus))
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-index/runs", withRole(canView, schemaIndex.ListRuns))
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-index/logs", withRole(canView, schemaIndex.ListLogs))
	mux.HandleFunc("POST /api/v1/projects/{id}/schema-index/retry", withRole(canEditProject, schemaIndex.Retry))
	mux.HandleFunc("POST /api/v1/projects/{id}/schema-index/cancel", withRole(canEditProject, schemaIndex.Cancel))
	mux.HandleFunc("POST /api/v1/projects/{id}/schema-index/invalidate-cache", withRole(canEditProject, schemaIndex.InvalidateCache))
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-index/cache-info", withRole(canView, schemaIndex.GetCacheInfo))
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-cache/tables", withRole(canView, schemaIndex.ListCachedTables))
	mux.HandleFunc("POST /api/v1/projects/{id}/reindex", withRole(canEditProject, schemaIndex.Reindex))

	// Schema editor — viewer for read (browse tables + audit trail), member for
	// edit/delete (blurb rewrites, column/table removals). Manual edits are
	// ephemeral (wiped by the next re-index) but recorded in the audit trail.
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-editor/tables", withRole(canView, schemaEditor.ListTables))
	mux.HandleFunc("PUT /api/v1/projects/{id}/schema-editor/tables", withRole(canEditProject, schemaEditor.UpdateTable))
	mux.HandleFunc("DELETE /api/v1/projects/{id}/schema-editor/tables", withRole(canEditProject, schemaEditor.DeleteTable))
	mux.HandleFunc("GET /api/v1/projects/{id}/schema-editor/edits", withRole(canView, schemaEditor.ListEdits))

	// Prompts — viewer for read, member for write
	mux.HandleFunc("GET /api/v1/projects/{id}/prompts", withRole(canView, handler.GetPrompts(projectRepo, domainPackRepo)))
	mux.HandleFunc("PUT /api/v1/projects/{id}/prompts", withRole(canEditPlaybook, handler.UpdatePrompts(projectRepo)))

	// Discoveries — member for trigger, viewer for read
	mux.HandleFunc("POST /api/v1/projects/{id}/discover", withRole(canRunDiscovery, discoveries.TriggerDiscovery))
	mux.HandleFunc("GET /api/v1/projects/{id}/discoveries", withRole(canView, discoveries.List))
	mux.HandleFunc("GET /api/v1/projects/{id}/discoveries/latest", withRole(canView, discoveries.GetLatest))
	mux.HandleFunc("GET /api/v1/projects/{id}/discoveries/{date}", withRole(canView, discoveries.GetByDate))
	mux.HandleFunc("GET /api/v1/projects/{id}/status", withRole(canView, discoveries.GetStatus))

	// Single discovery by ID
	mux.HandleFunc("GET /api/v1/discoveries/{id}", withRole(canView, discoveries.GetDiscoveryByID))

	// Runs — viewer for read, admin for cancel
	mux.HandleFunc("GET /api/v1/runs/{runId}", withRole(canView, discoveries.GetRun))
	mux.HandleFunc("GET /api/v1/runs/{runId}/debug-logs", withRole(canView, discoveries.GetDebugLogs))
	mux.HandleFunc("GET /api/v1/runs/{runId}/steps", withRole(canView, discoveries.ListRunSteps))
	mux.HandleFunc("GET /api/v1/discoveries/{id}/exploration-steps", withRole(canView, discoveries.ListExplorationSteps))
	mux.HandleFunc("GET /api/v1/discoveries/{id}/analysis-steps", withRole(canView, discoveries.ListAnalysisSteps))
	mux.HandleFunc("GET /api/v1/discoveries/{id}/validation-results", withRole(canView, discoveries.ListValidationResults))
	mux.HandleFunc("GET /api/v1/discoveries/{id}/recommendation-log", withRole(canView, discoveries.GetRecommendationLog))
	// member, matching POST .../discover: resume starts work rather than
	// destroying it. Cancel stays admin.
	mux.HandleFunc("POST /api/v1/runs/{runId}/resume", withRole(canRunDiscovery, discoveries.ResumeRun))
	// member as well, and for the sharper half of the same reason: pause
	// PRESERVES work. It is the non-destructive stop — the run keeps its
	// checkpoints and can be resumed — so gating it behind admin while cancel
	// is also admin would leave a member with no way to stop a run except the
	// one that throws it away.
	mux.HandleFunc("POST /api/v1/runs/{runId}/pause", withRole(canRunDiscovery, discoveries.PauseRun))
	mux.HandleFunc("DELETE /api/v1/runs/{runId}", withRole(admin, discoveries.CancelRun))
	// admin, matching cancel: discard throws away the checkpoints an operator
	// could still have resumed from, and nothing undoes it.
	mux.HandleFunc("POST /api/v1/runs/{runId}/discard", withRole(admin, discoveries.DiscardRun))

	// Manual validation — enqueue / cancel / list.
	// member role for enqueue + cancel (write-side); viewer for list.
	mux.HandleFunc("POST /api/v1/discoveries/{did}/insights/{iid}/validate", withRole(canRunDiscovery, validationJobs.ValidateInsight))
	mux.HandleFunc("POST /api/v1/discoveries/{did}/recommendations/{rid}/validate", withRole(canRunDiscovery, validationJobs.ValidateRecommendation))
	mux.HandleFunc("POST /api/v1/validation-jobs/{jid}/cancel", withRole(canRunDiscovery, validationJobs.Cancel))
	mux.HandleFunc("GET /api/v1/discoveries/{did}/validation-jobs", withRole(canView, validationJobs.ListByDoc))

	// Feedback — viewer throughout, except deleting someone ELSE's rating.
	//
	// A rating is the reader's own opinion of a finding, not project
	// configuration, and the handler keys every write on the caller — so the
	// tier gate only has to admit someone who could own a rating. Submit used
	// to be member, which collected the signal from the smallest group and
	// left out the business readers it exists to hear from; most of them can
	// only ever be viewers.
	//
	// Withdraw is addressed by TARGET, not by row id, and deletes by a key
	// that carries the author — so a viewer cannot reach anyone else's.
	// DELETE /feedback/{id} stays admin: that is the one that CAN.
	mux.HandleFunc("POST /api/v1/discoveries/{runId}/feedback", withRole(canGiveFeedback, feedback.Submit))
	mux.HandleFunc("GET /api/v1/discoveries/{runId}/feedback", withRole(canView, feedback.List))
	mux.HandleFunc("DELETE /api/v1/discoveries/{runId}/feedback", withRole(canGiveFeedback, feedback.Withdraw))
	// The un-aggregated read, admin-only: it names every reader and carries
	// their free text, and it is how an admin learns the id of the row the
	// delete below addresses.
	mux.HandleFunc("GET /api/v1/discoveries/{runId}/feedback/records", withRole(admin, feedback.ListRecords))
	mux.HandleFunc("DELETE /api/v1/feedback/{id}", withRole(admin, feedback.Delete))

	// Search — viewer
	mux.HandleFunc("POST /api/v1/projects/{id}/search", withRole(canView, search.Search))
	mux.HandleFunc("POST /api/v1/search", withRole(canView, search.CrossProjectSearch))
	// /ask defers to a registered override (e.g. an agentic plugin) when
	// one is set; otherwise the community RAG handler runs. The override
	// slot is read at request time so plugins can register at any point
	// during startup, including from init() before Run() builds the mux.
	mux.HandleFunc("POST /api/v1/projects/{id}/ask", withRole(canAsk, askWithOverride(search.Ask)))
	mux.HandleFunc("GET /api/v1/projects/{id}/ask/sessions", withRole(canAsk, search.ListAskSessions))
	mux.HandleFunc("GET /api/v1/projects/{id}/ask/sessions/{sessionId}", withRole(canAsk, search.GetAskSession))
	// Viewer, not admin: the handler deletes by a key that carries the owner, so
	// the tier gate only has to admit someone who could own a conversation. It
	// used to be admin, which meant an admin could throw away anyone's
	// conversation while its owner could not throw away their own.
	// Rename, like delete: viewer at the route so a user who can only be a
	// viewer can still manage their own conversation. The handler scopes on
	// the (project, owner, id) key, so a viewer cannot touch anyone else's.
	mux.HandleFunc("PATCH /api/v1/projects/{id}/ask/sessions/{sessionId}", withRole(canAsk, search.RenameAskSession))
	mux.HandleFunc("DELETE /api/v1/projects/{id}/ask/sessions/{sessionId}", withRole(canAsk, search.DeleteAskSession))
	mux.HandleFunc("GET /api/v1/projects/{id}/search/history", withRole(canView, search.ListHistory))

	// Insights & Recommendations — viewer
	mux.HandleFunc("GET /api/v1/projects/{id}/insights", withRole(canView, insights.List))
	mux.HandleFunc("GET /api/v1/projects/{id}/insights/{insightId}", withRole(canView, insights.Get))
	mux.HandleFunc("GET /api/v1/projects/{id}/recommendations", withRole(canView, recommendations.List))
	mux.HandleFunc("GET /api/v1/projects/{id}/recommendations/{recId}", withRole(canView, recommendations.Get))

	// Bookmark lists — viewer for read, member for write
	mux.HandleFunc("POST /api/v1/projects/{id}/lists", withRole(member, lists.Create))
	mux.HandleFunc("GET /api/v1/projects/{id}/lists", withRole(canView, lists.List))
	mux.HandleFunc("GET /api/v1/projects/{id}/lists/{listId}", withRole(canView, lists.Get))
	mux.HandleFunc("PATCH /api/v1/projects/{id}/lists/{listId}", withRole(member, lists.Update))
	mux.HandleFunc("DELETE /api/v1/projects/{id}/lists/{listId}", withRole(member, lists.Delete))
	mux.HandleFunc("POST /api/v1/projects/{id}/lists/{listId}/items", withRole(member, lists.AddBookmark))
	mux.HandleFunc("DELETE /api/v1/projects/{id}/lists/{listId}/items/{bookmarkId}", withRole(member, lists.RemoveBookmark))
	mux.HandleFunc("GET /api/v1/projects/{id}/bookmarks", withRole(canView, lists.ListsContaining))

	// Read marks — viewer throughout, for the same reason as feedback above:
	// a read mark is the reader's own place in a list, and the repository keys
	// every write on (project, caller, target), so a viewer admitted here can
	// only ever mark its OWN. Marking something read is also the same kind of
	// act as rating it — both are the reader reacting to a finding — so
	// gating one at member while the other sits at viewer would be arbitrary.
	mux.HandleFunc("POST /api/v1/projects/{id}/reads", withRole(canView, reads.MarkRead))
	mux.HandleFunc("DELETE /api/v1/projects/{id}/reads", withRole(canView, reads.MarkUnread))
	mux.HandleFunc("GET /api/v1/projects/{id}/reads", withRole(canView, reads.ListReadIDs))

	// Pricing — viewer for read, admin for update
	mux.HandleFunc("GET /api/v1/pricing", withRole(viewer, pricing.Get))
	mux.HandleFunc("PUT /api/v1/pricing", withRole(canManageSettings, pricing.Update))

	// Connection testing — admin
	mux.HandleFunc("POST /api/v1/projects/{id}/test/warehouse", withRole(canManageSettings, testConn.TestWarehouse))
	mux.HandleFunc("POST /api/v1/projects/{id}/warehouse/schemas", withRole(canManageSettings, testConn.ListWarehouseSchemas))
	mux.HandleFunc("POST /api/v1/projects/{id}/test/llm", withRole(canManageSettings, testConn.TestLLM))
	mux.HandleFunc("POST /api/v1/projects/{id}/test/embedding", withRole(canManageSettings, testConn.TestEmbedding))
	mux.HandleFunc("POST /api/v1/projects/{id}/test/blurb-llm", withRole(canManageSettings, testConn.TestBlurbLLM))

	// Secrets — admin
	if secretProvider != nil {
		mux.HandleFunc("PUT /api/v1/projects/{id}/secrets/{key}", withRole(canManageSettings, secretsHandler.Set))
		mux.HandleFunc("GET /api/v1/projects/{id}/secrets", withRole(canManageSettings, secretsHandler.List))
	}

	// Plugin route groups: mounted on the same auth chain as built-in
	// routes. Each group's handler sees the FULL URL including its
	// prefix. Duplicate prefixes panic — caught at boot rather than
	// first request.
	mountRouteGroups(mux, routeGroups)

	// Combine: health + discovery (no auth) + app (with auth + RBAC)
	root := http.NewServeMux()
	root.Handle("/health", healthMux)
	root.Handle("/health/", healthMux)
	root.Handle("/api/v1/health", healthMux)
	// Client discovery: unauthenticated, mounted on root BEFORE the
	// auth-wrapped catch-all so a client can read the deployment's API
	// version, feature set and auth mode before it has credentials.
	//
	// Mounted via an exact-path sub-mux (like healthMux) rather than
	// straight onto root, so the path is fully owned for every method: GET
	// is served, and any other method gets a 405 from the sub-mux instead
	// of falling through "/" into the auth chain — where an unauthenticated
	// POST would answer 401 and tell a client the endpoint needs a login it
	// does not need.
	discoveryMux := http.NewServeMux()
	discoveryMux.HandleFunc("GET /.well-known/decisionbox", handler.WellKnown)
	root.Handle("/.well-known/decisionbox", discoveryMux)
	// Advanced-RBAC (#321) middleware chain, applied after the auth provider
	// attaches the principal:
	//   1. ResolvePermissionsMiddleware — resolve roles → permissions + append
	//      a custom role's built-in-equivalent tier (no-op on community).
	//   2. ProjectACLMiddleware — enforce the role-based project ACL over the
	//      whole /api/v1/projects/{id}/… subtree in one place (404 on denial).
	// Both are exported from go-common/auth so the global-middleware plugins
	// (knowledge sources, executive summaries) apply the same enforcement.
	projectACL := auth.ProjectACLMiddleware("/api/v1/projects/", func(ctx context.Context, id string) (string, []string, bool, error) {
		p, err := projectRepo.GetByID(ctx, id)
		if err != nil {
			return "", nil, false, err
		}
		if p == nil {
			return "", nil, false, nil
		}
		return p.OrgID, p.AllowedRoles, true, nil
	})
	root.Handle("/", authProvider.Middleware()(auth.ResolvePermissionsMiddleware()(projectACL(mux))))

	// Middleware chain: CORS → Logging → Auth → Resolve permissions → Project ACL → RBAC → Router
	return corsMiddleware(handler.LoggingMiddleware(root))
}

// counterReconcileInterval is how often the reconciliation goroutine
// counts projects + data sources and reports them to the policy
// Checker. Five minutes is comfortably longer than any reserve/confirm
// round-trip, so steady-state drift is bounded by one tick.
const counterReconcileInterval = 5 * time.Minute

// startCounterReconciliation launches a goroutine that periodically
// counts the tenant's persistent resources and forwards them to the
// registered policy Checker for reconciliation. Does nothing visible
// on self-hosted because the Noop Checker drops the call.
//
// Shutdown: the goroutine runs on context.Background() for the
// process lifetime. The community API exits by SIGTERM / SIGINT which
// terminates the whole process — no graceful-shutdown path is
// wired because there is no in-flight state worth preserving (the
// next process's startup tick re-reports ground truth). If finer-
// grained shutdown becomes necessary, thread a shared context from
// apiserver.Run() through this function.
func startCounterReconciliation(projectRepo database.ProjectRepo) {
	go func() {
		ctx := context.Background()
		ticker := time.NewTicker(counterReconcileInterval)
		defer ticker.Stop()
		// Fire once on startup so the counter is warm before the first tick.
		reconcileOnce(ctx, projectRepo)
		for range ticker.C {
			reconcileOnce(ctx, projectRepo)
		}
	}()
}

func reconcileOnce(ctx context.Context, projectRepo database.ProjectRepo) {
	projects, err := projectRepo.Count(ctx)
	if err != nil {
		apilog.WithError(err).Warn("counter reconciliation: project count failed")
		return
	}
	dataSources, err := projectRepo.CountWithWarehouse(ctx)
	if err != nil {
		apilog.WithError(err).Warn("counter reconciliation: data-source count failed")
		return
	}
	policy.GetChecker().SyncCounters(ctx, "", policy.CounterSnapshot{
		ProjectsCurrent:    projects,
		DataSourcesCurrent: dataSources,
	})
}

// runConfirmerInterval is how often the confirmer scans for terminal
// runs carrying a reservation. A short tick keeps the concurrent-runs
// counter accurate between a run completing and the cap freeing up
// on the dashboard; the sweeper TTL (minutes) is the slower backstop.
const runConfirmerInterval = 15 * time.Second

func startRunConfirmer(runRepo database.RunRepo) {
	go func() {
		ctx := context.Background()
		ticker := time.NewTicker(runConfirmerInterval)
		defer ticker.Stop()
		confirmTerminalRuns(ctx, runRepo)
		for range ticker.C {
			confirmTerminalRuns(ctx, runRepo)
		}
	}()
}

// policyStatusFromDB maps a DiscoveryRun.Status ("completed", "failed",
// "cancelled") to the policy.RunOutcome vocabulary ("success",
// "failure", "cancelled") used by the handler-side confirm paths, so
// the control plane receives a consistent value regardless of which
// code path closed the reservation.
func policyStatusFromDB(dbStatus string) string {
	switch dbStatus {
	case "completed":
		return "success"
	case "failed":
		return "failure"
	case "cancelled":
		return "cancelled"
	default:
		return dbStatus
	}
}

// reservationOutcomeFor is the outcome to close a run's lingering plan
// reservation with.
//
// Normally that is the run's own terminal outcome. It is NOT when the run has
// been resumed, and the invariant that makes this knowable is that a resume
// opens no reservation of its own — so a reservation still sitting on a run
// past its first attempt can only belong to an EARLIER attempt, the one the
// resume superseded.
//
// Deriving the outcome from the run document in that case misattributes it:
// the resumed attempt succeeds, and the dead attempt's reservation is closed
// as a success it had nothing to do with. The resume path confirms this
// itself and only leaves the id behind when that confirm failed, so this is
// the retry — and a retry that reported the wrong outcome would be worse
// than the failure it is recovering from.
func reservationOutcomeFor(run *models.DiscoveryRun) policy.RunOutcome {
	if run.ReservationBelongsToASupersededAttempt() {
		return policy.RunOutcome{
			Status: "failure",
			Error:  models.SupersededByResumeReason,
			// The moment the attempt was superseded is the closest thing to
			// its end time; it never wrote one of its own. Shared with the
			// cancel handler, which closes the same kind of reservation.
			EndedAt: run.ReservationOwnerEndedAt(),
		}
	}

	outcome := policy.RunOutcome{Status: policyStatusFromDB(run.Status)}
	if run.CompletedAt != nil {
		outcome.EndedAt = *run.CompletedAt
	}
	if run.Error != "" {
		outcome.Error = run.Error
	}
	return outcome
}

func confirmTerminalRuns(ctx context.Context, runRepo database.RunRepo) {
	runs, err := runRepo.ListTerminalWithReservation(ctx, 50)
	if err != nil {
		apilog.WithError(err).Warn("run confirmer: list terminal runs failed")
		return
	}
	if len(runs) == 0 {
		return
	}
	checker := policy.GetChecker()
	for _, run := range runs {
		outcome := reservationOutcomeFor(run)
		if err := checker.ConfirmDiscoveryRunEnded(ctx, run.PolicyReservationID, outcome); err != nil {
			apilog.WithFields(apilog.Fields{"run_id": run.ID, "error": err.Error()}).
				Warn("run confirmer: policy confirm failed; will retry on next tick")
			continue
		}
		if err := runRepo.ClearPolicyReservationID(ctx, run.ID); err != nil {
			apilog.WithFields(apilog.Fields{"run_id": run.ID, "error": err.Error()}).
				Warn("run confirmer: clearing reservation id failed; may double-confirm on next tick")
		}
	}
}

// askWithOverride routes Ask requests to a registered override handler
// when one is installed (apiserver.RegisterAskOverride). With no override
// the community fallback runs unchanged.
//
// The override slot is read on every request so plugins can register at
// any point during startup, not just before the mux is built.
func askWithOverride(fallback http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h, ok := askoverride.Get(); ok {
			h.ServeHTTP(w, r)
			return
		}
		fallback(w, r)
	}
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		// PATCH is in the list for the ask-session rename route below; without
		// it a browser preflight refuses the request before it is ever sent.
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")

		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}
