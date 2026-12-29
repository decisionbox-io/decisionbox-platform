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
// Without it a metadata query that blocks leaves the project stuck in
// indexing with nothing to time it out: the process starts from a background
// context and the providers pass it straight to QueryContext. Generous
// because it covers a whole dataset, where a read doing useful work on an
// ERP-scale warehouse is measured in seconds.
//
// A var so a test can assert the read is bounded without waiting out the
// bound.
var fingerprintBulkTimeout = 2 * time.Minute

// SchemaFingerprinter reads a source's structure as cheaply as the source
// allows: the counterpart to SchemaDiscovery, deliberately narrower — no
// sample data, no row counts, no LLM. Its job is to answer "has the structure
// changed?" for less than the cost of finding out by rebuilding.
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

// ReadStructure reads the structure of every dataset in scope, taking the
// bulk path where the provider offers one. It returns the table structures
// and not only their fingerprint, because the caller needs the columns to say
// WHAT changed when it differs.
//
// A dataset that cannot be listed fails the whole pass, where DiscoverSchemas
// skips it. Discovery skipping one produces a partial index, which is
// degraded but useful; a fingerprint missing a dataset is a statement that
// its tables are GONE, which would record a false deletion and could let a
// later comparison match it.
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
			Dataset: dataset,
			Name:    tc.Table,
			Columns: columnStructures(tc.Columns),
		})
	}
	return out, nil
}

// walkDataset reads one dataset's structure a table at a time, for a provider
// with no bulk capability.
//
// A table whose metadata cannot be read fails the pass rather than being
// dropped, for the reason a failed dataset does: a table silently absent from
// a fingerprint is a claim that it does not exist.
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
			Dataset: dataset,
			Name:    name,
			Columns: columnStructures(schema.Columns),
		})
	}
	return out, nil
}

// inScope applies the registered ListTables filters, exactly as
// DiscoverSchemas does before per-table discovery.
//
// Not an optimisation: the filters are how a deployment's table scope narrows
// what gets indexed, so a fingerprint taken without them describes a warehouse
// nobody is indexing — a scoped-out table would trip the comparison forever,
// and a re-scope would not trip it at all.
//
// A filter error fails the pass, because the alternative is a structure that
// silently omits a dataset, which a comparison cannot tell from the dataset
// having been dropped.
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
