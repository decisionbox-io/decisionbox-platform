package discovery

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/queryexec"
)

// schemaRecheckAfter is how long a discovery run trusts what was last known
// about a source before reading its structure again.
//
// A week, because the check is cheap but not free: one metadata query per
// dataset where the source can list columns in bulk, one per table where it
// cannot.
const schemaRecheckAfter = 7 * 24 * time.Hour

// datasourceTarget is what loading one datasource needs to know about it.
type datasourceTarget struct {
	id, hash, providerSlug   string
	provider                 gowarehouse.Provider
	datasets                 []string
	filterField, filterValue string
}

// loadedDatasource is what a run works from: a source's tables, or for a
// catalog-shaped source its item refs and an empty table map.
type loadedDatasource struct {
	schemas     map[string]models.TableSchema
	catalogRefs []string
}

// structureBaseline is the structure a check compares the source against.
type structureBaseline struct {
	models.SchemaCheck
	// fingerprint is the index fingerprint this came from, or "" when it came
	// from an earlier run's check.
	fingerprint string
	// readAt is when the structure was read; At is when it was last confirmed.
	readAt time.Time
}

func (b *structureBaseline) asFingerprint() Fingerprint {
	return Fingerprint{Overall: b.OverallHash, Tables: b.TableHashes}
}

// loadDatasource returns one datasource's schemas: from the cache, rebuilt from
// the source when the cache is gone, and repaired when the source has changed
// since it was last checked.
//
// Rebuilding costs a query or more per table, so it happens only on an empty
// cache and says so on the run. No repair calls an LLM or an embedder, and none
// certifies the index: descriptions and vectors are an index run's to write.
//
// Loaded once per run. A multi-datasource run asks for its primary twice, and
// the second answer must not check, repair or record a second time.
func (o *Orchestrator) loadDatasource(ctx context.Context, ds datasourceTarget) (*loadedDatasource, error) {
	if done, ok := o.loadedDatasources[ds.id]; ok {
		return done, nil
	}
	// The run's context names the primary. Sample masking and the table scope
	// both read the datasource from the context, so without this a secondary
	// would be read under the primary's rules.
	ctx = gowarehouse.WithWarehouseID(ctx, ds.id)

	loaded, err := o.readOrRepair(ctx, ds)
	if err != nil {
		return nil, err
	}
	if o.loadedDatasources == nil {
		o.loadedDatasources = map[string]*loadedDatasource{}
	}
	o.loadedDatasources[ds.id] = loaded
	return loaded, nil
}

func (o *Orchestrator) readOrRepair(ctx context.Context, ds datasourceTarget) (*loadedDatasource, error) {
	schemas, err := o.schemaCache.Find(ctx, o.projectID, ds.id, ds.hash)
	if err != nil {
		return nil, fmt.Errorf("read schema cache: %w", err)
	}
	if len(schemas) > 0 {
		TouchCache(ctx, o.schemaCache, o.projectID, ds.id, ds.hash)
		repaired, err := o.recheckStructure(ctx, ds, schemas)
		if err != nil {
			return nil, err
		}
		return &loadedDatasource{schemas: repaired}, nil
	}

	// No tables is the normal state of a catalog-shaped source, so its refs
	// decide whether anything is missing.
	refs, err := CatalogRefsFor(ctx, o.schemaCache, o.projectID, ds.id, ds.hash)
	if err != nil {
		applog.WithError(err).WithField("datasource_id", ds.id).Warn("Catalog cache lookup failed; reading the data source again")
	}
	if len(refs) > 0 {
		TouchCache(ctx, o.schemaCache, o.projectID, ds.id, ds.hash)
		return &loadedDatasource{schemas: map[string]models.TableSchema{}, catalogRefs: refs}, nil
	}

	loaded, err := o.rebuildCache(ctx, ds)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		applog.WithError(err).WithField("datasource_id", ds.id).Warn("Could not rebuild the cached schemas from the data source")
		return nil, fmt.Errorf("the cached schema for data source %q is empty, and reading it again from the source failed: %s. "+
			"Check the data source's connection and run again, or re-index (POST /api/v1/projects/%s/reindex)",
			ds.id, firstLine(err), o.projectID)
	}
	return loaded, nil
}

// recheckStructure compares the source with what was last known about it, once
// that is schemaRecheckAfter old, and repairs the cache where they differ. It
// returns the schemas to run on.
//
// Every failure short of a cancelled run leaves the run on the cache it has.
func (o *Orchestrator) recheckStructure(ctx context.Context, ds datasourceTarget, cached map[string]models.TableSchema) (map[string]models.TableSchema, error) {
	if o.fingerprints == nil {
		return cached, nil
	}
	log := applog.WithField("datasource_id", ds.id)
	base, err := o.lastKnownStructure(ctx, ds)
	if err != nil {
		log.WithError(err).Warn("Could not read when this data source's structure was last checked; running on the cached schemas")
		return cached, nil
	}
	if base != nil && time.Since(base.At) < schemaRecheckAfter {
		return cached, nil
	}

	o.statusReporter.SetPhase(ctx, models.PhaseSchemaDiscovery, "Checking the warehouse for schema changes...", 8)
	read, err := o.readStructure(ctx, ds)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		log.WithError(err).Warn("Could not check this data source for schema changes; running on the cached schemas, and the next run tries again")
		return cached, nil
	}

	live := read.Fingerprint()
	switch {
	case base == nil:
		// Without a recorded structure, a row that differs from the source may
		// be a hand edit as well as a change, and re-reading it could bring
		// back a column somebody removed on purpose.
		if delta := DiffFingerprints(fingerprintOfRows(cached), live); delta.Any() {
			log.WithFields(applog.Fields{"added": len(delta.Added), "removed": len(delta.Removed), "changed": len(delta.Changed)}).
				Warn("The cached schemas differ from the data source, and no earlier structure is recorded to tell a change from a hand edit; keeping them. Re-index to pick up the difference")
		}
		o.saveCheck(ctx, ds, checkedNow(live))
	case live.Overall != base.OverallHash:
		return o.repairChanged(ctx, ds, cached, base, read)
	case base.fingerprint != "":
		if err := o.fingerprints.Validate(ctx, o.projectID, ds.id, ds.hash, ""); err != nil {
			log.WithError(err).Warn("Could not record that this data source's structure is unchanged; the next run checks again")
		}
	default:
		o.saveCheck(ctx, ds, checkedNow(live))
	}
	return cached, nil
}

// lastKnownStructure is what the index was built from, or once a repair has
// retired that, what the last check found. Nil when neither is recorded.
func (o *Orchestrator) lastKnownStructure(ctx context.Context, ds datasourceTarget) (*structureBaseline, error) {
	if o.fingerprints == nil {
		return nil, nil
	}
	entry, err := o.fingerprints.Find(ctx, o.projectID, ds.id, ds.hash)
	switch {
	case err != nil || entry == nil:
		return nil, err
	case entry.OverallHash != "":
		return &structureBaseline{
			SchemaCheck: models.SchemaCheck{
				At: entry.ValidatedAt, OverallHash: entry.OverallHash, TableHashes: entry.TableHashes,
			},
			fingerprint: entry.OverallHash,
			readAt:      entry.ComputedAt,
		}, nil
	case entry.LastCheck != nil:
		return &structureBaseline{SchemaCheck: *entry.LastCheck, readAt: entry.LastCheck.At}, nil
	}
	return nil, nil
}

// readStructure reads the source's current structure. A source reporting no
// tables is an error: it is far likelier to have lost its grants than to have
// had every table dropped.
func (o *Orchestrator) readStructure(ctx context.Context, ds datasourceTarget) (StructureRead, error) {
	read, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: ds.provider,
		ProjectID: o.projectID,
		Datasets:  ds.datasets,
	}).ReadStructure(ctx)
	if err == nil && len(read.Tables) == 0 {
		err = errors.New("the source reports no tables")
	}
	return read, err
}

// tableReader reads whole tables, as an index run does. Its executor has no SQL
// fixer, which would send a failed sample query to the LLM.
func (o *Orchestrator) tableReader(ds datasourceTarget) *SchemaDiscovery {
	return NewSchemaDiscovery(SchemaDiscoveryOptions{
		Warehouse: ds.provider,
		Executor: queryexec.NewQueryExecutor(queryexec.QueryExecutorOptions{
			Warehouse:    ds.provider,
			ProviderSlug: ds.providerSlug,
			FilterField:  ds.filterField,
			FilterValue:  ds.filterValue,
		}),
		ProjectID: o.projectID,
		Datasets:  ds.datasets,
		Filter:    SampleFilterClause(ds.filterField, ds.filterValue),
	})
}

// rebuildCache reads the whole source again, for a datasource with nothing
// cached.
func (o *Orchestrator) rebuildCache(ctx context.Context, ds datasourceTarget) (*loadedDatasource, error) {
	applog.WithField("datasource_id", ds.id).Warn("No cached schema for this data source; reading it from the source again")
	o.statusReporter.SetPhase(ctx, models.PhaseSchemaDiscovery, "Rebuilding the cached schemas...", 8)

	base, err := o.lastKnownStructure(ctx, ds)
	if err != nil {
		applog.WithError(err).WithField("datasource_id", ds.id).Warn("Could not read this data source's last known structure")
	}

	if catalog, ok := gowarehouse.AsCatalogSource(ds.provider); ok {
		items, err := catalog.Catalog(ctx)
		if err != nil {
			return nil, err
		}
		indexable, _ := indexableCatalogItems(items)
		if len(indexable) == 0 {
			return nil, errors.New("its catalog contains no usable items")
		}
		live := FingerprintCatalog(items)
		o.commitRepair(ctx, ds, base, checkedNow(live), &live, nil, nil, func() error {
			return saveCatalogRefs(ctx, o.schemaCache, o.projectID, ds.id, ds.hash, items, indexable)
		})
		return &loadedDatasource{schemas: map[string]models.TableSchema{}, catalogRefs: catalogRefsOf(indexable)}, nil
	}

	// Read before the tables, so a change landing in between is found by the
	// next check rather than missed. Only the comparison needs it: a source
	// that hides its metadata but serves its tables still rebuilds.
	read, readErr := o.readStructure(ctx, ds)
	schemas, err := o.tableReader(ds).DiscoverSchemas(ctx)
	switch {
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case err != nil:
		return nil, err
	case len(schemas) == 0 && readErr != nil:
		return nil, readErr
	case len(schemas) == 0:
		return nil, errors.New("no table could be read; check the datasets and the warehouse permissions")
	}
	capSamples(schemas)

	// The check describes only what was read, and one that may have missed
	// something carries no time, so the next run checks again and finds it.
	check := models.SchemaCheck{}
	var after *Fingerprint
	if readErr != nil {
		rows := fingerprintOfRows(schemas)
		check.OverallHash, check.TableHashes = rows.Overall, rows.Tables
	} else {
		live := read.Fingerprint()
		unread := missingFromIndex(read, keySet(schemas))
		warnUnread(ds, unread, "the next run tries them again")
		check = checkedNow(structureKnown(nil, live, unread))
		if len(unread) > 0 {
			check.At = time.Time{}
		}
		fp := structureKnown(base, live, unread)
		after = &fp
	}
	o.commitRepair(ctx, ds, base, check, after, nil, read.ColumnsByKey(), func() error {
		return o.schemaCache.Save(ctx, o.projectID, ds.id, ds.hash, schemas)
	})
	return &loadedDatasource{schemas: schemas}, nil
}

// repairChanged re-reads the tables that were added or changed since the
// baseline and drops the removed ones.
//
// A row the schema editor changed by hand is kept: it no longer hashes to the
// baseline, and re-reading it could bring back a column somebody removed on
// purpose. The change is still recorded, and a re-index picks it up.
func (o *Orchestrator) repairChanged(ctx context.Context, ds datasourceTarget, cached map[string]models.TableSchema, base *structureBaseline, read StructureRead) (map[string]models.TableSchema, error) {
	live := read.Fingerprint()
	delta := DiffFingerprints(base.asFingerprint(), live)
	liveHashes, baseHashes := hashesByKey(live.Tables), hashesByKey(base.TableHashes)

	stale := map[string]bool{}
	var edited []string
	for _, key := range append(append([]string{}, delta.Added...), delta.Changed...) {
		row, isCached := cached[key]
		rowHash := hashTable(key, columnStructuresFrom(row.Columns))
		if isCached && rowHash == liveHashes[key] {
			continue // an earlier repair wrote it and could not finish
		}
		if baseHash, known := baseHashes[key]; known && (!isCached || rowHash != baseHash) {
			edited = append(edited, key)
			continue
		}
		stale[key] = true
	}
	applog.WithFields(applog.Fields{
		"datasource_id": ds.id,
		"added":         len(delta.Added),
		"removed":       len(delta.Removed),
		"changed":       len(delta.Changed),
		"re_reading":    len(stale),
	}).Info("The data source's structure has changed; repairing the cached schemas")
	if len(edited) > 0 {
		applog.WithFields(applog.Fields{"datasource_id": ds.id, "count": len(edited), "tables": cappedNames(edited)}).
			Warn("Tables that changed at the source were also edited by hand; keeping the edited version until the next re-index")
	}

	byDataset := map[string][]string{}
	for _, t := range read.Tables {
		if stale[t.Key] {
			byDataset[t.Dataset] = append(byDataset[t.Dataset], t.Name)
		}
	}
	fresh := map[string]models.TableSchema{}
	if len(stale) > 0 {
		o.statusReporter.SetPhase(ctx, models.PhaseSchemaDiscovery,
			fmt.Sprintf("Schema structure changed — re-reading %d table(s)...", len(stale)), 8)
		reader := o.tableReader(ds)
		for _, dataset := range ds.datasets {
			for key, schema := range reader.DiscoverTablesIn(ctx, dataset, byDataset[dataset]) {
				fresh[key] = schema
			}
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	capSamples(fresh)

	var unread []string
	for key := range stale {
		if _, ok := fresh[key]; !ok {
			unread = append(unread, key)
		}
	}
	warnUnread(ds, unread, "the next check tries them again")

	repaired := make(map[string]models.TableSchema, len(cached)+len(fresh))
	previous := make(map[string][]models.ColumnInfo, len(cached))
	for key, schema := range cached {
		repaired[key] = schema
		previous[key] = schema.Columns
	}
	for _, key := range delta.Removed {
		delete(repaired, key)
	}
	for key, schema := range fresh {
		repaired[key] = schema
	}

	known := structureKnown(base, live, unread)
	after := &known
	if base.At.IsZero() {
		after = nil // completing a rebuild: the tables are new to the cache, not to the source
	}
	o.commitRepair(ctx, ds, base, checkedNow(known), after, previous, read.ColumnsByKey(), func() error {
		if err := o.schemaCache.DeleteTables(ctx, o.projectID, ds.id, ds.hash, delta.Removed); err != nil {
			return err
		}
		return o.schemaCache.UpsertTables(ctx, o.projectID, ds.id, ds.hash, fresh)
	})
	return repaired, nil
}

// commitRepair stores a repair. The run already holds the schemas it read, so a
// failure here is a warning and the next run repairs again.
//
// The order is what makes that safe. The fingerprint goes first, so an
// interrupted repair cannot leave it vouching for rows it does not describe.
// The change is recorded last, once the check that would find it again has been
// stored, so it is recorded once however often a step before it failed.
//
// check is what the next run compares with. after is what the change record
// compares base with, or nil when there is no change to speak of.
func (o *Orchestrator) commitRepair(ctx context.Context, ds datasourceTarget, base *structureBaseline, check models.SchemaCheck, after *Fingerprint, previous map[string][]models.ColumnInfo, current map[string][]ColumnStructure, writeRows func() error) {
	log := applog.WithField("datasource_id", ds.id)
	if o.fingerprints != nil {
		var expected string
		var last models.SchemaCheck
		if base != nil {
			expected, last = base.fingerprint, base.SchemaCheck
		}
		ours, err := o.fingerprints.Retire(ctx, o.projectID, ds.id, ds.hash, expected, last)
		if err != nil {
			log.WithError(err).Warn("Could not retire the index's structure record, so the repaired schemas are used for this run only")
			return
		}
		if !ours {
			log.Info("This data source's index was rebuilt during the run; leaving its cache alone")
			return
		}
	}
	if err := writeRows(); err != nil {
		log.WithError(err).Warn("Could not store the repaired schemas; they are used for this run only, and the next run repairs again")
		return
	}
	if o.fingerprints == nil || !o.saveCheck(ctx, ds, check) || after == nil || base == nil || o.schemaChanges == nil {
		return
	}
	delta := DiffFingerprints(base.asFingerprint(), *after)
	if !delta.Any() {
		return
	}
	rec := newChangeRecord(delta, base.TableHashes, previous, current)
	rec.ProjectID = o.projectID
	rec.WarehouseID = ds.id
	rec.WarehouseHash = ds.hash
	rec.PreviousHash = base.OverallHash
	rec.PreviousComputedAt = base.readAt
	rec.CurrentHash = after.Overall
	rec.DetectedByRunID = o.runID
	if err := o.schemaChanges.Record(ctx, rec); err != nil {
		log.WithError(err).Warn("Could not record the structural change this run found; the cache is repaired either way")
	}
}

// saveCheck records the structure a run found, and reports whether it did.
func (o *Orchestrator) saveCheck(ctx context.Context, ds datasourceTarget, check models.SchemaCheck) bool {
	err := o.fingerprints.SaveCheck(ctx, o.projectID, ds.id, ds.hash, check)
	if err != nil {
		applog.WithError(err).WithField("datasource_id", ds.id).Warn("Could not record this data source's structure; the next run checks it again")
	}
	return err == nil
}

func checkedNow(fp Fingerprint) models.SchemaCheck {
	return models.SchemaCheck{At: time.Now().UTC(), OverallHash: fp.Overall, TableHashes: fp.Tables}
}

// fingerprintOfRows is the structure the cached rows describe.
func fingerprintOfRows(schemas map[string]models.TableSchema) Fingerprint {
	hashes := make(map[string]string, len(schemas))
	for key, schema := range schemas {
		hashes[key] = hashTable(key, columnStructuresFrom(schema.Columns))
	}
	return fingerprintFromHashes(hashes, "")
}

// structureKnown is the live structure with every table that could not be read
// left as the baseline had it, or left out when it is new, so that the next
// check finds it again.
func structureKnown(base *structureBaseline, live Fingerprint, unread []string) Fingerprint {
	known := hashesByKey(live.Tables)
	var before map[string]string
	if base != nil {
		before = hashesByKey(base.TableHashes)
	}
	for _, key := range unread {
		if hash, ok := before[key]; ok {
			known[key] = hash
		} else {
			delete(known, key)
		}
	}
	return fingerprintFromHashes(known, live.Source)
}

// capSamples trims the sample rows to what the cache stores, so a run that
// repaired its schemas prompts with the same samples as one that read them.
func capSamples(schemas map[string]models.TableSchema) {
	for key, schema := range schemas {
		schema.SampleData = database.CapSampleData(schema.SampleData)
		schemas[key] = schema
	}
}

func keySet(schemas map[string]models.TableSchema) map[string]struct{} {
	keys := make(map[string]struct{}, len(schemas))
	for key := range schemas {
		keys[key] = struct{}{}
	}
	return keys
}

func warnUnread(ds datasourceTarget, unread []string, consequence string) {
	if len(unread) == 0 {
		return
	}
	applog.WithFields(applog.Fields{"datasource_id": ds.id, "count": len(unread), "tables": cappedNames(unread)}).
		Warn("Some tables could not be read while repairing the cached schemas; " + consequence)
}

// firstLine bounds an error for a run's failure message, which a viewer can
// read: see clipFailure for why the rest of a driver's error stays in the log.
func firstLine(err error) string {
	line, _, _ := strings.Cut(err.Error(), "\n")
	return clipRunes(strings.TrimSpace(line), maxFailureDiagnosticBytes)
}

// SampleFilterClause renders a datasource's tenant filter for its sample
// queries, with quotes in the value escaped.
func SampleFilterClause(field, value string) string {
	field = strings.TrimSpace(field)
	value = strings.TrimSpace(value)
	if field == "" || value == "" {
		return ""
	}
	return fmt.Sprintf("WHERE %s = '%s'", field, strings.ReplaceAll(value, "'", "''"))
}
