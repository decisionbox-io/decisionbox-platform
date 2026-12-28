package discovery

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/agentplugin"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery/blurb"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// CatalogSource supplies a source's queryable items when that source has no
// tables. Narrowed to what the indexer needs so a test can supply one without
// a warehouse; production wires warehouse.CatalogSource through.
type CatalogSource interface {
	Catalog(ctx context.Context) ([]gowarehouse.CatalogItem, error)
}

// SchemaIndexer runs a single "index this project's schema" pass:
//
//  1. drop any existing per-project Qdrant collection (idempotent)
//  2. delegate table+schema+sample-data discovery to SchemaDiscovery
//     — the exact same path discovery would have used, so any
//     warehouse-specific SampleQueryBuilder support is inherited.
//  3. generate a blurb for every table via the blurb generator
//  4. embed each blurb via the embedding provider
//  5. upsert (vector, blurb, metadata) into Qdrant
//  6. report progress to the project_schema_index_progress collection
//
// Full rebuilds only. A failed run leaves the collection dropped and
// lets the next user-triggered retry start from a clean slate (plan §4
// — "partial progress is thrown away on failure").
//
// The indexer intentionally does NOT write the project lifecycle status
// (pending_indexing → indexing → ready/failed). The API's worker loop
// owns those transitions so ctrl-C on the agent doesn't leave projects
// stuck in "indexing" forever; the worker flips to "failed" on any
// agent exit code that isn't 0.
type SchemaIndexer struct {
	// Discovery supplies the full TableSchema set. The concrete
	// SchemaDiscovery type satisfies this interface trivially; the
	// interface exists so unit tests can plug a fake without touching
	// the warehouse layer.
	Discovery SchemaSource
	Blurber   *blurb.Generator
	Embedder  Embedder
	Retriever *schema_retrieve.Retriever
	Progress  ProgressReporter

	// Catalog is optional. When non-nil the source describes itself with a
	// catalog of items rather than a set of tables, and BuildIndex takes the
	// catalog path: no table discovery (this source has none, and asking
	// would fail the run), and no blurb generation (the source supplies its
	// own descriptions, so the LLM pass is both unnecessary and a cost).
	Catalog CatalogSource

	// Definitions is optional. When non-nil, the source's business
	// definitions (named measures and dimensions with their formulas) are
	// indexed beside its tables, so search returns them with their kind.
	// Only on the table path; a catalog source describes itself fully.
	Definitions gowarehouse.DefinitionSource

	// Cache is optional. When non-nil and a hit is present for the
	// current (ProjectID, WarehouseHash), BuildIndex skips the catalog
	// pass and reuses the stored TableSchema map. Nil keeps the old
	// always-rediscover behaviour (which is also what unit tests use).
	Cache SchemaCache
	// WarehouseHash is computed by the caller (agentserver) from the
	// project's WarehouseConfig via WarehouseConfigHash. Empty hash
	// disables the cache for this run even if Cache is set.
	WarehouseHash string
	// WarehouseID names the warehouse being indexed (multi-warehouse).
	// It scopes the schema cache and the Qdrant points so indexing one
	// warehouse never touches another's catalog. Empty resolves to the
	// project's default/primary warehouse.
	WarehouseID string

	// Fingerprinter, Fingerprints and Changes together decide whether this run
	// has anything to rebuild. All three nil restores the behaviour that
	// preceded them — every run rebuilds — which is the right default for a
	// caller that has not wired them and is what the unit tests exercise.
	//
	// Fingerprinter reads the source's structure; Fingerprints is where the
	// last successful index recorded it; Changes is where a detected change is
	// appended.
	Fingerprinter Fingerprinter
	Fingerprints  FingerprintStore
	Changes       ChangeRecorder

	// BeforeRebuild, when set, is called once this run has established it is
	// going to rebuild, before anything destructive. See BeforeRebuild.
	BeforeRebuild BeforeRebuild

	// Force skips the comparison and rebuilds regardless. The operator's
	// override: an index run that decides for itself whether to do anything
	// needs a way to be told to do it anyway, for the things a structure
	// fingerprint cannot see — a manual schema edit, a new business
	// definition, a description worth regenerating.
	Force bool
}

// SchemaSource is the slim subset of discovery.SchemaDiscovery the
// indexer actually consumes — just "give me all the tables." Defining
// it here (instead of reaching into SchemaDiscovery directly) means a
// future schema-discovery rewrite doesn't cascade into the indexer.
type SchemaSource interface {
	DiscoverSchemas(ctx context.Context) (map[string]models.TableSchema, error)
}

// Embedder is the minimum surface the indexer needs from an embedding
// provider. Matches libs/go-common/embedding.Provider exactly; declared
// here as its own interface so unit tests can inject fakes without
// pulling the whole package in.
type Embedder interface {
	Embed(ctx context.Context, texts []string) ([][]float64, error)
	Dimensions() int
	ModelName() string
}

// ProgressReporter mirrors services/agent/internal/database.SchemaIndexProgressRepository
// for what the indexer actually needs. Again a small interface for
// testability — the concrete repo satisfies it trivially.
type ProgressReporter interface {
	Reset(ctx context.Context, projectID, runID string) error
	SetPhase(ctx context.Context, projectID, phase string) error
	SetTotals(ctx context.Context, projectID string, total int) error
	SetCounters(ctx context.Context, projectID string, total, done int) error
	IncrementDone(ctx context.Context, projectID string, delta int) error
	// IncrementTokens advances the per-build blurb-LLM token totals
	// atomically.
	IncrementTokens(ctx context.Context, projectID string, inputDelta, outputDelta int) error
	RecordError(ctx context.Context, projectID, msg string) error
}

// IndexOptions feed into a single BuildIndex call.
type IndexOptions struct {
	ProjectID       string
	RunID           string
	BlurbModelLabel string   // human-readable "provider/model" for payload auditing
	DomainBlurb     string   // optional: 1-2 sentence project-pack context for grounding
	Keywords        []string // optional: domain-pack keywords stored on every table

	// EmbeddingIdentity is what the run compares against the identity that
	// produced the index's vectors, and records when it builds them.
	//
	// Supplied by the caller rather than read from Embedder.ModelName(),
	// because a model NAME does not identify a deployment: Azure OpenAI returns
	// the model while its requests target a configured endpoint and deployment,
	// and a gateway alias can serve a different model under the same label.
	// Switching deployments on an unchanged label would otherwise keep vectors
	// the previous one produced — and because a reused run does not call
	// EnsureCollection, a deployment of a different width would not even be
	// caught: the collection keeps its old dimension and search fails at query
	// time. Empty falls back to the model name, which is what a caller that has
	// not been taught this gets, which EmbeddingIdentityKnown tells apart from a
	// caller that supplies one and cannot establish it.
	EmbeddingIdentity string
	// EmbeddingIdentityKnown says the caller supplies EmbeddingIdentity, so an
	// empty value is "cannot be established" rather than "not supplied". An
	// identity that cannot be established declines reuse, which a fallback to
	// the model name would quietly not do.
	EmbeddingIdentityKnown bool

	// CredentialFingerprint identifies the warehouse credential this run would
	// sample under — a hash, never the credential. Empty means the caller does
	// not fingerprint credentials, and the comparison is then skipped rather
	// than read as a change.
	CredentialFingerprint string
}

// embeddingIdentity is what this run's vectors would be produced by, and "" when
// that cannot be established.
//
// The caller passing nothing is a caller that has not been taught this, and
// falls back to the model name. The caller passing EMPTY deliberately — because
// the deployment's vector width is only known by probing — is saying the
// identity is unknown, and that must not be read as the fallback: see
// embeddingDeploymentIdentity.
func (si *SchemaIndexer) embeddingIdentity(opts IndexOptions) string {
	if opts.EmbeddingIdentityKnown {
		return opts.EmbeddingIdentity
	}
	return si.Embedder.ModelName()
}

// Stats is what BuildIndex returns on success.
type Stats struct {
	Tables int
	// Definitions is the number of business definitions indexed beside the
	// tables (SchemaIndexer.Definitions); 0 when the source has none.
	Definitions int
	// Blurbs is the number of usable blurbs generated (those that were
	// embedded + upserted). Equal to Tables in today's pipeline — every
	// upserted point carries a blurb — but reported separately so the
	// per-datasource run record stays honest if the two ever diverge.
	Blurbs         int
	Dropped        int
	BlurbTokensIn  int
	BlurbTokensOut int
	Duration       time.Duration
	// PhaseDurations maps a phase name (models.SchemaIndexPhase*) to the
	// wall-clock time spent in it. Listing is folded into schema_discovery
	// (DiscoverSchemas lists tables internally, so there is no separately
	// measurable listing leg here).
	PhaseDurations map[string]time.Duration
	// Outcome is whether this run rebuilt the index or reused what was already
	// there (models.SchemaIndexOutcome*), and Reason is why. A reused run has
	// generated no descriptions and spent no tokens, so its counts alone
	// already hint at it; these say it outright, for the surface that reports
	// the run and for anything downstream deciding whether anything changed.
	Outcome string
	Reason  string
}

// BuildIndex runs the full schema-indexing pipeline. See type doc for
// side effects and ordering.
func (si *SchemaIndexer) BuildIndex(ctx context.Context, opts IndexOptions) (*Stats, error) {
	if opts.ProjectID == "" {
		return nil, errors.New("schema_indexer: ProjectID is required")
	}
	// Discovery and Blurber belong to the table path. A catalog source has no
	// tables to discover and brings its own descriptions, so requiring them
	// would demand two collaborators that would never be called.
	if si.Catalog == nil {
		if si.Discovery == nil {
			return nil, errors.New("schema_indexer: Discovery is required")
		}
		if si.Blurber == nil {
			return nil, errors.New("schema_indexer: Blurber is required")
		}
	}
	if si.Embedder == nil {
		return nil, errors.New("schema_indexer: Embedder is required")
	}
	if si.Retriever == nil {
		return nil, errors.New("schema_indexer: Retriever is required")
	}

	start := time.Now()
	applog.WithFields(applog.Fields{
		"project_id":  opts.ProjectID,
		"run_id":      opts.RunID,
		"blurb_model": opts.BlurbModelLabel,
	}).Info("schema_indexer: BuildIndex starting")

	// 0. Progress reset. Worker loop has already flipped status to
	// "indexing"; Reset clears any counters left over from a prior failed
	// run for the same project.
	if si.Progress != nil {
		if err := si.Progress.Reset(ctx, opts.ProjectID, opts.RunID); err != nil {
			return nil, fmt.Errorf("schema_indexer: progress reset: %w", err)
		}
	}

	if si.Catalog != nil {
		return si.buildCatalogIndex(ctx, opts, start)
	}

	// 1. (Point clearing is per-warehouse and deferred to just before the
	// write phase — see below. We deliberately do NOT drop the whole
	// collection here: it is shared by every warehouse in the project, so
	// dropping it would wipe the other warehouses' vectors. The old points
	// for THIS warehouse are deleted after EnsureCollection, so a failed
	// discovery leaves the previous index searchable instead of empty.)

	// 1a. Decide whether there is anything to rebuild. A cheap structural read
	// — one round trip per dataset where the source supports it — compared
	// against what the last successful index was built from. When nothing has
	// moved, and the models that wrote the index are the ones that would write
	// it, and the index is actually there, and the cache still holds all of
	// what it was built from, this run has nothing to do and says so.
	//
	// Everything below is unchanged for every other case, which is most of
	// them: a first index, a changed structure, a new model, a forced run.
	pass := si.structureDecision(ctx, opts)
	if pass.Decision.Skip {
		return si.reuseIndex(ctx, opts, pass, start), nil
	}
	if err := si.beforeRebuild(ctx, opts, pass); err != nil {
		return nil, err
	}

	// 2. Discover tables + schemas. When the cache has a hit for the
	// current warehouse hash we skip the catalog pass entirely — every
	// subsequent blurb LLM / embedding / Qdrant step stays the same, so
	// the only thing we sidestep is the slow MSSQL/BigQuery/Snowflake
	// introspection. The cache is best-effort: any failure falls
	// through to fresh discovery and logs a warning.
	discoveryStart := time.Now()
	applog.Info("schema_indexer: phase=discover_schemas (this may take minutes on ERP-scale warehouses)")
	if si.Progress != nil {
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseSchemaDiscovery); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase schema_discovery failed")
		}
	}

	schemas, fromCache, cacheSaved, err := si.resolveSchemas(ctx, opts, !si.fingerprintingActive())
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "discover schemas: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: discover schemas: %w", err)
	}
	// On a cache HIT, resolveSchemas returned the stored map WITHOUT running
	// SchemaDiscovery — so its index-time ListTables filter never ran, and a
	// re-index would blurb + embed every previously-cached table even after the
	// scope narrowed. Apply the registered cached-schema filters here to narrow
	// the stale cache to the current scope. We do this ONLY on a cache hit: on a
	// fresh discovery the ListTables filters already governed the set (that is
	// the documented index-time hook), so re-applying the run-time cached-schema
	// hook would be redundant and would wrongly let a CachedSchema-only plugin
	// constrain the physical index build. The filter can only remove keys, never
	// add (widening needs the cache invalidated — the caller's re-scope path does
	// that); a filter error fails the run closed rather than indexing an unscoped
	// catalog. No-op in the community build.
	if fromCache && len(schemas) > 0 {
		keys := make([]string, 0, len(schemas))
		for k := range schemas {
			keys = append(keys, k)
		}
		sort.Strings(keys) // deterministic input, mirroring Orchestrator.discoverSchemas
		kept, ferr := agentplugin.ApplyCachedSchemaFilters(ctx, opts.ProjectID, keys)
		if ferr != nil {
			si.recordErr(ctx, opts.ProjectID, "cached-schema filter: "+ferr.Error())
			return nil, fmt.Errorf("schema_indexer: cached-schema filter: %w", ferr)
		}
		// A filter may only SHRINK the catalog. Reject any returned key that
		// wasn't in the input (a stale/typo'd scope entry, or a misbehaving
		// plugin) — failing closed rather than silently building a partial index
		// over the remaining tables. Same contract Orchestrator.discoverSchemas
		// enforces on the run-time path.
		inputSet := make(map[string]struct{}, len(keys))
		for _, k := range keys {
			inputSet[k] = struct{}{}
		}
		for _, k := range kept {
			if _, ok := inputSet[k]; !ok {
				si.recordErr(ctx, opts.ProjectID, "cached-schema filter invented key: "+k)
				return nil, fmt.Errorf("schema_indexer: cached-schema filter returned %q which was not in the cached input; filters may only shrink the catalog", k)
			}
		}
		// Rebuild the map from the kept keys. Rebuilding from the validated kept
		// set (not trusting length) means a same-length-but-different result
		// can't slip a dropped table back into the index.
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
		schemas = filtered
	}
	schemaDiscoveryDur := time.Since(discoveryStart)
	applog.WithFields(applog.Fields{
		"tables":     len(schemas),
		"elapsed":    schemaDiscoveryDur.String(),
		"from_cache": fromCache,
	}).Info("schema_indexer: phase=discover_schemas complete")
	if len(schemas) == 0 {
		return nil, fmt.Errorf("schema_indexer: no tables discovered — check datasets and warehouse permissions")
	}

	// 3. Provision Qdrant with the embedder's dimension count. If the
	// caller swapped embedding models, the DropCollection above cleared
	// the old dimension so this creates a fresh collection. Resolve the
	// dimension robustly: the provider's declared size when it knows it,
	// otherwise a probe embedding — so a model the catalog doesn't know
	// (e.g. the decisionbox-embed-model gateway alias, which would report 0)
	// still sizes its collection correctly. Done before the long blurb phase
	// so a Qdrant/embedding misconfig fails fast.
	dims, err := resolveEmbeddingDimensions(ctx, si.Embedder)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "resolve dimensions: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: resolve dimensions: %w", err)
	}
	applog.WithField("dimensions", dims).Info("schema_indexer: phase=ensure_collection")
	if err := si.Retriever.EnsureCollection(ctx, opts.ProjectID, dims); err != nil {
		si.recordErr(ctx, opts.ProjectID, "ensure collection: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: ensure collection: %w", err)
	}

	// Clear only THIS warehouse's prior points before re-writing them, so a
	// re-index of one warehouse leaves every other warehouse's vectors
	// intact (must-fix #2). No-op on a freshly (re)created collection.
	if err := si.Retriever.DeleteWarehousePoints(ctx, opts.ProjectID, si.WarehouseID); err != nil {
		si.recordErr(ctx, opts.ProjectID, "clear warehouse points: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: clear warehouse points: %w", err)
	}

	if si.Progress != nil {
		// Reset counters for the blurb phase — describing_tables has its
		// own 0→N progression separate from the schema-discovery leg.
		if err := si.Progress.SetCounters(ctx, opts.ProjectID, len(schemas), 0); err != nil {
			applog.WithError(err).Warn("schema_indexer: reset counters for describing_tables failed")
		}
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseDescribingTables); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase describing_tables failed")
		}
	}
	applog.WithField("tables", len(schemas)).Info("schema_indexer: phase=describing_tables (blurb generation)")

	// 4. Build blurb inputs. DiscoverSchemas keys the map as
	// "dataset.table" (single-project) or "dataproject.dataset.table"
	// (cross-project BigQuery); we split the dataset back out so the Blurb
	// input and the retrieval metadata carry the real dataset (not the data
	// project).
	type orderedRef struct {
		dataset string
		schema  models.TableSchema
	}
	refs := make([]orderedRef, 0, len(schemas))
	inputs := make([]blurb.Input, 0, len(schemas))
	for qualified, s := range schemas {
		dataset := datasetFromQualified(qualified)
		refs = append(refs, orderedRef{dataset: dataset, schema: s})
		inputs = append(inputs, blurb.Input{
			Dataset:         dataset,
			Schema:          s,
			DomainPackBlurb: opts.DomainBlurb,
		})
	}

	progressCB := func(_ int) {
		if si.Progress != nil {
			if err := si.Progress.IncrementDone(ctx, opts.ProjectID, 1); err != nil {
				applog.WithError(err).Debug("schema_indexer: IncrementDone failed (non-fatal)")
			}
		}
	}
	blurbStart := time.Now()
	blurbs, err := si.Blurber.Generate(ctx, inputs, progressCB)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "blurb generation: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: blurb generation: %w", err)
	}
	describingDur := time.Since(blurbStart)
	applog.WithField("elapsed", describingDur.String()).Info("schema_indexer: blurb generation complete")
	if failed := failedBlurbs(blurbs); len(failed) > 0 {
		applog.WithFields(applog.Fields{"count": len(failed), "tables": failed}).
			Warn("schema_indexer: tables left out of the index because their description failed; table search cannot return them")
	}

	// 5. Embed + upsert.
	embedStart := time.Now()
	if si.Progress != nil {
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseEmbedding); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase embedding failed")
		}
	}
	applog.Info("schema_indexer: phase=embedding")

	type idxBlurb struct {
		i     int
		blurb blurb.Output
	}
	var kept []idxBlurb
	texts := make([]string, 0, len(blurbs))
	var blurbIn, blurbOut int
	for i, b := range blurbs {
		if b.Err != nil || b.Blurb == "" {
			continue
		}
		kept = append(kept, idxBlurb{i: i, blurb: b})
		texts = append(texts, b.Blurb)
		blurbIn += b.InputTokens
		blurbOut += b.OutputTokens
	}

	// Stamp the running blurb-token totals onto the progress doc now (before
	// embed/upsert) so the dashboard can show "tokens spent on this
	// schema-index" without re-deriving it. One IncrementTokens call covers the
	// whole build because blurbs are generated in one parallel pass. Summed
	// over successful blurbs only (the loop above skips Err/empty entries).
	if si.Progress != nil && (blurbIn > 0 || blurbOut > 0) {
		if err := si.Progress.IncrementTokens(ctx, opts.ProjectID, blurbIn, blurbOut); err != nil {
			applog.WithError(err).Warn("schema_indexer: IncrementTokens failed (non-fatal)")
		}
	}

	// partialStats carries what the build already spent (blurb tokens + the
	// phases it completed), returned ALONGSIDE an error on the post-blurb
	// failure paths. The caller stamps it into the durable failure record, so a
	// run that dies in embed/upsert still preserves its token + phase-duration
	// audit data — the live progress doc is reset on the next run, so the
	// durable record is the only lasting home for it. embedding is included
	// only once that phase has a meaningful duration (success path).
	partialStats := func() *Stats {
		return &Stats{
			Blurbs:         len(kept),
			BlurbTokensIn:  blurbIn,
			BlurbTokensOut: blurbOut,
			Outcome:        models.SchemaIndexOutcomeRebuilt,
			Reason:         pass.Decision.Reason,
			Duration:       time.Since(start),
			PhaseDurations: phaseDurations(pass.Duration, map[string]time.Duration{
				models.SchemaIndexPhaseSchemaDiscovery:  schemaDiscoveryDur,
				models.SchemaIndexPhaseDescribingTables: describingDur,
			}),
		}
	}

	if len(texts) == 0 {
		return partialStats(), fmt.Errorf("schema_indexer: no usable blurbs to embed")
	}

	vectors, err := si.Embedder.Embed(ctx, texts)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "embed: "+err.Error())
		return partialStats(), fmt.Errorf("schema_indexer: embed: %w", err)
	}
	if len(vectors) != len(texts) {
		return partialStats(), fmt.Errorf("schema_indexer: embedder returned %d vectors for %d blurbs", len(vectors), len(texts))
	}

	items := make([]schema_retrieve.UpsertItem, 0, len(kept))
	for j, k := range kept {
		ref := refs[k.i]
		items = append(items, schema_retrieve.UpsertItem{
			Blurb: schema_retrieve.TableBlurb{
				Table:          ref.schema.TableName,
				Dataset:        ref.dataset,
				Blurb:          k.blurb.Blurb,
				Keywords:       opts.Keywords,
				RowCount:       ref.schema.RowCount,
				ColumnCount:    len(ref.schema.Columns),
				BlurbModel:     opts.BlurbModelLabel,
				EmbeddingModel: si.Embedder.ModelName(),
			},
			Vector: vectors[j],
		})
	}
	applog.WithFields(applog.Fields{"points": len(items)}).Info("schema_indexer: phase=qdrant_upsert")
	if err := si.Retriever.Upsert(ctx, opts.ProjectID, si.WarehouseID, items); err != nil {
		si.recordErr(ctx, opts.ProjectID, "qdrant upsert: "+err.Error())
		return partialStats(), fmt.Errorf("schema_indexer: qdrant upsert: %w", err)
	}
	// The tables just indexed, by dataset and the name the source gives
	// them, so a definition is kept only when every table it reads is among
	// them.
	indexed := make(map[gowarehouse.TableRef]string, len(items))
	for _, it := range items {
		ref := gowarehouse.TableRef{Dataset: it.Blurb.Dataset, Table: strings.TrimPrefix(it.Blurb.Table, it.Blurb.Dataset+".")}
		indexed[ref] = it.Blurb.Table
	}
	definitions, definitionsComplete := si.indexDefinitions(ctx, opts, indexed)

	// Record what this index was built from, now that it exists. The keys that
	// reached the CACHE are the ones discovery described — not the ones that
	// reached the vector store, which a failed description also leaves out, and
	// not the ones the source listed. The cache is what the completeness check
	// compares against, so it is the set that has to be recorded.
	cached := make(map[string]struct{}, len(schemas))
	for key := range schemas {
		cached[key] = struct{}{}
	}
	// Whether this index holds every table discovery described. It does not
	// when a description failed: the generator has a failure budget, so the
	// build succeeds with those tables cached but absent from the vector store
	// — unsearchable. They are in the cache, so the completeness check cannot
	// see them, and a baseline recorded over them would let every later run
	// skip while they stayed missing. Before this mechanism existed, an
	// ordinary re-index retried them.
	// Certified only when the index holds every table discovery described, the
	// cache now holds what it was built from, AND the source's business
	// definitions reached the index beside them — a definitions failure is
	// invisible to every comparison the next run makes, so a baseline recorded
	// over one would make it permanent.
	si.recordStructure(ctx, opts, pass, cached, len(items) == len(schemas) && cacheSaved && definitionsComplete)

	embeddingDur := time.Since(embedStart)
	applog.WithFields(applog.Fields{
		"tables":           len(items),
		"definitions":      definitions,
		"total_elapsed":    time.Since(start).String(),
		"blurb_tokens_in":  blurbIn,
		"blurb_tokens_out": blurbOut,
	}).Info("schema_indexer: BuildIndex complete")

	return &Stats{
		Tables:         len(items),
		Definitions:    definitions,
		Blurbs:         len(kept),
		Dropped:        len(schemas) - len(items),
		BlurbTokensIn:  blurbIn,
		BlurbTokensOut: blurbOut,
		Outcome:        models.SchemaIndexOutcomeRebuilt,
		Reason:         pass.Decision.Reason,
		Duration:       time.Since(start),
		PhaseDurations: phaseDurations(pass.Duration, map[string]time.Duration{
			models.SchemaIndexPhaseSchemaDiscovery:  schemaDiscoveryDur,
			models.SchemaIndexPhaseDescribingTables: describingDur,
			models.SchemaIndexPhaseEmbedding:        embeddingDur,
		}),
	}, nil
}

// phaseDurations adds the structural read to a run's phase durations, when it
// took one. Reported separately so the cost of DECIDING is visible beside the
// cost of the rebuild it was weighed against — which is the number anybody
// asking whether this mechanism pays for itself wants to see.
func phaseDurations(fingerprint time.Duration, phases map[string]time.Duration) map[string]time.Duration {
	if fingerprint > 0 {
		phases[models.SchemaIndexPhaseStructureFingerprint] = fingerprint
	}
	return phases
}

// indexDefinitions embeds and upserts the source's business definitions beside
// its tables. A definition reading a table that is not indexed — scoped out of
// the project, or not listed — is left out, and the ones kept carry the refs of
// the tables they read so search admits them only while those tables are
// admitted (see SearchAdmits). indexed maps a table, by dataset and the name
// the source gives it, to its indexed ref. Returns how many were indexed, and
// whether the index now holds every definition the source offers.
//
// Best-effort for the RUN. The tables are the index and the definitions enrich
// it: a failure to read or store them is logged and the build carries on,
// because failing it would leave the datasource "not ready" over context it can
// do without.
//
// But not best-effort for the BASELINE, which is why the second return value
// exists. A failure here leaves the definitions out of the index while
// everything the skip decision compares — tables, columns, credential, models,
// and the point count, which is read back from an index that does not hold them
// — matches what a complete run would have left. A baseline recorded over that
// makes every later ordinary re-index answer "no change" and never ask for the
// definitions again, so a failure that used to cost one run's definitions costs
// them until someone forces a rebuild. That is the transient-failure-made-
// permanent case the table path already guards against; this is the same guard
// for the definitions beside them. Absence is not failure: a source with no
// definitions, or none whose tables are all indexed, is complete.
func (si *SchemaIndexer) indexDefinitions(ctx context.Context, opts IndexOptions, indexed map[gowarehouse.TableRef]string) (int, bool) {
	if si.Definitions == nil {
		return 0, true
	}
	log := applog.WithField("warehouse_id", si.WarehouseID)
	defs, err := si.Definitions.BusinessDefinitions(ctx)
	if err != nil {
		log.WithError(err).Warn("schema_indexer: business definitions unavailable; indexing tables only")
		return 0, false
	}
	var kept []gowarehouse.BusinessDefinition
	var texts []string
	var dependsOn [][]string
	for _, d := range defs {
		if strings.TrimSpace(d.Name) == "" || !gowarehouse.IsDefinitionKind(d.Kind) {
			continue
		}
		refs, ok := indexedRefs(d.Tables, indexed)
		if !ok {
			continue
		}
		kept = append(kept, d)
		texts = append(texts, definitionBlurb(d))
		dependsOn = append(dependsOn, refs)
	}
	if len(kept) == 0 {
		return 0, true
	}
	vectors, err := si.Embedder.Embed(ctx, texts)
	if err != nil || len(vectors) != len(texts) {
		log.WithError(err).Warn("schema_indexer: embedding business definitions failed; indexing tables only")
		return 0, false
	}
	items := make([]schema_retrieve.UpsertItem, len(kept))
	for i, d := range kept {
		items[i] = schema_retrieve.UpsertItem{
			Blurb: schema_retrieve.TableBlurb{
				Table:          d.Name,
				Kind:           d.Kind,
				Blurb:          texts[i],
				Keywords:       opts.Keywords,
				EmbeddingModel: si.Embedder.ModelName(),
				DependsOn:      dependsOn[i],
			},
			Vector: vectors[i],
		}
	}
	if err := si.Retriever.Upsert(ctx, opts.ProjectID, si.WarehouseID, items); err != nil {
		log.WithError(err).Warn("schema_indexer: storing business definitions failed; indexing tables only")
		return 0, false
	}
	return len(items), true
}

// indexedRefs maps the tables a definition reads to their indexed refs, or
// reports false when one of them is not indexed.
func indexedRefs(tables []gowarehouse.TableRef, indexed map[gowarehouse.TableRef]string) ([]string, bool) {
	refs := make([]string, 0, len(tables))
	for _, t := range tables {
		ref, ok := indexed[t]
		if !ok {
			return nil, false
		}
		refs = append(refs, ref)
	}
	return refs, true
}

// definitionBlurb is the searchable text of a business definition: what it is
// called, what kind it is, the source's own formula and description.
func definitionBlurb(d gowarehouse.BusinessDefinition) string {
	text := fmt.Sprintf("%s %q, defined by the source as: %s", d.Kind, d.Name, d.Expression)
	if desc := strings.TrimSpace(d.Description); desc != "" {
		text += ". " + desc
	}
	return text
}

// retractCatalog withdraws whatever a previous run indexed for this
// datasource, for use when the current run has established there is nothing
// usable to replace it with.
//
// Best-effort by design. It runs on a failing path, so an error here is logged
// rather than returned: replacing the reason the run failed with the reason
// the cleanup failed would hide the problem the operator needs to see. What it
// must not do is nothing at all — stale points and stale refs together are
// exactly what makes a removed item keep answering.
func (si *SchemaIndexer) retractCatalog(ctx context.Context, projectID string) {
	if si.Retriever != nil {
		if err := si.Retriever.DeleteWarehousePoints(ctx, projectID, si.WarehouseID); err != nil {
			applog.WithError(err).Warn("schema_indexer: could not clear this datasource's prior vector points; removed items may stay searchable until the next successful index")
		}
	}
	if cc, ok := si.Cache.(CatalogCache); ok && si.WarehouseHash != "" {
		if err := cc.SaveCatalog(ctx, projectID, si.WarehouseID, si.WarehouseHash, nil, nil); err != nil {
			applog.WithError(err).Warn("schema_indexer: could not retract this datasource's cached catalog; removed items may stay authorised until the next successful index")
		}
	}
}

// failedBlurbs names each table whose description failed (an error or an
// empty reply) with its reason. Those tables are left out of the index —
// under the generator's failure budget the build still succeeds — so
// without this the only trace is the dropped count.
func failedBlurbs(blurbs []blurb.Output) []string {
	var failed []string
	for _, b := range blurbs {
		switch {
		case b.Err != nil:
			failed = append(failed, b.Table+": "+b.Err.Error())
		case b.Blurb == "":
			failed = append(failed, b.Table+": empty description")
		}
	}
	return failed
}

// indexableCatalogItems keeps what is worth indexing and counts what is not.
//
// Each exclusion has its own reason. An item the credential cannot query is
// real and catalogued at the source, but indexing it would only produce
// queries that fail. An item with no ref could never be written into a query.
// An item with no text has nothing to embed, so it would match everything or
// nothing.
//
// An item with no KIND is the subtle one, and the most damaging. The empty
// kind is reserved for tables, so such an item indexes happily and is then
// filtered against the table schema map — which a catalog source has none of
// — and every hit for it is discarded. The datasource finishes indexing as
// ready and returns nothing, with no error at any layer. Dropping it here
// turns that into a count, and into a failed run when it is all of them.
//
// A duplicate ref is dropped rather than overwriting, so the first
// description of an item wins deterministically.
func indexableCatalogItems(items []gowarehouse.CatalogItem) (kept []gowarehouse.CatalogItem, dropped int) {
	seen := make(map[string]bool, len(items))
	kept = make([]gowarehouse.CatalogItem, 0, len(items))
	for _, it := range items {
		if it.Kind == gowarehouse.ItemKindTable ||
			it.Ref == "" || it.Text == "" || !it.Queryable() || seen[it.Ref] {
			continue
		}
		seen[it.Ref] = true
		kept = append(kept, it)
	}
	return kept, len(items) - len(kept)
}

// saveCatalogCache records what this run indexed, so consumers can tell a live
// catalog item from one left behind by a datasource that has since changed.
//
// Best-effort: a failure leaves a usable index that consumers treat as
// unindexed until the next run, which is the safe direction. It takes the whole
// catalog as well as the indexed subset because the dimensions are a judgement
// over both — see dimensionRefs.
// Returns whether the cache now HOLDS what was indexed, which the caller needs
// in order to decide whether this index may be recorded as reusable. The save
// clears the previous row before writing the new one, so a failure can leave
// the OLD refs and dimensions standing — and a later run checking only that
// SOME refs exist would reuse that mismatched catalog indefinitely.
func (si *SchemaIndexer) saveCatalogCache(ctx context.Context, projectID string, catalog, indexed []gowarehouse.CatalogItem) bool {
	cc, ok := si.Cache.(CatalogCache)
	if !ok || si.WarehouseHash == "" {
		// No catalog cache to write, so there is nothing that can be stale.
		return true
	}
	refs := make([]string, 0, len(indexed))
	for _, it := range indexed {
		refs = append(refs, it.Ref)
	}
	if err := cc.SaveCatalog(ctx, projectID, si.WarehouseID, si.WarehouseHash, refs, dimensionRefs(catalog, indexed)); err != nil {
		applog.WithError(err).Warn("schema_indexer: catalog cache save failed; consumers will treat this datasource as unindexed until the next run, and this index will not be recorded as reusable")
		return false
	}
	return true
}

// dimensionRefs is the subset of indexed refs that identify or group rows.
//
// It exists because a catalog's names do not say which kind an item is — a GA4
// custom metric and a custom event-scoped dimension are both
// customEvent:<name> — and anything asking "could this field bind two sources?"
// must not answer yes about a measure.
//
// Derived from the WHOLE catalog rather than from the indexable subset, which
// is deduplicated by ref and keeps the first item it saw: a source that listed
// a metric before a dimension of the same name would otherwise decide this by
// its own ordering. A ref the source gives more than one kind is left out
// entirely — it is calling one name two things, and neither answer is safe to
// hand to something deciding whether a field identifies a record.
//
// Intersected with what was indexed, in that order, so the result is stable and
// never names an item nothing can read: a dimension the credential cannot query
// is dropped upstream and must not reappear here.
func dimensionRefs(catalog, indexed []gowarehouse.CatalogItem) []string {
	kinds := make(map[string]map[string]bool, len(catalog))
	for _, it := range catalog {
		if it.Ref == "" {
			continue
		}
		if kinds[it.Ref] == nil {
			kinds[it.Ref] = map[string]bool{}
		}
		kinds[it.Ref][it.Kind] = true
	}

	out := make([]string, 0, len(indexed))
	for _, it := range indexed {
		k := kinds[it.Ref]
		if len(k) == 1 && k[gowarehouse.ItemKindDimension] {
			out = append(out, it.Ref)
		}
	}
	return out
}

// buildCatalogIndex is BuildIndex for a source that describes itself with a
// catalog of items instead of a set of tables.
//
// It is a separate path rather than a branch threaded through the table path
// because the two share only their last step. There is no discovery leg (the
// source has none, and asking it to list tables fails), and no blurb leg (the
// source ships its own descriptions, so an LLM pass would spend tokens
// rewriting text that is already better than what it would produce, and make
// indexing non-idempotent for no gain).
//
// Everything from embedding onwards is deliberately the same as the table
// path, including clearing only this warehouse's points, so a catalog source
// coexists with warehouses in one project collection.
func (si *SchemaIndexer) buildCatalogIndex(ctx context.Context, opts IndexOptions, start time.Time) (*Stats, error) {
	if si.Progress != nil {
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseSchemaDiscovery); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase schema_discovery failed")
		}
	}
	applog.Info("schema_indexer: phase=read_catalog")

	items, err := si.Catalog.Catalog(ctx)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "read catalog: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: read catalog: %w", err)
	}

	// Decide whether there is anything to rebuild. Free here, unlike the table
	// path: the catalog IS this source's structure and the run has just read
	// it, so the comparison costs one hash and no traffic at all. What it saves
	// is the embedding pass and the upsert — this path never generates
	// descriptions, because the source ships its own.
	pass := si.catalogDecision(ctx, opts, items)
	if pass.Decision.Skip {
		return si.reuseIndex(ctx, opts, pass, start), nil
	}
	if err := si.beforeRebuild(ctx, opts, pass); err != nil {
		return nil, err
	}

	indexable, dropped := indexableCatalogItems(items)

	applog.WithFields(applog.Fields{
		"catalog_items": len(items),
		"indexable":     len(indexable),
		"dropped":       dropped,
	}).Info("schema_indexer: catalog read")

	if len(indexable) == 0 {
		// An empty index is not a usable source, and returning success here
		// would leave the datasource reporting "ready" with nothing in it —
		// the model would then never retrieve anything from it and no error
		// would say why.
		// Failing is not enough on its own. This run has established that the
		// source currently offers nothing usable, so whatever a previous run
		// indexed is no longer true. Leaving it would keep every consumer
		// treating removed or now-inaccessible items as current, and the
		// failure the operator sees would not describe what the system is
		// still doing. Retract first, then fail.
		si.retractCatalog(ctx, opts.ProjectID)
		si.recordErr(ctx, opts.ProjectID, "catalog contained no indexable items")
		return nil, fmt.Errorf("schema_indexer: catalog contained no indexable items (%d returned, all unusable) — check the credential's access to this source", len(items))
	}

	if si.Progress != nil {
		if err := si.Progress.SetTotals(ctx, opts.ProjectID, len(indexable)); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetTotals failed")
		}
	}

	dims, err := resolveEmbeddingDimensions(ctx, si.Embedder)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "resolve dimensions: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: resolve dimensions: %w", err)
	}
	applog.WithField("dimensions", dims).Info("schema_indexer: phase=ensure_collection")
	if err := si.Retriever.EnsureCollection(ctx, opts.ProjectID, dims); err != nil {
		si.recordErr(ctx, opts.ProjectID, "ensure collection: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: ensure collection: %w", err)
	}
	if err := si.Retriever.DeleteWarehousePoints(ctx, opts.ProjectID, si.WarehouseID); err != nil {
		si.recordErr(ctx, opts.ProjectID, "clear warehouse points: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: clear warehouse points: %w", err)
	}

	if si.Progress != nil {
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseEmbedding); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase embedding failed")
		}
	}
	applog.Info("schema_indexer: phase=embedding")

	texts := make([]string, 0, len(indexable))
	for _, it := range indexable {
		texts = append(texts, it.Text)
	}
	vectors, err := si.Embedder.Embed(ctx, texts)
	if err != nil {
		si.recordErr(ctx, opts.ProjectID, "embed: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: embed: %w", err)
	}
	if len(vectors) != len(texts) {
		return nil, fmt.Errorf("schema_indexer: embedder returned %d vectors for %d catalog items", len(vectors), len(texts))
	}

	points := make([]schema_retrieve.UpsertItem, 0, len(indexable))
	for i, it := range indexable {
		points = append(points, schema_retrieve.UpsertItem{
			Blurb: schema_retrieve.TableBlurb{
				// The ref is what a query must name, stored verbatim. No
				// dataset qualification: this source has none, and prefixing
				// one would store a name it does not have.
				Table:          it.Ref,
				Kind:           it.Kind,
				Blurb:          it.Text,
				Keywords:       opts.Keywords,
				EmbeddingModel: si.Embedder.ModelName(),
			},
			Vector: vectors[i],
		})
	}

	applog.WithField("points", len(points)).Info("schema_indexer: phase=qdrant_upsert")
	if err := si.Retriever.Upsert(ctx, opts.ProjectID, si.WarehouseID, points); err != nil {
		si.recordErr(ctx, opts.ProjectID, "qdrant upsert: "+err.Error())
		return nil, fmt.Errorf("schema_indexer: qdrant upsert: %w", err)
	}
	// Record what this source currently offers. The vector index alone
	// cannot answer "is this datasource indexed, and with what?" — a
	// consumer reading it has no way to tell a live point from one left
	// behind by a datasource that was since removed, because re-indexing
	// only clears the warehouses it still indexes. The cache entry, keyed by
	// the current config hash, is that authority.
	//
	// After the upsert, deliberately: this entry is what makes the points
	// findable, so writing it first and then failing to upsert would advertise
	// an index that is not there.
	//
	// A failure FAILS the run, for the reason the table path fails: the save
	// clears the previous entry before writing the new one, so a failure in the
	// clear leaves the PREVIOUS catalog's refs standing — under the same
	// configuration hash, beside points that have just been replaced. A
	// consumer would then read an item this source no longer offers as current,
	// or reject one it does. (A failure after the clear leaves no entry at all,
	// which reads as unindexed and is the safe direction — but nothing here can
	// tell the two apart, and only one of them is safe.) Re-indexing no longer
	// empties the cache up front, so there is no longer a wipe making this
	// harmless.
	if !si.saveCatalogCache(ctx, opts.ProjectID, items, indexable) {
		msg := "could not replace this datasource's cached catalog, so the previous one may still be standing beside an index that has been replaced"
		si.recordErr(ctx, opts.ProjectID, msg)
		return nil, fmt.Errorf("schema_indexer: %s", msg)
	}

	// And what it was built from. A catalog source has one cache row rather
	// than one per table, so nothing here can be undescribed: the items either
	// reached the index or were dropped as unusable, and a dropped item is
	// recorded in the structure exactly as the source reported it.
	si.recordStructure(ctx, opts, pass, pass.Read.Keys(), true)

	// Close out progress. The catalog path has no per-item leg to report
	// against — one metadata read, one embedding batch, one upsert — so the
	// counter completes in a single step rather than climbing. Leaving it
	// unset is the one thing that would be wrong: the run finishes and the
	// progress UI keeps showing 0 of N, which reads as a stalled index rather
	// than a finished one.
	if si.Progress != nil {
		if err := si.Progress.SetCounters(ctx, opts.ProjectID, len(points), len(points)); err != nil {
			applog.WithError(err).Warn("schema_indexer: completing catalog progress counters failed (non-fatal)")
		}
	}

	applog.WithFields(applog.Fields{
		"items":         len(points),
		"dropped":       dropped,
		"total_elapsed": time.Since(start).String(),
	}).Info("schema_indexer: BuildIndex complete (catalog)")

	return &Stats{
		Tables:         len(points),
		Dropped:        dropped,
		Outcome:        models.SchemaIndexOutcomeRebuilt,
		Reason:         pass.Decision.Reason,
		Duration:       time.Since(start),
		PhaseDurations: phaseDurations(pass.Duration, map[string]time.Duration{}),
	}, nil
}

// catalogDecision is structureDecision for a catalog-shaped source: the same
// comparison over the item list the run has already read.
//
// Separate from structureDecision because there is nothing to READ — the items
// are in hand — and threading "here is the structure already" through a method
// whose job is to go and get it would make both harder to follow than either.
// Everything after the read is shared: the same recorded structure, the same
// conditions, the same pure Decide.
func (si *SchemaIndexer) catalogDecision(ctx context.Context, opts IndexOptions, items []gowarehouse.CatalogItem) structurePass {
	if si.Fingerprints == nil || si.WarehouseHash == "" {
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}}
	}
	fp := FingerprintCatalog(items)
	read := StructureRead{Source: FingerprintSourceCatalog}
	for _, t := range fp.Tables {
		read.Tables = append(read.Tables, TableStructure{Key: t.Key})
	}
	if si.Force {
		return structurePass{Decision: Decision{Reason: ReasonForced}, Read: read, Current: fp}
	}

	stored, err := si.Fingerprints.Find(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not read the recorded catalog structure; rebuilding")
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}, Read: read, Current: fp}
	}
	if stored == nil {
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}, Read: read, Current: fp}
	}

	in := DecisionInputs{
		Current:               fp,
		BlurbModel:            opts.BlurbModelLabel,
		EmbeddingModel:        si.embeddingIdentity(opts),
		CredentialFingerprint: opts.CredentialFingerprint,
		CatalogShaped:         true,
		Stored: &Baseline{
			Fingerprint: Fingerprint{
				Overall: stored.OverallHash,
				Tables:  stored.TableHashes,
				Source:  stored.Source,
			},
			BlurbModel:            stored.BlurbModel,
			EmbeddingModel:        stored.EmbeddingModel,
			CredentialFingerprint: stored.CredentialFingerprint,
			Points:                stored.IndexedPoints,
		},
	}
	count, err := si.Retriever.CountWarehousePoints(ctx, opts.ProjectID, si.WarehouseID)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not count this datasource's indexed points; rebuilding")
		return structurePass{Decision: Decision{Reason: ReasonNoPoints}, Read: read, Current: fp, Stored: stored}
	}
	in.PointCount = count

	refs, err := CatalogRefsFor(ctx, si.Cache, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not read this datasource's cached catalog; rebuilding")
		return structurePass{Decision: Decision{Reason: ReasonCacheEmpty}, Read: read, Current: fp, Stored: stored}
	}
	in.CatalogRowPresent = len(refs) > 0

	decision := Decide(in)
	si.logDecision(decision, in, 0)
	return structurePass{
		Decision: decision, Read: read, Current: fp, Stored: stored,
		Points: count, Objects: int(count), //nolint:gosec // see structurePass.Objects
	}
}

// resolveSchemas returns the TableSchema map to index, tagging whether
// it came from the cache. The cache is strictly best-effort: Find
// errors degrade to a fresh discovery (logged + continue) and Save
// errors don't fail the run (the next run just rediscovers).
//
// allowCache is false whenever a structural comparison is in play, and that is
// the whole of the interaction between the two mechanisms. The cache may only
// stand in for a fresh read when something has established that the source's
// structure has not moved — and when something has established that, this run
// is skipping entirely rather than rebuilding from the cache. So on the rebuild
// path the warehouse is re-read, which is what a rebuild means.
//
// Without that rule the cache would quietly become the default answer on every
// Re-index: the destructive cache wipe that used to precede the run is what
// made this path unreachable except on a crash recovery, and a run that
// answered from the cache would rebuild descriptions and vectors from a
// catalogue it never re-read.
//
// Extracted as its own method so it can be unit-tested without a live
// Qdrant — the rest of BuildIndex needs a real *schema_retrieve.Retriever.
func (si *SchemaIndexer) resolveSchemas(ctx context.Context, opts IndexOptions, allowCache bool) (schemas map[string]models.TableSchema, fromCache, cacheSaved bool, err error) {
	// Two different questions, and conflating them breaks the cache for good.
	//
	// cacheActive is whether this datasource HAS a cache to write — it is what
	// decides whether a fresh discovery is stored. allowCache is whether the
	// cache may ANSWER for a fresh read, which a structural comparison takes
	// away on the rebuild path. Gating the save on allowCache too would mean a
	// rebuild never repopulated the cache: every later run would then find it
	// empty, rebuild again, and the completeness check would have nothing to
	// heal towards. (It did, until an integration test over a real store caught
	// it — a rebuild left the cache exactly as short as it found it.)
	cacheActive := si.Cache != nil && si.WarehouseHash != ""

	if cacheActive && allowCache {
		hit, cacheErr := si.Cache.Find(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
		if cacheErr != nil {
			applog.WithError(cacheErr).Warn("schema_indexer: schema-cache lookup failed; falling through to fresh discovery")
		} else if len(hit) > 0 {
			// The index this run produces is built on these rows, so the run
			// is a use of them and their retention runs from here. It matters
			// most on the path that reaches this at all: a retry preserves
			// the cache, so an index run that failed long ago and is retried
			// now would otherwise finish `ready` on rows still dated from the
			// original attempt — and have them reaped shortly afterwards,
			// leaving a project that reports ready and cannot run.
			TouchCache(ctx, si.Cache, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
			applog.WithField("tables", len(hit)).Info("schema_indexer: schema cache hit — skipping catalog pass")
			return hit, true, true, nil
		}
	}

	discovered, err := si.Discovery.DiscoverSchemas(ctx)
	if err != nil {
		return nil, false, false, err
	}
	// A rebuild that cannot replace the cache FAILS. It used to be
	// best-effort — "the index is built from the schemas in hand and the next
	// run rediscovers" — and that was safe only because the re-index wiped the
	// cache before the run: a failed save then left NO rows.
	//
	// It no longer wipes, so a failed save leaves the PREVIOUS rows in place,
	// and the save clears them before writing. Finishing the run would publish
	// fresh vectors over stale samples under an unchanged configuration hash,
	// which the cache's readers serve immediately — so a credential replaced
	// with a more restricted one would go on handing the model rows the new one
	// may not read, with the project reporting ready. Declining to certify the
	// index is not enough: that only stops a FUTURE run reusing it.
	//
	// Failing is the restoration of the property the wipe used to provide, not
	// a new strictness. The next re-index rediscovers from nothing.
	if cacheActive && len(discovered) > 0 {
		if err := si.Cache.Save(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash, discovered); err != nil {
			return nil, false, false, fmt.Errorf(
				"could not replace this datasource's cached schema, so the previous one — including its sample rows — would have been left in place under a rebuilt index: %w", err)
		}
	}
	return discovered, false, true, nil
}

func (si *SchemaIndexer) recordErr(ctx context.Context, projectID, msg string) {
	if si.Progress == nil {
		return
	}
	if err := si.Progress.RecordError(ctx, projectID, msg); err != nil {
		applog.WithError(err).Debug("schema_indexer: RecordError failed (non-fatal)")
	}
}

// datasetFromQualified extracts the dataset component from a qualified
// schema-map key. The key is "dataset.table" for single-project warehouses
// and "dataproject.dataset.table" for cross-project BigQuery, so the dataset
// is always the segment immediately before the table — between the last two
// dots, or before the only dot. Returns "" for a bare (dot-less) name.
// Dependency-free (no strings.Split) since this runs per table in the
// indexing hot loop.
func datasetFromQualified(s string) string {
	last, prev := -1, -1
	for i := 0; i < len(s); i++ {
		if s[i] == '.' {
			prev, last = last, i
		}
	}
	if last < 0 {
		return ""
	}
	return s[prev+1 : last]
}

// ---------------------------------------------------------------------------
// Deciding whether there is anything to rebuild
// ---------------------------------------------------------------------------

// fingerprintingActive reports whether this run can compare the source's
// structure against what the last index was built from. All three collaborators
// are needed: something to read the structure, somewhere it was recorded, and
// the configuration hash that says which record is current.
//
// Inactive restores the behaviour that preceded the mechanism — every run
// rebuilds — which is the correct default for a caller that has not wired it.
func (si *SchemaIndexer) fingerprintingActive() bool {
	return si.Fingerprinter != nil && si.Fingerprints != nil && si.WarehouseHash != ""
}

// structurePass is what the structural read established: what to do, the
// structure it read (empty when it did not read one), the record it compared
// against (nil when there was none) and how long it took.
type structurePass struct {
	Decision Decision
	Read     StructureRead
	Stored   *models.SchemaFingerprintEntry
	Duration time.Duration
	// Points is how many vector points this datasource had when the decision
	// was taken.
	Points uint64
	// Objects is how many INDEXED OBJECTS a reused run should report, which is
	// not the same number.
	//
	// A rebuilt table-shaped run reports its tables and counts its business
	// definitions separately, while the point count includes both — so a
	// datasource with 100 tables and 20 definitions would report 100 after a
	// rebuild and 120 after reusing the same index. The cached table keys are
	// the right count there, and they have already been read for the
	// completeness check. A catalog-shaped source has no definitions and no
	// table rows, so its point count IS its object count.
	Objects int
	// PreviousColumns are the cached columns of the tables that changed, read
	// at the moment the decision was taken.
	//
	// Read HERE and not where the change record is written, because by then the
	// rebuild has already replaced those rows with the new columns — a save
	// clears a datasource's cache before writing it — so the diff would come
	// out empty and every column change would be recorded as no column change.
	// Bounded to the tables that actually changed, and to the number the record
	// can carry.
	PreviousColumns map[string][]models.ColumnInfo
	// Current is the fingerprint the decision compared, and the one a
	// successful run records.
	//
	// Carried rather than recomputed from Read, because for a catalog-shaped
	// source the two are not the same function: its structure is hashed from
	// the items' kinds and availability, which Read does not carry. Recomputing
	// would store a hash the next run's comparison could never match, and the
	// datasource would rebuild on every run with nothing to show why.
	Current Fingerprint
}

// structureDecision reads the source's structure and decides whether this run
// has anything to rebuild.
//
// It never returns an error: every failure here is
// a reason to rebuild, which is what the run would have done anyway, and
// failing the run on a pass whose whole purpose is to SAVE work would be the
// worst of both. A failed read is logged and the rebuild then produces the
// curated message an operator can act on — discovery's own "no tables
// discovered; N of M dataset(s) failed to list: …" is far more useful than
// anything this pass could say.
func (si *SchemaIndexer) structureDecision(ctx context.Context, opts IndexOptions) structurePass {
	if !si.fingerprintingActive() {
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}}
	}
	start := time.Now()
	if si.Progress != nil {
		if err := si.Progress.SetPhase(ctx, opts.ProjectID, models.SchemaIndexPhaseStructureFingerprint); err != nil {
			applog.WithError(err).Warn("schema_indexer: SetPhase structure_fingerprint failed")
		}
	}

	read, err := si.Fingerprinter.ReadStructure(ctx)
	if err != nil {
		applog.WithError(err).WithField("warehouse_id", si.WarehouseID).
			Warn("schema_indexer: could not read the source's structure; rebuilding (the rebuild will report why the source is unreachable)")
		return structurePass{Decision: Decision{Reason: ReasonNoStructure}, Duration: time.Since(start)}
	}

	// A forced rebuild reads the structure but does NOT compare it. The
	// operator has said to rebuild regardless, so the comparison is not wanted
	// — but the READ is, because the rebuild has to record what it built from.
	//
	// It used to skip the read too, to save a table-by-table walk on a source
	// with no bulk capability. That was the wrong trade twice over: the run is
	// about to pay for a full discovery with samples and an LLM pass, against
	// which one metadata read is a rounding error — and without it the forced
	// rebuild left the PREVIOUS record standing, describing an index that no
	// longer exists. A warehouse that moved, was force-rebuilt, and later
	// returned to its earlier shape would then match that stale record and skip
	// over an index built from something else.
	if si.Force {
		applog.WithField("warehouse_id", si.WarehouseID).
			Info("schema_indexer: rebuild forced; the structure is read to record it, not to compare it")
		return structurePass{
			Decision: Decision{Reason: ReasonForced}, Read: read,
			Current: read.Fingerprint(), Duration: time.Since(start),
		}
	}

	in := DecisionInputs{
		Current:               read.Fingerprint(),
		BlurbModel:            opts.BlurbModelLabel,
		EmbeddingModel:        si.embeddingIdentity(opts),
		CredentialFingerprint: opts.CredentialFingerprint,
		CatalogShaped:         si.Catalog != nil,
	}

	// The recorded structure. Its absence is the answer on its own: nothing is
	// known, so nothing may be assumed, and no cache complaint is possible
	// either (the two questions need the same record).
	stored, err := si.Fingerprints.Find(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not read the recorded structure; rebuilding")
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}, Read: read, Current: in.Current, Duration: time.Since(start)}
	}
	if stored == nil {
		return structurePass{Decision: Decision{Reason: ReasonNoBaseline}, Read: read, Current: in.Current, Duration: time.Since(start)}
	}
	in.Stored = &Baseline{
		Fingerprint: Fingerprint{
			Overall: stored.OverallHash,
			Tables:  stored.TableHashes,
			Source:  stored.Source,
		},
		BlurbModel:            stored.BlurbModel,
		EmbeddingModel:        stored.EmbeddingModel,
		CredentialFingerprint: stored.CredentialFingerprint,
		Points:                stored.IndexedPoints,
	}

	// The remaining two conditions are reads of their own, and both are cheap:
	// a point count, and a projection of the cached keys. They are gathered
	// unconditionally rather than lazily per condition because Decide is a pure
	// function over them — which is what makes the ordering of the checks, and
	// the reason an operator reads, testable without any of this.
	if count, err := si.Retriever.CountWarehousePoints(ctx, opts.ProjectID, si.WarehouseID); err != nil {
		applog.WithError(err).Warn("schema_indexer: could not count this datasource's indexed points; rebuilding")
		return structurePass{Decision: Decision{Reason: ReasonNoPoints}, Read: read, Current: in.Current, Stored: stored, Duration: time.Since(start)}
	} else {
		in.PointCount = count
	}
	points := in.PointCount
	// A catalog source's points ARE its objects; a table-shaped one's are
	// overwritten below with its cached table count.
	objects := int(points) //nolint:gosec // a point count cannot exceed int here

	if si.Catalog != nil {
		refs, err := CatalogRefsFor(ctx, si.Cache, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
		if err != nil {
			applog.WithError(err).Warn("schema_indexer: could not read this datasource's cached catalog; rebuilding")
			return structurePass{Decision: Decision{Reason: ReasonCacheEmpty}, Read: read, Current: in.Current, Stored: stored, Duration: time.Since(start)}
		}
		in.CatalogRowPresent = len(refs) > 0
	} else if si.Cache != nil {
		cached, err := si.Cache.CachedKeys(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash)
		if err != nil {
			applog.WithError(err).Warn("schema_indexer: could not read this datasource's cached table keys; rebuilding")
			return structurePass{Decision: Decision{Reason: ReasonCacheEmpty}, Read: read, Current: in.Current, Stored: stored, Duration: time.Since(start)}
		}
		in.CachedKeys = cached
		objects = len(cached)
	}

	decision := Decide(in)
	si.logDecision(decision, in, time.Since(start))
	return structurePass{
		Decision: decision, Read: read, Current: in.Current, Stored: stored,
		PreviousColumns: si.previousColumns(ctx, opts, decision),
		Duration:        time.Since(start), Points: points, Objects: objects,
	}
}

// previousColumns reads the cached columns of the tables that changed, while
// the cache still holds them.
//
// Best-effort and bounded twice: to the tables the comparison says moved, and
// to the number the change record can carry. A failure costs the record its
// column-level detail and nothing else — the table names are still exact, and
// the record says the columns are unknown rather than claiming none changed.
func (si *SchemaIndexer) previousColumns(ctx context.Context, opts IndexOptions, d Decision) map[string][]models.ColumnInfo {
	if d.Reason != ReasonStructureChanged || len(d.Delta.Changed) == 0 {
		return nil
	}
	reader, ok := si.Cache.(SchemaColumnReader)
	if !ok {
		return nil
	}
	changed := d.Delta.Changed
	if len(changed) > maxRecordedChangeTables {
		changed = changed[:maxRecordedChangeTables]
	}
	previous, err := reader.ColumnsFor(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash, changed)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not read the previous columns of the changed tables; the change will be recorded without its column detail")
		return nil
	}
	return previous
}

// beforeRebuild retires the previous structure record, then runs the caller's
// pre-rebuild hook — recording a failure of either on the run's progress so the
// dashboard reports it rather than only the exit code.
//
// # Why the record goes first
//
// It describes the cache and the index this rebuild is about to replace, and
// the replacement is not atomic: discovery rewrites the cached schemas, and the
// descriptions and vectors follow minutes or hours later. A run interrupted in
// that window — an evicted pod, an OOM — leaves a record vouching for an index
// that is gone and a cache that has been replaced.
//
// That combination reads as healthy. The structure matches, the previous run's
// points are all still there, and the cache is complete, so the next run
// reuses — over sample rows the interrupted run read, which is the one thing
// the record exists to rule out. Enough for a leak: a credential swapped for a
// wider one, a run killed mid-rebuild, the credential swapped back, and every
// check passes while the cache holds rows the restored credential may not read.
//
// Retiring it first costs one delete and makes the invariant unconditional: a
// baseline exists only when a completed run vouched for it. Nothing is lost by
// going early — everything the change record needs was read when the decision
// was taken and is carried in memory.
//
// A delete that fails FAILS the run, before anything has been mutated. The
// alternative is to rebuild with the stale record standing, which is the state
// this exists to prevent.
//
// # Why the change record is written here too
//
// A detected change is a fact about the WAREHOUSE, not about the rebuild it
// triggered, and the rebuild can fail: a dataset that will not list, a model
// that will not answer, an embedding endpoint that is down. Written at the end
// of a successful run, the fact was lost whenever the run did not reach the
// end — and since the baseline has just been retired, the retry compares
// nothing and records nothing either, so the history was permanently missing
// the entry explaining why the warehouse looks different.
//
// After the retirement rather than before it, so the two cannot combine into a
// duplicate: a retirement that fails stops the run with the baseline intact,
// and the retry then detects the same change and records it exactly once.
func (si *SchemaIndexer) beforeRebuild(ctx context.Context, opts IndexOptions, pass structurePass) error {
	if si.Fingerprints != nil && si.WarehouseHash != "" {
		if err := si.Fingerprints.Clear(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash); err != nil {
			msg := fmt.Sprintf("could not retire the previous structure record before rebuilding, so a run interrupted mid-rebuild would leave it vouching for an index this one replaces: %v", err)
			si.recordErr(ctx, opts.ProjectID, msg)
			return fmt.Errorf("schema_indexer: %s", msg)
		}
	}
	if pass.Decision.Reason == ReasonStructureChanged && pass.Decision.Delta.Any() {
		si.recordChange(ctx, opts, pass)
	}
	if si.BeforeRebuild == nil {
		return nil
	}
	if err := si.BeforeRebuild(ctx); err != nil {
		si.recordErr(ctx, opts.ProjectID, err.Error())
		return fmt.Errorf("schema_indexer: %w", err)
	}
	return nil
}

// logDecision says what the run decided and why, at the level the reason
// deserves.
//
// The partial-cache case is the only Warn. Three ordinary actions empty a
// datasource's cache — an operator clearing it, a table-scope change, the idle
// retention reclaiming an unused project — and each is followed by exactly the
// rebuild this chose, so warning about them would bury the one case that should
// never happen: a reap that split a datasource, leaving a cache that reads as
// complete to every other consumer.
func (si *SchemaIndexer) logDecision(d Decision, in DecisionInputs, took time.Duration) {
	log := applog.WithFields(applog.Fields{
		"warehouse_id": si.WarehouseID,
		"reason":       d.Reason,
		"tables":       len(in.Current.Tables),
		"elapsed":      took.String(),
	})
	switch {
	case d.Skip:
		log.Info("schema_indexer: no structural change — nothing to rebuild")
	case d.Reason == ReasonCacheIncomplete:
		applog.WithFields(applog.Fields{
			"warehouse_id":  si.WarehouseID,
			"missing_count": d.MissingCount,
			"missing_keys":  d.MissingKeys,
			"cached":        len(in.CachedKeys),
		}).Warn("schema_indexer: the schema cache holds only part of what this datasource's index was built from, so it is being rebuilt rather than reused; this is what an interrupted cache reap leaves behind")
	case d.Reason == ReasonStructureChanged:
		applog.WithFields(applog.Fields{
			"warehouse_id": si.WarehouseID,
			"added":        len(d.Delta.Added),
			"removed":      len(d.Delta.Removed),
			"changed":      len(d.Delta.Changed),
			"elapsed":      took.String(),
		}).Info("schema_indexer: the source's structure has changed; rebuilding")
	default:
		log.Info("schema_indexer: rebuilding")
	}
}

// reuseIndex finishes a run that found nothing to rebuild.
//
// Four things happen, and each is part of being honest about what the run did
// rather than bookkeeping:
//
//   - the retention slides, because this run NEEDED the cached schemas: it
//     answered from them instead of rebuilding, and a run that reuses a cache
//     is a use of it;
//   - validated_at is refreshed, which records that the structure was checked
//     and still matched, without moving computed_at (the structure has not been
//     re-read, it has been re-confirmed);
//   - the progress counters are completed, because a run that finishes with the
//     bar at 0 of N reads as a stalled index rather than a finished one; and
//   - the stats say reused, with the kept point count as the objects indexed —
//     they ARE indexed, this run simply did not put them there.
func (si *SchemaIndexer) reuseIndex(ctx context.Context, opts IndexOptions, pass structurePass, start time.Time) *Stats {
	d, points, fingerprintDur := pass.Decision, pass.Objects, pass.Duration
	TouchCache(ctx, si.Cache, opts.ProjectID, si.WarehouseID, si.WarehouseHash)

	if err := si.Fingerprints.Validate(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash, opts.RunID); err != nil {
		// Best-effort: the index is correct and the operator asked for nothing
		// more. A failure here only means the next run cannot tell how long
		// this structure has been confirmed, which is the cadence question and
		// not this one.
		applog.WithError(err).Warn("schema_indexer: could not refresh when this datasource's structure was last confirmed")
	}

	if si.Progress != nil {
		if err := si.Progress.SetCounters(ctx, opts.ProjectID, points, points); err != nil {
			applog.WithError(err).Warn("schema_indexer: completing the progress counters for a reused index failed (non-fatal)")
		}
	}

	applog.WithFields(applog.Fields{
		"warehouse_id":  si.WarehouseID,
		"objects":       points,
		"points":        pass.Points,
		"total_elapsed": time.Since(start).String(),
	}).Info("schema_indexer: BuildIndex complete (index reused — no structural change)")

	return &Stats{
		Tables:   points,
		Outcome:  models.SchemaIndexOutcomeReused,
		Reason:   d.Reason,
		Duration: time.Since(start),
		PhaseDurations: map[string]time.Duration{
			models.SchemaIndexPhaseStructureFingerprint: fingerprintDur,
		},
	}
}

// recordStructure writes what this run built its index from, and — when a
// recorded structure was there to compare against and had moved — appends the
// change it found.
//
// Called only on success, so a stored structure always describes an index that
// EXISTS. A run that died mid-rebuild leaves the previous record standing, and
// the next run's point count is what catches that the index it describes is
// gone.
//
// What gets stored is the structure AS READ, including tables the rebuild could
// not describe, with those tables listed separately. Storing only what was
// described would make the next read — which sees them — report a change that
// no rebuild can resolve, forever.
//
// Best-effort throughout: a failure here costs the NEXT run its comparison,
// which makes it rebuild. That is the direction to fail in.
func (si *SchemaIndexer) recordStructure(ctx context.Context, opts IndexOptions, pass structurePass, indexed map[string]struct{}, complete bool) {
	read := pass.Read
	if si.Fingerprints == nil || si.WarehouseHash == "" {
		return
	}

	// A run that rebuilt but cannot vouch for what it built leaves NO record,
	// rather than leaving the previous one standing — which would describe an
	// index this run replaced, so a later run whose warehouse happened to match
	// it would skip over the wrong index entirely.
	//
	// Three ways a run cannot vouch for its index, and they all fail the same
	// way, so they get the same answer:
	//
	//   - The structure could not be read, so there is nothing to record.
	//   - Discovery could not read some of the tables the structure names (a
	//     per-table timeout, a dataset that would not list), so they are not in
	//     the cache.
	//   - A description failed, so the index is missing tables that ARE in the
	//     cache — invisible to the completeness check, which compares the cache.
	//
	// The second and third were handled with an allowance at first: the record
	// listed the tables it had missed, and the check excused them. That is what
	// review found the cost of — one run later, a table missed because a read
	// timed out is indistinguishable from one that is permanently unreadable,
	// so the allowance made a TRANSIENT failure permanent. Every later run
	// reported "unchanged" while that table stayed unsearchable.
	//
	// No record is the honest answer to all three. Such a datasource never
	// reuses its index, which is exactly what it did before any of this existed,
	// and the re-index is how its missing tables get another attempt.
	missing := missingFromIndex(read, indexed)
	if pass.Current.Empty() || !complete || len(missing) > 0 {
		why := "the structure could not be read"
		switch {
		case pass.Current.Empty():
		case len(missing) > 0:
			why = fmt.Sprintf("%d table(s) the source lists could not be read, so the index is missing them (%s)",
				len(missing), strings.Join(cappedNames(missing), ", "))
		default:
			why = "some tables could not be described, so the index is missing them"
		}
		applog.WithFields(applog.Fields{
			"warehouse_id": si.WarehouseID,
			"why":          why,
		}).Info("schema_indexer: not recording a structure for this index; the next re-index will rebuild rather than compare")
		// Nothing to clear: beforeRebuild retired the previous record before
		// this run mutated anything, so leaving without writing one is what
		// leaves none.
		return
	}

	fp := pass.Current
	entry := &models.SchemaFingerprintEntry{
		ProjectID:             opts.ProjectID,
		WarehouseID:           si.WarehouseID,
		WarehouseHash:         si.WarehouseHash,
		OverallHash:           fp.Overall,
		TableHashes:           fp.Tables,
		Source:                fp.Source,
		BlurbModel:            opts.BlurbModelLabel,
		EmbeddingModel:        si.embeddingIdentity(opts),
		CredentialFingerprint: opts.CredentialFingerprint,
		IndexedPoints:         si.indexedPointCount(ctx, opts),
		ComputedAt:            time.Now().UTC(),
		RunID:                 opts.RunID,
	}
	if err := si.Fingerprints.Save(ctx, entry); err != nil {
		applog.WithError(err).Warn("schema_indexer: could not record this datasource's structure; the next index run will rebuild rather than compare")
	}
}

// indexedPointCount reads back how many points this datasource's index holds,
// after it has been written.
//
// Recorded so a later run can tell a complete index from a partial one. "More
// than none" is not "complete": the schema editor deletes a table's vector
// before its cache row, so a failure between the two leaves every expected
// cache key in place and that table unsearchable, and a non-zero check passes
// for as long as any other point survives.
//
// Read back rather than counted from what was upserted, because the two can
// differ — business definitions are upserted separately and best-effort, and
// what matters is what the store actually holds. A failure answers 0, which a
// later comparison reads as "not recorded" and falls back to the weaker check
// rather than rebuilding forever.
func (si *SchemaIndexer) indexedPointCount(ctx context.Context, opts IndexOptions) uint64 {
	count, err := si.Retriever.CountWarehousePoints(ctx, opts.ProjectID, si.WarehouseID)
	if err != nil {
		applog.WithError(err).Warn("schema_indexer: could not count the points this index holds; a later run will fall back to checking only that it is not empty")
		return 0
	}
	return count
}

// missingFromIndex names the tables the structure lists that did not reach the
// cache, sorted. Empty on a healthy run.
func missingFromIndex(read StructureRead, indexed map[string]struct{}) []string {
	var missing []string
	for key := range read.Keys() {
		if _, ok := indexed[key]; !ok {
			missing = append(missing, key)
		}
	}
	sort.Strings(missing)
	return missing
}

// cappedNames trims a name list for a log line. The count is always reported
// in full beside it.
func cappedNames(names []string) []string {
	if len(names) > maxReportedMissingKeys {
		return names[:maxReportedMissingKeys]
	}
	return names
}

// recordChange appends the record of a structural change, with the
// column-level detail for each table whose columns moved.
//
// The previous columns come from the schema cache, which holds them for this
// same configuration — the stored structure holds hashes only. They are read
// for the changed tables alone, and only up to the cap the record itself
// applies, so a configuration change that moved thousands of tables does not
// turn into thousands of column comparisons for a record that cannot carry
// them.
func (si *SchemaIndexer) recordChange(ctx context.Context, opts IndexOptions, pass structurePass) {
	if si.Changes == nil {
		return
	}
	d, read := pass.Decision, pass.Read

	changed := d.Delta.Changed
	if len(changed) > maxRecordedChangeTables {
		changed = changed[:maxRecordedChangeTables]
	}

	previous := pass.PreviousColumns
	current := read.ColumnsByKey()
	// The per-table hashes the record was compared against. A cached column
	// list is only the PREVIOUS structure if it hashes to the one recorded for
	// that table — and it does not always, because a rebuild saves the newly
	// discovered columns BEFORE the descriptions and embeddings that can fail
	// after them. A later successful run would then compare the new cached
	// columns against themselves and record a changed table with no column
	// changes, which is a false statement rather than an incomplete one.
	storedHashes := map[string]string{}
	if pass.Stored != nil {
		for _, th := range pass.Stored.TableHashes {
			storedHashes[th.Key] = th.Hash
		}
	}

	retyped := make([]models.TableColumnChange, 0, len(changed))
	for _, key := range changed {
		prev, known := previous[key]
		if !known || hashTable(key, columnStructuresFrom(prev)) != storedHashes[key] {
			retyped = append(retyped, models.TableColumnChange{Table: key, ColumnsUnknown: true})
			continue
		}
		retyped = append(retyped, columnChange(key, prev, current[key]))
	}

	rec := &models.SchemaChangeRecord{
		ProjectID:       opts.ProjectID,
		WarehouseID:     si.WarehouseID,
		WarehouseHash:   si.WarehouseHash,
		AddedTables:     d.Delta.Added,
		RemovedTables:   d.Delta.Removed,
		RetypedTables:   retyped,
		RetypedDropped:  len(d.Delta.Changed) - len(changed),
		CurrentHash:     pass.Current.Overall,
		DetectedByRunID: opts.RunID,
	}
	if pass.Stored != nil {
		rec.PreviousHash = pass.Stored.OverallHash
		rec.PreviousComputedAt = pass.Stored.ComputedAt
	}
	if err := si.Changes.Record(ctx, rec); err != nil {
		applog.WithError(err).Warn("schema_indexer: could not record the structural change this run found; the index is rebuilt either way")
	}
}

// maxRecordedChangeTables bounds how many changed tables have their columns
// compared. Matches the cap the change record applies to its own lists, so the
// work done and the work kept are the same.
const maxRecordedChangeTables = 200

// columnStructuresFrom reduces cached columns to what the hash covers, so a
// cached list can be checked against the hash recorded for that table.
func columnStructuresFrom(cols []models.ColumnInfo) []ColumnStructure {
	out := make([]ColumnStructure, 0, len(cols))
	for _, c := range cols {
		out = append(out, ColumnStructure{Name: c.Name, Type: c.Type})
	}
	return out
}

// columnChange diffs one table's previous columns against its current ones.
//
// A rename reads as one column removed and another added, which is what it is:
// nothing in either read says the two are the same column under a new name, and
// claiming so would be a guess presented as a fact.
func columnChange(table string, prev []models.ColumnInfo, cur []ColumnStructure) models.TableColumnChange {
	prevTypes := make(map[string]string, len(prev))
	for _, c := range prev {
		prevTypes[c.Name] = c.Type
	}
	curTypes := make(map[string]string, len(cur))
	for _, c := range cur {
		curTypes[c.Name] = c.Type
	}

	out := models.TableColumnChange{Table: table}
	for name, curType := range curTypes {
		prevType, existed := prevTypes[name]
		switch {
		case !existed:
			out.AddedColumns = append(out.AddedColumns, name)
		case prevType != curType:
			out.RetypedColumns = append(out.RetypedColumns, models.ColumnRetyped{
				Name: name, From: prevType, To: curType,
			})
		}
	}
	for name := range prevTypes {
		if _, still := curTypes[name]; !still {
			out.RemovedColumns = append(out.RemovedColumns, name)
		}
	}
	sort.Strings(out.AddedColumns)
	sort.Strings(out.RemovedColumns)
	sort.Slice(out.RetypedColumns, func(i, j int) bool { return out.RetypedColumns[i].Name < out.RetypedColumns[j].Name })
	return out
}
