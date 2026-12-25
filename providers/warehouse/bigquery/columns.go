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

// ListColumns reads every table's columns in the dataset with one query
// against the dataset's own INFORMATION_SCHEMA.
//
// BigQuery reads per-table metadata through the REST API (Table.Metadata), so
// unlike the information_schema providers there is no per-table query here to
// drop a predicate from — this is a different read of the same facts, and the
// two have to be made to agree deliberately (see warehouse.ColumnLister):
//
//   - The TABLE SET. ListTablesInDataset walks Dataset.Tables() and skips
//     views and materialised views, keeping external tables and snapshots. So
//     the predicate is `table_type NOT IN ('VIEW','MATERIALIZED VIEW')` and
//     emphatically NOT `= 'BASE TABLE'`, which would silently drop every
//     external table the per-table path returns.
//   - The PSEUDOCOLUMNS. INFORMATION_SCHEMA lists system-defined columns such
//     as _PARTITIONTIME; Table.Metadata does not. Excluded below.
//   - The TYPE NAMES. The two paths speak different vocabularies for the same
//     types: Table.Metadata reports a field's legacy FieldType (INTEGER,
//     FLOAT, BOOLEAN, RECORD) while INFORMATION_SCHEMA reports the standard
//     SQL name (INT64, FLOAT64, BOOL, STRUCT<...>). fieldTypeOf translates,
//     from the alias table the BigQuery SDK itself uses.
//
// The cost trade is worth stating: the per-table path is a free metadata call,
// so this query is the one place where the bulk read is cheaper in TIME and
// dearer in MONEY — an INFORMATION_SCHEMA query is billed with a 10 MB
// minimum. Against ~1,400 serial REST round trips that is a couple of minutes
// against a few seconds, for a fraction of a cent.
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
		table := stringValue(row["table_name"])
		if table == "" {
			continue
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name: stringValue(row["column_name"]),
			Type: fieldTypeOf(stringValue(row["data_type"])),
			// INFORMATION_SCHEMA says "YES"/"NO"; Table.Metadata says
			// Required, which GetTableSchemaInDataset inverts into Nullable.
			Nullable: stringValue(row["is_nullable"]) == "YES",
		})
	}
	return out, nil
}

// stringValue renders a BigQuery cell as a string. INFORMATION_SCHEMA returns
// STRING columns, which the SDK hands back as Go strings; anything else is a
// shape this query cannot produce and is rendered rather than dropped so a
// surprise shows up in the result instead of as an empty name.
func stringValue(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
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
// Table.Metadata would report for the same column.
//
// Three shapes have to be reduced before the alias table applies, because
// INFORMATION_SCHEMA spells out a type's parameters and Table.Metadata does
// not:
//
//   - ARRAY<T> is a REPEATED field of T. Table.Metadata reports T and sets
//     Repeated, so the element type is what the two paths share.
//   - STRUCT<...> and RANGE<T> carry their members in angle brackets.
//   - NUMERIC(p,s) and BIGNUMERIC(p,s) carry precision in parentheses.
//
// An unrecognised name is returned as-is and upper-cased: BigQuery adding a
// type should leave the two paths agreeing on its name, which they will
// whenever the standard SQL name is the FieldType name — true of every type
// outside the alias table above.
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
// Separated from ListColumns so the predicates can be asserted: they are the
// whole correctness condition of the bulk read, they differ from every other
// provider's, and they cannot be checked without a real BigQuery otherwise.
//
// Qualified with the DATA project so a cross-project read resolves: the client
// runs jobs in the billing project, and an unqualified reference would look for
// the dataset there (the same reason QualifiedName exists).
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
