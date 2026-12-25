package agentserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gosecrets "github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	gosources "github.com/decisionbox-io/decisionbox/libs/go-common/sources"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/config"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery/blurb"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/queryexec"
)

// runIndexSchema executes the schema-retrieval indexer for a single
// project and exits. Invoked when the agent is launched with
// `--mode index-schema`; the API's indexing worker owns the lifecycle
// status transitions around this call.
//
// Exit contract: 0 on success, non-zero on any error. The worker reads
// the exit code; stdout and stderr carry structured logs only.
func runIndexSchema(cfg *config.Config, projectID, runID string, force bool) (retErr error) {
	// Scope warehouse middleware (per-warehouse governance) to this project; each
	// indexWarehouse call stamps the warehouse id below, so a governed datasource
	// masks its own sample data in the generated blurbs.
	ctx := gowarehouse.WithProjectID(context.Background(), projectID)
	runStart := time.Now()

	mongoClient, err := initMongoDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = mongoClient.Disconnect(ctx) }()

	db := database.New(mongoClient)
	runRepo := database.NewSchemaIndexRunRepository(db)

	projectRepo := database.NewProjectRepository(db)
	project, err := projectRepo.GetByID(ctx, projectID)
	if err != nil {
		return fmt.Errorf("load project: %w", err)
	}

	// If the run fails during project-wide setup — embedding pre-flight, blurb
	// LLM, Qdrant health, blurb generator — before any per-datasource indexing
	// begins, the per-warehouse stamper below never runs, so the durable history
	// would still show the previous successful run. Stamp a failed record for
	// every configured datasource in that case so the history + roll-up reflect
	// the failure instead of a stale success. Guarded by indexingStarted so it
	// never double-stamps once the per-datasource loop (which stamps its own
	// records) has begun.
	indexingStarted := false
	defer func() {
		if retErr == nil || indexingStarted {
			return
		}
		recordCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		stampSetupFailure(recordCtx, runRepo, projectID, runID, project, runStart, retErr)
	}()

	applog.WithFields(applog.Fields{
		"project":  project.Name,
		"domain":   project.Domain,
		"category": project.Category,
		"run_id":   runID,
	}).Info("Starting schema-index run")

	secretProvider, err := initSecretProvider(mongoClient)
	if err != nil {
		return err
	}

	// Activate registered agent plugins for this run. Discovery does this in
	// runDiscovery (agentserver.go); the index pass needs it too so any
	// registered ListTables filter (e.g. a table-scope plugin) sees a live
	// repo and can shrink the enumerated table set *before* per-table schema
	// discovery, blurbs, and embeddings — instead of indexing the whole
	// catalog. No-op in the community build (no factory registered). The
	// Vectorstore is required by the sources factory when SOURCES_ENABLED, so
	// we open the generic Qdrant provider (separate from the schema retriever
	// below) and pass it through; a Qdrant failure only disables the plugins
	// for this run, it does not fail indexing.
	if qp, closeQdrant, qerr := initQdrant(ctx, cfg); qerr != nil {
		applog.WithError(qerr).Warn("Qdrant init for plugin configure failed — table-scope/source plugins disabled for this index run")
	} else {
		defer closeQdrant()
		if err := gosources.Configure(ctx, gosources.Dependencies{
			Mongo:          mongoClient.Database(),
			Vectorstore:    qp,
			SecretProvider: secretProvider,
		}); err != nil {
			applog.WithError(err).Warn("plugin configure failed — table-scope/source plugins disabled for this index run")
		}
	}

	// Embedding provider is mandatory for schema indexing (plan §3.7).
	// If it's missing, fail fast with a message the API will relay to
	// the dashboard's error banner. The provider itself is validated with a
	// single "ping" embedding so credential / quota / dimension-mismatch errors
	// surface before the long part of a rebuild rather than 20 minutes into it.
	embeddingProvider, err := initEmbeddingProvider(ctx, project, secretProvider, projectID)
	if err != nil {
		return fmt.Errorf("embedding provider: %w", err)
	}
	if embeddingProvider == nil {
		return fmt.Errorf("schema indexing requires an embedding provider — configure one in project settings")
	}
	// The pre-flight itself is DEFERRED to the first datasource that is
	// actually going to rebuild (see embeddingPreflight below). A run that keeps
	// its index embeds nothing, so a ping up front made a project with a
	// perfectly good index unable even to confirm that — and billed for the
	// attempt — whenever the embedding service was down or out of quota.
	preflight := embeddingPreflight(embeddingProvider)
	// What this run's vectors would be produced by. The model NAME does not
	// identify a deployment, so a run comparing only that would keep vectors a
	// different deployment produced — see IndexOptions.EmbeddingIdentity.
	embeddingIdentity := embeddingDeploymentIdentity(project.Embedding, embeddingProvider)

	// Blurb LLM — independent of the analysis LLM. Falls back to
	// project.LLM if blurb_llm is not set (e.g. a legacy project), on
	// the assumption the user already has credentials for that provider.
	//
	// Built only when some datasource in this project is actually described
	// by generated blurbs. A catalog source describes itself, so a project
	// made only of those never calls the generator — and resolving a blurb
	// LLM regardless would fail such a project's index run on a model it
	// would never have used.

	// Retriever: connect to Qdrant. Unlike discovery this is mandatory,
	// not optional — without Qdrant there is nothing to index into.
	if cfg.Qdrant.URL == "" {
		return fmt.Errorf("schema indexing requires Qdrant — set QDRANT_URL")
	}
	retriever, err := newSchemaRetriever(cfg)
	if err != nil {
		return err
	}
	defer func() { _ = retriever.Close() }()
	if err := retriever.HealthCheck(ctx); err != nil {
		return fmt.Errorf("qdrant health check: %w", err)
	}

	progressRepo := database.NewSchemaIndexProgressRepository(db)
	schemaCache := database.NewSchemaCacheRepository(db)
	// What each datasource's index was last built from, and where a detected
	// change is recorded. Together with the per-datasource fingerprinter below
	// they are what lets a run establish it has nothing to rebuild — and skip
	// the descriptions and the embeddings rather than buying them again.
	fingerprints := database.NewSchemaFingerprintRepository(db)
	schemaChanges := database.NewSchemaChangeRepository(db)
	if force {
		applog.WithField("project_id", projectID).
			Info("Schema-index run forced: rebuilding every datasource regardless of whether its structure has changed")
	}

	var (
		gen        *blurb.Generator
		blurbLabel string
	)
	if projectNeedsBlurbs(project) {
		var err error
		gen, blurbLabel, err = newBlurbGenerator(ctx, cfg, project, secretProvider, projectID)
		if err != nil {
			return err
		}
	}

	// Per-dataset totals accumulate into the (project-level) progress doc so the
	// dashboard's bar is populated during schema_discovery (the longest leg on
	// ERP-scale warehouses). Callbacks are synchronous — per-table queries take
	// seconds each, Mongo UpdateOne ~1ms, so we're fine. Only the primary
	// warehouse reports progress: the doc is single-warehouse-shaped, so letting
	// each secondary reset the counters would make the bar bounce.
	onTablesListed := func(_ string, total int) {
		if err := progressRepo.SetCounters(ctx, projectID, total, 0); err != nil {
			applog.WithError(err).Warn("SetCounters on listed tables failed")
		}
	}
	onTableDiscovered := func(_, _ string, _ bool) {
		if err := progressRepo.IncrementDone(ctx, projectID, 1); err != nil {
			applog.WithError(err).Debug("IncrementDone during discovery failed")
		}
	}

	// indexWarehouse discovers + indexes one datasource into the project's shared
	// schema cache + Qdrant collection (every row/point is tagged with the
	// warehouse id; BuildIndex clears only this warehouse's prior points, never
	// the shared collection). The sampling executor's filter MUST match the
	// discovery filter (queryexec verifies it before every sample query). Only
	// the primary reports progress (see above), so secondaries pass a nil
	// reporter + nil callbacks.
	indexWarehouse := func(ctx context.Context, wh models.WarehouseConfig, reportProgress bool) (retErr error) {
		whID := warehouseIDOrDefault(wh)
		// Stamp a durable per-datasource result on every exit path (success or
		// failure), so re-index history survives the next run's progress Reset.
		// Deferred-first so it runs last (after provider.Close); uses a detached,
		// short-timeout context so a cancelled run context can't also fail the
		// audit write. started_at is captured before provider init so a
		// connection failure still records a realistic attempt window.
		start := time.Now()
		var stats *discovery.Stats
		defer func() {
			recordCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			stampSchemaIndexRun(recordCtx, runRepo, projectID, runID, wh, whID, start, stats, retErr)
		}()
		// Scope per-warehouse governance to this datasource so its sample queries
		// (and thus the blurbs) are masked under its own policies.
		ctx = gowarehouse.WithWarehouseID(ctx, whID)
		provider, credentialIdentity, err := initWarehouseProviderWithCredential(ctx, project, whID, secretProvider, projectID)
		if err != nil {
			return err
		}
		defer provider.Close()

		executor := queryexec.NewQueryExecutor(queryexec.QueryExecutorOptions{
			Warehouse:    provider,
			ProviderSlug: wh.Provider,
			FilterField:  wh.FilterField,
			FilterValue:  wh.FilterValue,
		})

		var progress discovery.ProgressReporter
		var onListed func(string, int)
		var onDiscovered func(string, string, bool)
		if reportProgress {
			progress = progressRepo
			onListed, onDiscovered = onTablesListed, onTableDiscovered
		}

		schemaDiscovery := discovery.NewSchemaDiscovery(discovery.SchemaDiscoveryOptions{
			Warehouse:         provider,
			Executor:          executor,
			ProjectID:         projectID,
			Datasets:          wh.GetDatasets(),
			Filter:            buildFilterClause(wh.FilterField, wh.FilterValue),
			OnTablesListed:    onListed,
			OnTableDiscovered: onDiscovered,
		})

		indexer := &discovery.SchemaIndexer{
			Discovery: schemaDiscovery,
			Blurber:   gen,
			Embedder:  embeddingProvider,
			Retriever: retriever,
			Progress:  progress,
			Cache:     schemaCache,
			// The cheap structural read. Deliberately given the SAME datasets
			// and project as the discovery above: the two have to agree on
			// which tables are in scope, since one is compared against what the
			// other indexed.
			Fingerprinter: discovery.NewSchemaFingerprinter(discovery.SchemaFingerprinterOptions{
				Warehouse: provider,
				ProjectID: projectID,
				Datasets:  wh.GetDatasets(),
			}),
			Fingerprints:  fingerprints,
			Changes:       schemaChanges,
			BeforeRebuild: preflight,
			Force:         force,
			WarehouseHash: discovery.WarehouseConfigHash(wh),
			WarehouseID:   whID,
		}
		// A source that describes itself with a catalog is indexed from it.
		// Without this the run begins by listing tables, which such a source
		// refuses, and the whole index fails rather than degrading — so the
		// datasource can never become ready.
		if catalog, ok := gowarehouse.AsCatalogSource(provider); ok {
			indexer.Catalog = catalog
			applog.WithField("warehouse_id", whID).Info("index_schema: source is catalog-shaped; indexing its catalog instead of tables")
		} else if defs, ok := gowarehouse.AsDefinitionSource(provider); ok {
			// The source's own named measures and dimensions, indexed beside
			// its tables so search returns them with their kind.
			indexer.Definitions = defs
		}

		stats, err = indexer.BuildIndex(ctx, discovery.IndexOptions{
			ProjectID:              projectID,
			RunID:                  runID,
			BlurbModelLabel:        blurbLabel,
			DomainBlurb:            firstNonEmpty(project.Description, ""),
			EmbeddingIdentity:      embeddingIdentity,
			EmbeddingIdentityKnown: true,
			CredentialFingerprint:  credentialIdentity(),
		})
		if err != nil {
			return fmt.Errorf("build index: %w", err)
		}
		applog.WithFields(applog.Fields{
			"warehouse_id":     whID,
			"outcome":          stats.Outcome,
			"reason":           stats.Reason,
			"tables":           stats.Tables,
			"definitions":      stats.Definitions,
			"dropped":          stats.Dropped,
			"blurb_tokens_in":  stats.BlurbTokensIn,
			"blurb_tokens_out": stats.BlurbTokensOut,
			"wall_clock_ms":    time.Since(start).Milliseconds(),
		}).Info("Warehouse schema index completed")
		return nil
	}

	// Past project-wide setup — each datasource below now stamps its own run
	// record (success or failure), so the setup-failure stamper above stands down.
	indexingStarted = true

	// Index every configured datasource so ask-serve's search_tables /
	// lookup_schema and the router's evidence work across all of them, not just
	// the primary. A legacy / single-warehouse project yields exactly one
	// warehouse here, so its behaviour is unchanged. The primary indexes first
	// and its failure fails the run (the API worker's lifecycle depends on that);
	// secondaries are best-effort so one broken datasource can't block the rest.
	whs := warehousesToIndex(project)
	for i, wh := range whs {
		if i == 0 {
			if err := indexWarehouse(ctx, wh, true); err != nil {
				// The primary failed, so the run aborts and the remaining
				// datasources are never attempted. A user Re-index drops the whole
				// Qdrant collection up front, so those skipped datasources have no
				// current index — yet their prior successful run records would keep
				// showing as "ready" in the roll-up. Stamp them as skipped so the
				// roll-up reflects that this run did not (re)index them.
				stampSkippedDatasources(ctx, runRepo, projectID, runID, whs[i+1:], runStart, err)
				return err
			}
			continue
		}
		if err := indexWarehouse(ctx, wh, false); err != nil {
			applog.WithError(err).WithField("warehouse_id", wh.ID).
				Warn("secondary warehouse schema index failed; ask-serve will lack its catalog until it re-indexes")
			// A secondary's failure does not fail the run — but a failure to
			// WITHDRAW what it cached does. The project would otherwise finish
			// `ready` while this datasource's previous sample rows stay
			// readable under an unchanged configuration hash, which is the
			// state the withdrawal exists to prevent: a re-index no longer
			// empties the cache up front, so nothing else will clear them.
			//
			// Both reasons travel, so the operator sees why the datasource
			// failed as well as why that could not be cleaned up — the worry
			// that kept this best-effort, answered without keeping it.
			if rerr := retractDatasource(ctx, schemaCache, fingerprints, retriever, projectID, wh); rerr != nil {
				return fmt.Errorf("data source %q failed to index (%w), and what it had cached could not be withdrawn: %w", wh.ID, err, rerr)
			}
		}
	}

	// Sweep the points of datasources this project no longer has.
	//
	// The per-datasource delete only ever targets a datasource the run
	// visited, so one that was removed leaves its points behind — and search
	// discards hits it cannot place only AFTER the top-K cut, so a
	// well-ranking orphan takes a slot and is then dropped, leaving a question
	// short of results over an index that is otherwise healthy.
	//
	// Dropping the whole collection used to hide this: every re-index did one,
	// so no orphan survived a run. Only a forced re-index drops anything now,
	// which is what makes this its own step.
	//
	// Best-effort, and deliberately so: nothing this removes belongs to a
	// datasource the project still has, so a failure leaves the index exactly
	// as usable as the run found it — the opposite of the withdrawal above,
	// which fails the run because what it leaves behind is served as current.
	if retriever != nil {
		keep := make([]string, 0, len(whs))
		for _, wh := range whs {
			keep = append(keep, warehouseIDOrDefault(wh))
		}
		switch removed, err := retriever.DeleteUnknownWarehousePoints(ctx, projectID, keep); {
		case err != nil:
			applog.WithError(err).Warn("could not sweep the points of data sources this project no longer has; search may return fewer results than it should until the next forced re-index")
		case removed > 0:
			applog.WithFields(applog.Fields{"points": removed, "datasources_kept": len(keep)}).
				Info("removed the vector points of data sources this project no longer has")
		}
	}

	return nil
}

// embeddingDeploymentIdentity is a stable identity for the embedding
// deployment a run's vectors are produced by.
//
// Not the model name, which does not identify one. Azure OpenAI returns the
// model while its requests target a configured endpoint and deployment; a
// gateway alias can serve a different model under the same label. So this
// carries the provider, the model, a hash of the deployment configuration and
// the live vector width — which is the part that cannot be survived silently,
// since a reused index keeps the collection it already has and a deployment of
// a different width makes search fail at query time.
//
// The configuration is HASHED rather than recorded: it is a map the deployment
// fills in and can hold a key alongside an endpoint, and this value is stored
// and logged.
func embeddingDeploymentIdentity(cfg goembedding.ProjectConfig, provider goembedding.Provider) string {
	keys := make([]string, 0, len(cfg.Config))
	for k := range cfg.Config {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := sha256.New()
	for _, k := range keys {
		fmt.Fprintf(h, "%d:%s=%d:%s\n", len(k), k, len(cfg.Config[k]), cfg.Config[k])
	}
	// An UNKNOWN width makes the identity unestablishable, and empty is how
	// this says so.
	//
	// A provider reports 0 when the deployment leaves dimensions blank for
	// automatic detection — LiteLLM does — and the real width is only learned by
	// probing, which happens after the reuse decision and which a run that keeps
	// its index deliberately does not do. So repointing a proxy alias at a model
	// of a different width would leave every part of this identity unchanged,
	// the run would report no change, and search would then fail against a
	// collection of the old width with nothing pointing at the cause. An empty
	// identity declines reuse instead, which is the same answer the credential
	// check gives when an identity cannot be established.
	if provider.Dimensions() <= 0 {
		return ""
	}
	return fmt.Sprintf("%s/%s#%s/%d",
		cfg.Provider, provider.ModelName(),
		hex.EncodeToString(h.Sum(nil))[:12],
		provider.Dimensions(),
	)
}

// embeddingPreflight returns the hook that validates the embedding provider
// with one ping embedding, run at most once per index run and only for a
// datasource that is going to rebuild.
//
// Once, because the provider is the project's: a second datasource rebuilding
// learns nothing from a second ping, and on a 1,400-table project the ping is
// noise beside the embeddings that follow it — but on a project of many
// datasources it would be one needless billable request each.
//
// The error is worded as it was when this ran up front, because it means the
// same thing and the API relays it to the dashboard's banner verbatim.
func embeddingPreflight(provider goembedding.Provider) discovery.BeforeRebuild {
	var (
		once sync.Once
		err  error
	)
	return func(ctx context.Context) error {
		once.Do(func() {
			pingCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			if _, pingErr := provider.Embed(pingCtx, []string{"decisionbox schema-index pre-flight"}); pingErr != nil {
				err = fmt.Errorf("embedding provider pre-flight failed: %w", pingErr)
			}
		})
		return err
	}
}

// retractDatasource withdraws what a previous run indexed for a SECONDARY
// datasource whose own run has just failed.
//
// It exists because the re-index no longer wipes the project's cache and
// vectors before handing off — that wipe is what made the agent's decision
// possible at all — and a secondary's failure is deliberately non-fatal: the
// run goes on and the project settles to `ready`. Without this, a secondary
// whose warehouse grants were revoked keeps serving the schemas and SAMPLE
// DATA its last successful index cached, under a project reporting ready, from
// a warehouse the credential may no longer be allowed to read. The unconditional
// wipe used to clear that; this restores it, scoped to the one datasource that
// failed instead of the whole project.
//
// Only a secondary needs it. A failing PRIMARY aborts the run and the project
// goes `failed`, which gates discovery and Ask off entirely, so nothing is
// served from its stale rows.
//
// The cost of being wrong is the right way round. A transient failure here
// leaves that datasource unsearchable until it next indexes — which is exactly
// what a re-index did to it before, since the wipe preceded a rebuild that then
// failed. Serving data from a source this run could not read is the worse
// answer, and the one that cannot be noticed.
//
// The cached schema is the one part whose failure FAILS the run. The other two
// are belt and braces — a datasource with no cache is rebuilt whatever its
// record or its points say — but the cache is what readers serve from, so a
// project finishing `ready` over rows this run could not withdraw is the exact
// state this exists to prevent. Nothing else will clear them: a re-index no
// longer empties the cache up front.
//
// The caller carries both reasons, so the reason the datasource failed is not
// replaced by the reason its cleanup did — which is what kept this best-effort
// until review pointed out that a run can report both.
func retractDatasource(
	ctx context.Context,
	cache catalogRetractor,
	fingerprints fingerprintClearer,
	retriever *schema_retrieve.Retriever,
	projectID string,
	wh models.WarehouseConfig,
) error {
	whID := warehouseIDOrDefault(wh)
	hash := discovery.WarehouseConfigHash(wh)
	log := applog.WithFields(applog.Fields{"project_id": projectID, "warehouse_id": whID})

	// The recorded structure goes with what it describes. Two independent
	// conditions would catch it anyway — the retracted datasource has no points
	// and no cache — but a record that describes an index which has been
	// withdrawn breaks the one invariant every reader of it relies on.
	if err := fingerprints.Clear(ctx, projectID, whID, hash); err != nil {
		log.WithError(err).Warn("could not clear this datasource's recorded structure after its index failed")
	}

	if retriever != nil {
		if err := retriever.DeleteWarehousePoints(ctx, projectID, whID); err != nil {
			log.WithError(err).Warn("could not clear this datasource's vector points after its index failed; stale items may stay searchable until it re-indexes")
		}
	}
	// Saving an empty set is how this cache is told a datasource now offers
	// nothing; there is no narrower delete, and SaveCatalog's own contract says
	// an empty save is a statement rather than a no-op.
	if err := cache.SaveCatalog(ctx, projectID, whID, hash, nil, nil); err != nil {
		return fmt.Errorf("could not clear this datasource's cached schema, so its previous schemas and sample rows would stay readable as current: %w", err)
	}
	log.Info("cleared this datasource's cached schema and vector points after its index failed, so nothing it cached is served as current")
	return nil
}

// The two Mongo writes the withdrawal needs, as interfaces for the same reason
// schemaIndexRunRecorder below is one: the withdrawal is the step that decides
// whether a project may finish `ready` over rows this run could not clear, and
// that decision should be provable without a live Mongo.
//
// The retriever stays concrete. It is legitimately nil on a build with no
// vector store, and a nil pointer behind an interface is not nil — the check
// that guards it would pass and the call would panic.
type catalogRetractor interface {
	SaveCatalog(ctx context.Context, projectID, warehouseID, warehouseHash string, refs, dimensionRefs []string) error
}

type fingerprintClearer interface {
	Clear(ctx context.Context, projectID, warehouseID, warehouseHash string) error
}

// schemaIndexRunRecorder is the slim write surface stampSchemaIndexRun needs —
// *database.SchemaIndexRunRepository satisfies it. Declared here so the stamp
// logic is unit-testable with a fake, without a live Mongo.
type schemaIndexRunRecorder interface {
	Record(ctx context.Context, run *models.SchemaIndexRun) error
}

// stampSetupFailure records a failed run for every configured datasource when a
// run dies during project-wide setup (embedding pre-flight, blurb LLM, Qdrant
// health, blurb generator) before per-datasource indexing begins. Without it
// the durable history + roll-up would keep showing the previous successful run
// even though the project is now failed. No per-datasource stats exist yet, so
// the records carry the error with zero counts.
func stampSetupFailure(ctx context.Context, repo schemaIndexRunRecorder, projectID, runID string, project *models.Project, start time.Time, runErr error) {
	for _, wh := range warehousesToIndex(project) {
		stampSchemaIndexRun(ctx, repo, projectID, runID, wh, warehouseIDOrDefault(wh), start, nil, runErr)
	}
}

// stampSkippedDatasources records a failed run for datasources that were never
// attempted because the primary failed and aborted the run. Uses a detached,
// short-timeout context so the run context's cancellation can't also fail these
// audit writes. Marked failed (not a stale prior success) with a reason, so the
// roll-up shows "this run did not index these" rather than a green check over a
// collection that a Re-index already dropped.
func stampSkippedDatasources(_ context.Context, repo schemaIndexRunRecorder, projectID, runID string, skipped []models.WarehouseConfig, start time.Time, cause error) {
	if len(skipped) == 0 {
		return
	}
	recordCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	skipErr := fmt.Errorf("skipped — run aborted after the primary datasource failed: %w", cause)
	for _, wh := range skipped {
		stampSchemaIndexRun(recordCtx, repo, projectID, runID, wh, warehouseIDOrDefault(wh), start, nil, skipErr)
	}
}

// stampSchemaIndexRun records the durable per-datasource result of a single
// indexWarehouse attempt — "ready" on success, "failed" (with the error
// message) otherwise. stats is nil when the attempt failed before BuildIndex
// returned a result (e.g. provider-init or discovery failure); the counts then
// stay zero while the live progress doc keeps any partial blurb-token totals
// for the in-flight view. Best-effort: a failed audit write is logged, never
// fatal to the indexing run.
func stampSchemaIndexRun(ctx context.Context, repo schemaIndexRunRecorder, projectID, runID string, wh models.WarehouseConfig, whID string, start time.Time, stats *discovery.Stats, runErr error) {
	run := &models.SchemaIndexRun{
		ProjectID:      projectID,
		DatasourceID:   whID,
		DatasourceName: firstNonEmpty(wh.Label, wh.Provider, whID),
		RunID:          runID,
		Kind:           models.SchemaIndexRunKindTables,
		Status:         models.SchemaIndexStatusReady,
		StartedAt:      start.UTC(),
		FinishedAt:     time.Now().UTC(),
	}
	if runErr != nil {
		run.Status = models.SchemaIndexStatusFailed
		run.Error = runErr.Error()
	}
	if stats != nil {
		run.Outcome = stats.Outcome
		run.Reason = stats.Reason
		run.ObjectsIndexed = stats.Tables
		run.BlurbsGenerated = stats.Blurbs
		run.TokensIn = stats.BlurbTokensIn
		run.TokensOut = stats.BlurbTokensOut
		if len(stats.PhaseDurations) > 0 {
			pd := make(map[string]int64, len(stats.PhaseDurations))
			for phase, d := range stats.PhaseDurations {
				pd[phase] = d.Milliseconds()
			}
			run.PhaseDurations = pd
		}
	}
	if err := repo.Record(ctx, run); err != nil {
		applog.WithError(err).WithFields(applog.Fields{
			"project_id":    projectID,
			"datasource_id": whID,
			"run_id":        runID,
		}).Warn("schema-index: failed to record per-datasource run result")
	}
}

// warehousesToIndex returns the datasources to index for a project, primary
// first and de-duplicated by (normalised) id. A legacy / single-warehouse
// project yields exactly its one warehouse, so indexing behaviour is unchanged.
func warehousesToIndex(project *models.Project) []models.WarehouseConfig {
	norm := func(id string) string {
		if id == "" {
			return models.DefaultWarehouseID
		}
		return id
	}
	primary := project.PrimaryWarehouse()
	out := []models.WarehouseConfig{primary}
	seen := map[string]bool{norm(primary.ID): true}
	for _, wh := range project.EffectiveWarehouses() {
		id := norm(wh.ID)
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, wh)
	}
	return out
}

// projectNeedsBlurbs reports whether any datasource in the project is
// described by generated blurbs. A catalog source is not — it supplies its own
// descriptions — so a project made only of those needs no blurb LLM, and
// demanding one would fail its index run on a model it would never call.
//
// An unregistered provider slug counts as needing blurbs, which is what every
// provider needed before catalog sources existed.
func projectNeedsBlurbs(project *models.Project) bool {
	for _, wh := range project.EffectiveWarehouses() {
		meta, ok := gowarehouse.GetProviderMeta(wh.Provider)
		if !ok || meta.EffectiveShape() != gowarehouse.ShapeCube {
			return true
		}
	}
	return false
}

// newBlurbGenerator resolves the table-description layer and builds the
// generator, returning it with the "provider/model" label recorded on every
// indexed point.
//
// The layer is resolved through llmlayer, which owns the three-branch legacy
// blurb semantics (no override ⇒ the analysis pair; an override with a blank
// model and no endpoint ⇒ inherit the analysis model; an endpoint-backed
// override ⇒ pass its model through verbatim, blank or not) AND the
// unconditional blurb-first credential chain. Ungated — schema indexing must
// work on a project that has not yet been through settings.
func newBlurbGenerator(ctx context.Context, cfg *config.Config, project *models.Project, secretProvider gosecrets.Provider, projectID string) (*blurb.Generator, string, error) {
	spec, err := project.LayerSpecUnchecked(llmlayer.LayerTableDescriptions)
	if err != nil {
		return nil, "", fmt.Errorf("blurb llm: %w", err)
	}
	// Spec.Validate applies this layer's own rule — a reasoning-class model
	// returns an empty description inside the small blurb budget — so a
	// misconfigured model fails here with a message naming the layer rather
	// than thirty minutes into an index run.
	llm, _, err := llmlayer.BuildProvider(ctx, secretProvider, projectID, spec, llmlayer.BuildOptions{
		MaxRetries:     cfg.LLM.MaxRetries,
		TimeoutSeconds: int(cfg.LLM.Timeout.Seconds()),
		RequestDelayMs: cfg.LLM.RequestDelayMs,
		Logf:           func(format string, args ...any) { applog.Info(fmt.Sprintf(format, args...)) },
	})
	if err != nil {
		return nil, "", fmt.Errorf("build blurb LLM (%s): %w", spec.Provider, err)
	}
	// BLURB_MAX_TOKENS lets operators bump the per-blurb response
	// budget without code changes. Defaults to blurb.DefaultMaxTokens
	// (8192) which fits a thinking-model preamble + a 2-4-sentence
	// answer across the full range of warehouse shapes we've seen
	// in practice.
	gen, err := blurb.New(blurb.Config{
		LLM:          llm,
		Model:        spec.Model,
		ProviderName: spec.Provider,
		Workers:      envIntDefault("BLURB_WORKERS", blurb.DefaultWorkers),
		// Clamped to what the table-description layer's own model accepts:
		// BLURB_MAX_TOKENS is a deployment figure chosen without knowing
		// which model the layer points at, and an endpoint that enforces a
		// smaller limit fails every blurb call — which fails the index.
		MaxTokens: spec.ClampOutput(envIntDefault("BLURB_MAX_TOKENS", blurb.DefaultMaxTokens)),
		// A user-deployed endpoint serves its own model, so the model is
		// empty — let the generator accept that instead of demanding an ID.
		AllowEmptyModel: spec.HasEndpoint(),
	})
	if err != nil {
		return nil, "", fmt.Errorf("blurb generator: %w", err)
	}
	// The label identifies WHICH model wrote a description, which an index run
	// compares against what wrote the index: a changed description model is a
	// reason to rebuild even when the warehouse has not moved.
	//
	// So it has to distinguish two deployed endpoints on the same provider. A
	// user-deployed endpoint serves its own model, which is why an empty model
	// name is allowed above — and provider + "/" + "" is the same string for
	// every endpoint that provider has, so switching between two of them would
	// read as no change and keep the previous model's descriptions.
	label := spec.Provider + "/" + spec.Model
	if endpoint := strings.TrimSpace(spec.Config[llmlayer.EndpointIDConfigKey]); endpoint != "" {
		label += "@" + endpoint
	}
	return gen, label, nil
}

// newSchemaRetriever opens a Qdrant connection for schema-retrieval.
// Keeps wiring local — the generic vectorstore provider used by
// insights/recommendations is shaped for a different collection model.
func newSchemaRetriever(cfg *config.Config) (*schema_retrieve.Retriever, error) {
	host := cfg.Qdrant.URL
	port := 6334
	if parts := strings.SplitN(host, ":", 2); len(parts) == 2 {
		host = parts[0]
		if p, err := strconv.Atoi(parts[1]); err == nil {
			port = p
		}
	}
	r, err := schema_retrieve.New(schema_retrieve.Config{
		Host:   host,
		Port:   port,
		APIKey: cfg.Qdrant.APIKey,
	})
	if err != nil {
		return nil, fmt.Errorf("connect schema qdrant: %w", err)
	}
	return r, nil
}

func buildFilterClause(field, value string) string {
	field = strings.TrimSpace(field)
	value = strings.TrimSpace(value)
	if field == "" || value == "" {
		return ""
	}
	// Escape single quotes so filter values containing them don't break
	// the sample query builder's string interpolation.
	value = strings.ReplaceAll(value, "'", "''")
	return fmt.Sprintf("WHERE %s = '%s'", field, value)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func envIntDefault(key string, def int) int {
	if v, ok := os.LookupEnv(key); ok {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}
