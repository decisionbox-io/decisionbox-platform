package warehouse

import (
	"context"
	"database/sql"
	"fmt"
)

// TableColumns is one table's structure, normalised exactly as
// GetTableSchemaInDataset normalises it.
//
// No row count: it is the expensive half of a per-table read on several
// sources, and it changes on every load without the shape of the data
// changing, so it is not part of the structure.
type TableColumns struct {
	// Table is the name ListTablesInDataset reports, unqualified — only the
	// caller knows which qualification its keys use (see RefQualifier).
	Table   string
	Columns []ColumnSchema
}

// ColumnLister reads every table's columns in one round trip instead of one
// per table. Optional: a provider that does not implement it is walked table by
// table for the same answer, more slowly.
//
// An implementation MUST return exactly the tables ListTablesInDataset returns
// for the same dataset, named identically, each with exactly the columns
// GetTableSchemaInDataset returns. That is the whole correctness condition, not
// a quality bar: a caller comparing a bulk read against a stored structure
// reads one extra or one missing table as a change that never stops being a
// change, because nothing done to the source reconciles the two reads. The
// table predicate is where this goes wrong — every source excludes a different
// set, and an information_schema.columns query with no predicate of its own
// excludes none of them.
type ColumnLister interface {
	// ListColumns returns the structure of every table in the dataset. An
	// empty dataset resolves to the provider's default, as
	// ListTablesInDataset does.
	ListColumns(ctx context.Context, dataset string) ([]TableColumns, error)
}

// AsColumnLister returns p as a ColumnLister, and reports whether it is one.
//
// A plain type assertion, deliberately not FindCapability: ListColumns executes
// against the source, so reaching past a middleware would bypass what it
// enforces — and a middleware that filters which tables a caller may see is
// exactly the case here. A wrapped provider reports false and is walked table
// by table, through the wrapper. A middleware wanting the fast path back
// implements ColumnLister itself.
func AsColumnLister(p Provider) (ColumnLister, bool) {
	c, ok := p.(ColumnLister)
	return c, ok
}

// AppendColumn adds col to the entry for table, starting a new entry when the
// table changes. Rows must arrive grouped by table, which keeps the column
// order the source's own and avoids grouping through a map.
func AppendColumn(out []TableColumns, table string, col ColumnSchema) []TableColumns {
	if len(out) == 0 || out[len(out)-1].Table != table {
		out = append(out, TableColumns{Table: table})
	}
	last := &out[len(out)-1]
	last.Columns = append(last.Columns, col)
	return out
}

// ScanTableColumns reads (table, column, type, nullable) rows ordered by table
// into TableColumns, closing rows. normalize maps the driver's type name to the
// shared one; provider names the source in any error.
//
// Nullable is read although the schema-fingerprint caller ignores it: the
// contract is that this agrees with GetTableSchemaInDataset field for field,
// and a field left unset would read as the source disagreeing with itself.
func ScanTableColumns(rows *sql.Rows, provider string, normalize func(string) string) ([]TableColumns, error) {
	defer rows.Close()

	var out []TableColumns
	for rows.Next() {
		var table, name, dataType, nullable string
		if err := rows.Scan(&table, &name, &dataType, &nullable); err != nil {
			return nil, fmt.Errorf("%s: scan column failed: %w", provider, err)
		}
		out = AppendColumn(out, table, ColumnSchema{
			Name:     name,
			Type:     normalize(dataType),
			Nullable: nullable == "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("%s: column iteration error: %w", provider, err)
	}
	return out, nil
}

// CellString renders an API-returned cell as a string. The metadata queries
// behind ListColumns select string columns only; anything else is rendered
// rather than dropped, so a surprise shows up in the result instead of as an
// empty name.
func CellString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}
