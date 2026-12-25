package warehouse

import "context"

// TableColumns is one table's structure: the name the source lists the table
// under, and its columns in the same normalised form GetTableSchemaInDataset
// returns them in.
//
// It deliberately carries no row count. The row count is the expensive half of
// a per-table metadata read on several sources — Redshift counts rows with a
// full scan, Databricks needs a statement of its own — and it is not part of
// the structure: it changes on every load without anything about the shape of
// the data changing.
type TableColumns struct {
	// Table is the table's name as ListTablesInDataset reports it, NOT a
	// qualified reference. The caller qualifies it, because only the caller
	// knows which qualification its keys use (see RefQualifier).
	Table string

	// Columns are the table's columns, normalised exactly as
	// GetTableSchemaInDataset normalises them.
	Columns []ColumnSchema
}

// ColumnLister is an optional provider interface for reading every table's
// columns in one round trip instead of one per table.
//
// It exists because answering "has this source's structure changed?" otherwise
// costs the same ~1,400 round trips as a full schema discovery, which is the
// thing the answer is meant to avoid paying for. Every SQL source in this repo
// already runs exactly this query per table with a table predicate; dropping
// the predicate makes it one query per dataset.
//
// # The contract
//
// An implementation MUST return exactly the tables ListTablesInDataset returns
// for the same dataset, named identically, each with exactly the columns
// GetTableSchemaInDataset returns for it, normalised the same way.
//
// That is not a quality bar, it is the whole correctness condition. A caller
// comparing a bulk read against a stored structure will read one extra or one
// missing table as a change that never stops being a change: the bulk read
// says the source has it, the per-table read says it does not, and nothing
// anybody does to the source reconciles them. The table predicate is where
// this goes wrong — each source excludes a different set (views, materialised
// views, external tables, catalogue tables by name prefix) and an
// information_schema.columns query with no predicate of its own excludes none
// of them.
//
// Implementing it is optional in both directions: a provider that does not is
// walked table by table and gives the same answer, more slowly.
type ColumnLister interface {
	// ListColumns returns the structure of every table in the dataset. An
	// empty dataset resolves to the provider's default, as
	// ListTablesInDataset does.
	ListColumns(ctx context.Context, dataset string) ([]TableColumns, error)
}

// AsColumnLister returns p as a ColumnLister, and reports whether it is one.
//
// A PLAIN type assertion, in the house style of AsCatalogSource, and
// deliberately NOT FindCapability: ListColumns executes against the source, and
// FindCapability's own contract reserves it for capabilities that run nothing.
// Reaching past a middleware for a read would bypass whatever that middleware
// enforces — and a middleware that filters which tables and columns a caller
// may see is exactly the case here, so the bulk read would come back describing
// a structure the per-table read is not allowed to return. That is both the
// permanent disagreement above and a way round the control.
//
// So a wrapped provider reports false and is walked table by table, through the
// wrapper, which is the correct answer. A middleware that wants the fast path
// back implements ColumnLister itself, applying the same filtering to the bulk
// result.
func AsColumnLister(p Provider) (ColumnLister, bool) {
	c, ok := p.(ColumnLister)
	return c, ok
}
