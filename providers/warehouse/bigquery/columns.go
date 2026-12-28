package bigquery

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// bqDatasetID matches a BigQuery dataset id: letters, digits and underscores.
// Checked because the dataset is interpolated into the INFORMATION_SCHEMA
// reference below, which takes no query parameters (a parameter cannot stand
// in for an identifier).
var bqDatasetID = regexp.MustCompile(`^[A-Za-z0-9_]+$`)

// ListColumns reads the dataset's INFORMATION_SCHEMA in one query.
//
// BigQuery reads per-table metadata through the REST API (Table.Metadata), so
// there is no per-table query here to drop a predicate from: this is a
// different read of the same facts, made to agree in three places — the table
// set (bulkColumnsQuery), the pseudocolumns (same), and the type names
// (fieldTypeOf).
//
// Unlike every other provider the bulk read is dearer in MONEY and cheaper in
// time: the per-table metadata call is free, an INFORMATION_SCHEMA query is
// billed with a 10 MB minimum. Against ~1,400 serial REST round trips that is
// a fraction of a cent for minutes.
func (p *BigQueryProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = p.dataset
	}
	if !bqDatasetID.MatchString(dataset) {
		return nil, fmt.Errorf("bigquery: invalid dataset name %q", dataset)
	}

	res, err := p.Query(ctx, p.bulkColumnsQuery(dataset), nil)
	if err != nil {
		return nil, fmt.Errorf("bigquery: list columns failed: %w", err)
	}

	var out []gowarehouse.TableColumns
	for _, row := range res.Rows {
		table := gowarehouse.CellString(row["table_name"])
		if table == "" {
			continue
		}
		out = gowarehouse.AppendColumn(out, table, gowarehouse.ColumnSchema{
			Name: gowarehouse.CellString(row["column_name"]),
			Type: fieldTypeOf(gowarehouse.CellString(row["data_type"])),
			// INFORMATION_SCHEMA says "YES"/"NO"; Table.Metadata says
			// Required, which GetTableSchemaInDataset inverts into Nullable.
			Nullable: gowarehouse.CellString(row["is_nullable"]) == "YES",
		})
	}
	return out, nil
}

// bqFieldAliases maps a standard SQL type name to the legacy FieldType name
// Table.Metadata reports for the same type.
//
// Copied from the BigQuery SDK's own `fieldAliases` (bigquery/schema.go),
// which is package-private: *"The API will accept alias names for the types
// based on the Standard SQL type names."* Every other type has the same name
// in both vocabularies, so this table is the whole of the difference.
var bqFieldAliases = map[string]string{
	"BOOL":       "BOOLEAN",
	"FLOAT64":    "FLOAT",
	"INT64":      "INTEGER",
	"STRUCT":     "RECORD",
	"DECIMAL":    "NUMERIC",
	"BIGDECIMAL": "BIGNUMERIC",
}

// fieldTypeOf converts an INFORMATION_SCHEMA data_type into the FieldType name
// Table.Metadata reports for the same column.
//
// INFORMATION_SCHEMA spells out a type's parameters and Table.Metadata does
// not, so ARRAY<T> (reported as T plus Repeated), STRUCT<...>, RANGE<T> and
// NUMERIC(p,s) are reduced to the bare name before the alias table applies. An
// unrecognised name is returned upper-cased: outside the alias table the
// standard SQL name IS the FieldType name, so the two paths still agree.
func fieldTypeOf(dataType string) string {
	t := strings.ToUpper(strings.TrimSpace(dataType))
	// Unwrap nested arrays before anything else: ARRAY<ARRAY<INT64>> is not
	// legal in BigQuery, but unwrapping in a loop costs nothing and means this
	// never returns a half-stripped name.
	for strings.HasPrefix(t, "ARRAY<") && strings.HasSuffix(t, ">") {
		t = strings.TrimSuffix(strings.TrimPrefix(t, "ARRAY<"), ">")
		t = strings.TrimSpace(t)
	}
	if i := strings.IndexAny(t, "<("); i >= 0 {
		t = strings.TrimSpace(t[:i])
	}
	if alias, ok := bqFieldAliases[t]; ok {
		return alias
	}
	return t
}

var _ gowarehouse.ColumnLister = (*BigQueryProvider)(nil)

// bulkColumnsQuery builds the dataset-scoped INFORMATION_SCHEMA query.
//
// Separate from ListColumns so its predicates can be asserted without a real
// BigQuery: they are the correctness condition of the bulk read and they
// differ from every other provider's.
//
// Qualified with the DATA project so a cross-project read resolves — the
// client runs jobs in the billing project (the same reason QualifiedName
// exists).
func (p *BigQueryProvider) bulkColumnsQuery(dataset string) string {
	scope := dataset
	if p.crossProject() {
		scope = p.dataProjectID + "." + dataset
	}
	return fmt.Sprintf(
		"SELECT c.table_name AS table_name, c.column_name AS column_name, "+
			"c.data_type AS data_type, c.is_nullable AS is_nullable\n"+
			"FROM `%[1]s`.INFORMATION_SCHEMA.COLUMNS c\n"+
			"JOIN `%[1]s`.INFORMATION_SCHEMA.TABLES t\n"+
			"  ON t.table_schema = c.table_schema AND t.table_name = c.table_name\n"+
			// Dataset.Tables() skips views and materialised views and KEEPS
			// external tables and snapshots, so this is NOT `= 'BASE TABLE'`.
			"WHERE t.table_type NOT IN ('VIEW', 'MATERIALIZED VIEW')\n"+
			// System-defined pseudocolumns (_PARTITIONTIME, _PARTITIONDATE on
			// an ingestion-time partitioned table) appear here and NOT in
			// Table.Metadata's schema, which is what the per-table read
			// returns. Without this the two disagree on every such table.
			"  AND c.is_system_defined = 'NO'\n"+
			"ORDER BY c.table_name, c.ordinal_position",
		scope,
	)
}
