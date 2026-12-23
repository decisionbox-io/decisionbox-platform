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

	schemas, fromCache, err := si.resolveSchemas(ctx, opts)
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
			Duration:       time.Since(start),
			PhaseDurations: map[string]time.Duration{
				models.SchemaIndexPhaseSchemaDiscovery:  schemaDiscoveryDur,
				models.SchemaIndexPhaseDescribingTables: describingDur,
			},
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
	definitions := si.indexDefinitions(ctx, opts, indexed)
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
		Duration:       time.Since(start),
		PhaseDurations: map[string]time.Duration{
			models.SchemaIndexPhaseSchemaDiscovery:  schemaDiscoveryDur,
			models.SchemaIndexPhaseDescribingTables: describingDur,
			models.SchemaIndexPhaseEmbedding:        embeddingDur,
		},
	}, nil
}

// indexDefinitions embeds and upserts the source's business definitions beside
// its tables. A definition reading a table that is not indexed — scoped out of
// the project, or not listed — is left out, and the ones kept carry the refs of
// the tables they read so search admits them only while those tables are
// admitted (see SearchAdmits). indexed maps a table, by dataset and the name
// the source gives it, to its indexed ref. Returns how many were indexed.
//
// Best-effort. The tables are the index and the definitions enrich it: a
// failure to read or store them is logged and the build carries on, because
// failing it would leave the datasource "not ready" over context it can do
// without.
func (si *SchemaIndexer) indexDefinitions(ctx context.Context, opts IndexOptions, indexed map[gowarehouse.TableRef]string) int {
	if si.Definitions == nil {
		return 0
	}
	log := applog.WithField("warehouse_id", si.WarehouseID)
	defs, err := si.Definitions.BusinessDefinitions(ctx)
	if err != nil {
		log.WithError(err).Warn("schema_indexer: business definitions unavailable; indexing tables only")
		return 0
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
		return 0
	}
	vectors, err := si.Embedder.Embed(ctx, texts)
	if err != nil || len(vectors) != len(texts) {
		log.WithError(err).Warn("schema_indexer: embedding business definitions failed; indexing tables only")
		return 0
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
		return 0
	}
	return len(items)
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
func (si *SchemaIndexer) saveCatalogCache(ctx context.Context, projectID string, catalog, indexed []gowarehouse.CatalogItem) {
	cc, ok := si.Cache.(CatalogCache)
	if !ok || si.WarehouseHash == "" {
		return
	}
	refs := make([]string, 0, len(indexed))
	for _, it := range indexed {
		refs = append(refs, it.Ref)
	}
	if err := cc.SaveCatalog(ctx, projectID, si.WarehouseID, si.WarehouseHash, refs, dimensionRefs(catalog, indexed)); err != nil {
		applog.WithError(err).Warn("schema_indexer: catalog cache save failed; consumers will treat this datasource as unindexed until the next run")
	}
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
	// Best-effort, and deliberately after the upsert: a failure here leaves a
	// usable index that consumers will treat as unindexed until the next run,
	// which is the safe direction. Losing the points would not be.
	si.saveCatalogCache(ctx, opts.ProjectID, items, indexable)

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
		Tables:   len(points),
		Dropped:  dropped,
		Duration: time.Since(start),
	}, nil
}

// resolveSchemas returns the TableSchema map to index, tagging whether
// it came from the cache. The cache is strictly best-effort: Find
// errors degrade to a fresh discovery (logged + continue) and Save
// errors don't fail the run (the next run just rediscovers).
//
// Extracted as its own method so it can be unit-tested without a live
// Qdrant — the rest of BuildIndex needs a real *schema_retrieve.Retriever.
func (si *SchemaIndexer) resolveSchemas(ctx context.Context, opts IndexOptions) (map[string]models.TableSchema, bool, error) {
	cacheActive := si.Cache != nil && si.WarehouseHash != ""

	if cacheActive {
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
			return hit, true, nil
		}
	}

	schemas, err := si.Discovery.DiscoverSchemas(ctx)
	if err != nil {
		return nil, false, err
	}
	if cacheActive && len(schemas) > 0 {
		if err := si.Cache.Save(ctx, opts.ProjectID, si.WarehouseID, si.WarehouseHash, schemas); err != nil {
			applog.WithError(err).Warn("schema_indexer: schema-cache save failed; next run will rediscover")
		}
	}
	return schemas, false, nil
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
