package discovery

import (
	"context"
	"fmt"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	logger "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

// fingerprintTableTimeout bounds one table's metadata read on the fallback
// path, as perTableTimeout does for discovery. Shorter, because this read is
// metadata only — no sample query, no row count — and the whole point of the
// pass is to be cheap: a source that cannot answer a column list in half a
// minute will not make this pass worth taking.
const fingerprintTableTimeout = 30 * time.Second

// fingerprintBulkTimeout bounds the one-round-trip read of a whole dataset.
//
// The indexing process starts from a background context and the providers pass
// it straight to QueryContext, so without this a metadata query that blocks —
// a catalogue view under lock, a warehouse that accepts the connection and then
// stops answering — leaves the project stuck in indexing with nothing to time
// it out, on a forced rebuild as much as an ordinary run. The per-table walk
// has always been bounded; this is the path that was not.
//
// Generous, because it covers every table in a dataset rather than one: a
// read that is doing useful work on an ERP-scale warehouse is measured in
// seconds, so two minutes distinguishes slow from stuck without cutting off
// anything real.
// A var rather than a const so a test can assert that the read is bounded
// without waiting out the bound.
var fingerprintBulkTimeout = 2 * time.Minute

// SchemaFingerprinter reads a source's structure as cheaply as the source
// allows.
//
// It is the counterpart to SchemaDiscovery and deliberately narrower: no
// sample data, no row counts, no per-table LLM anything. Its whole job is to
// answer "has the structure changed since the last index?" for less than the
// cost of finding out by rebuilding.
type SchemaFingerprinter struct {
	warehouse gowarehouse.Provider
	projectID string
	datasets  []string
}

// SchemaFingerprinterOptions configures a fingerprinter. The fields mirror the
// ones SchemaDiscovery takes that affect WHICH TABLES are in scope, and
// nothing else — because the two must agree on that set exactly.
type SchemaFingerprinterOptions struct {
	Warehouse gowarehouse.Provider
	ProjectID string
	Datasets  []string
}

// NewSchemaFingerprinter creates a fingerprinter for one datasource.
func NewSchemaFingerprinter(opts SchemaFingerprinterOptions) *SchemaFingerprinter {
	return &SchemaFingerprinter{
		warehouse: opts.Warehouse,
		projectID: opts.ProjectID,
		datasets:  opts.Datasets,
	}
}

// ReadStructure reads the structure of every dataset in scope.
//
// It returns the table structures rather than only their fingerprint because
// the caller needs both: the fingerprint to compare, and the columns to say
// WHAT changed when it differs. Hashes alone cannot answer the second.
//
// It takes the bulk path when the provider offers one and the table-by-table
// path otherwise, and the two produce the same fingerprint for the same
// warehouse — which is the ColumnLister contract and the one thing this
// mechanism cannot survive being wrong about.
//
// A dataset that cannot be listed fails the whole pass rather than being
// skipped, which is the opposite of what DiscoverSchemas does with one, and
// deliberately so. Discovery skipping a dataset produces a partial index, which
// is a degraded but useful result; a fingerprint missing a dataset is a
// statement that its tables are GONE. Returning one would record a false
// deletion and, worse, could let a later comparison match it. A failed read is
// not a structure, so it is an error and the run rebuilds.
func (f *SchemaFingerprinter) ReadStructure(ctx context.Context) (StructureRead, error) {
	lister, bulk := gowarehouse.AsColumnLister(f.warehouse)
	source := FingerprintSourceFallback
	if bulk {
		source = FingerprintSourceBulk
	}

	var tables []TableStructure
	for _, dataset := range f.datasets {
		var (
			read []TableStructure
			err  error
		)
		if bulk {
			read, err = f.bulkDataset(ctx, lister, dataset)
		} else {
			read, err = f.walkDataset(ctx, dataset)
		}
		if err != nil {
			return StructureRead{}, fmt.Errorf("read structure of %q: %w", dataset, err)
		}
		tables = append(tables, read...)
	}

	logger.WithFields(logger.Fields{
		"datasets": len(f.datasets),
		"tables":   len(tables),
		"source":   source,
	}).Info("schema_fingerprint: structure read")
	return StructureRead{Tables: tables, Source: source}, nil
}

// bulkDataset reads one dataset's structure in a single round trip.
func (f *SchemaFingerprinter) bulkDataset(ctx context.Context, lister gowarehouse.ColumnLister, dataset string) ([]TableStructure, error) {
	readCtx, cancel := context.WithTimeout(ctx, fingerprintBulkTimeout)
	columns, err := lister.ListColumns(readCtx, dataset)
	cancel()
	if err != nil {
		if readCtx.Err() == context.DeadlineExceeded {
			return nil, fmt.Errorf("the source did not return its columns within %s", fingerprintBulkTimeout)
		}
		return nil, err
	}
	names := make([]string, 0, len(columns))
	for _, tc := range columns {
		names = append(names, tc.Table)
	}
	kept, err := f.inScope(ctx, dataset, names)
	if err != nil {
		return nil, err
	}

	out := make([]TableStructure, 0, len(columns))
	for _, tc := range columns {
		if !kept[tc.Table] {
			continue
		}
		out = append(out, TableStructure{
			Key:     f.keyFor(dataset, tc.Table),
			Columns: columnStructures(tc.Columns),
		})
	}
	return out, nil
}

// walkDataset reads one dataset's structure a table at a time, for a provider
// with no bulk capability.
//
// A table whose metadata cannot be read fails the pass, rather than being
// dropped as discovery drops it. The reason is the same as for a failed
// dataset: a table silently absent from a fingerprint is a claim that it does
// not exist. Discovery's own drop is recorded separately — the tables it could
// not describe are listed on the stored structure, so the cache check knows
// they were never cached.
func (f *SchemaFingerprinter) walkDataset(ctx context.Context, dataset string) ([]TableStructure, error) {
	names, err := f.warehouse.ListTablesInDataset(ctx, dataset)
	if err != nil {
		return nil, err
	}
	kept, err := f.inScope(ctx, dataset, names)
	if err != nil {
		return nil, err
	}

	out := make([]TableStructure, 0, len(names))
	for _, name := range names {
		if !kept[name] {
			continue
		}
		tableCtx, cancel := context.WithTimeout(ctx, fingerprintTableTimeout)
		schema, err := f.warehouse.GetTableSchemaInDataset(tableCtx, dataset, name)
		cancel()
		if err != nil {
			return nil, fmt.Errorf("read columns of %q: %w", name, err)
		}
		out = append(out, TableStructure{
			Key:     f.keyFor(dataset, name),
			Columns: columnStructures(schema.Columns),
		})
	}
	return out, nil
}

// inScope applies the registered ListTables filters, exactly as
// DiscoverSchemas does before per-table discovery, and returns the set that
// survived.
//
// This is not an optimisation. The filters are how a deployment's table scope
// narrows what gets indexed, so a fingerprint taken without them describes a
// warehouse nobody is indexing: a scoped-out table would trip the comparison
// forever, and a re-scope — which genuinely does change what the index holds —
// would not trip it at all.
//
// A filter error fails the pass. Discovery skips the dataset on one, which
// leaves the rest of the warehouse indexed; here the equivalent would be a
// structure that silently omits a dataset, and a comparison cannot tell that
// apart from the dataset having been dropped.
func (f *SchemaFingerprinter) inScope(ctx context.Context, dataset string, names []string) (map[string]bool, error) {
	filtered, err := ApplyListTablesFilters(ctx, f.projectID, dataset, names)
	if err != nil {
		return nil, fmt.Errorf("list-tables filter: %w", err)
	}
	kept := make(map[string]bool, len(filtered))
	for _, n := range filtered {
		kept[n] = true
	}
	return kept, nil
}

// keyFor renders the key a table is cached and indexed under — the provider's
// own qualification when it has one, as DiscoverSchemas does via RefQualifier,
// so the fingerprint's keys compare directly against the cache's schema_keys.
func (f *SchemaFingerprinter) keyFor(dataset, table string) string {
	if q, ok := f.warehouse.(gowarehouse.RefQualifier); ok {
		return q.QualifiedName(dataset, table)
	}
	return fmt.Sprintf("%s.%s", dataset, table)
}

// columnStructures reduces warehouse columns to what the fingerprint covers.
func columnStructures(cols []gowarehouse.ColumnSchema) []ColumnStructure {
	out := make([]ColumnStructure, 0, len(cols))
	for _, c := range cols {
		out = append(out, ColumnStructure{Name: c.Name, Type: c.Type})
	}
	return out
}
