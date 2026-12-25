package redshift

import (
	"context"
	"fmt"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns in the schema with one SVV_COLUMNS
// statement.
//
// Redshift reads per-table metadata through the Data API's DescribeTable, so
// as with BigQuery this is a different read of the same facts and the two have
// to be made to agree deliberately (see warehouse.ColumnLister). Two things
// make them agree here:
//
//   - The SCHEMA MATCH is `LIKE`, not `=`. ListTablesInDataset passes the
//     dataset to the Data API as `SchemaPattern`, which the API documents as a
//     pattern where `%` matches any substring and `_` any single character —
//     so an ordinary schema name like `sales_eu` is already a pattern there.
//     Matching exactly here would return a different set of tables for any
//     such name, which is a disagreement no change to the cluster resolves.
//     Redshift's LIKE uses the same two wildcards, so the pattern carries
//     across unchanged.
//   - The NAME-PREFIX FILTER is the same. ListTablesInDataset drops names
//     beginning `pg_`, `stl_` or `svv_`, and so does this, so neither path
//     reports a catalogue table the other hides.
//
// No table-type predicate, deliberately: the Data API's ListTables returns
// views alongside tables and the provider does not filter them out, so
// SVV_COLUMNS — which also covers both — must not either.
//
// The row count is not read, and here that is the saving that matters most:
// DescribeTable is one API call per table, but the per-table path then runs
// `SELECT COUNT(*)` for the row count, which on Redshift is a scan. The
// structure does not include it.
func (p *RedshiftProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = "public"
	}
	if strings.ContainsAny(dataset, "'\"\\;") {
		return nil, fmt.Errorf("redshift: invalid schema name %q", dataset)
	}

	query := fmt.Sprintf(
		"SELECT table_name, column_name, data_type, is_nullable "+
			"FROM SVV_COLUMNS WHERE table_schema LIKE '%s' "+
			"ORDER BY table_name, ordinal_position",
		dataset,
	)

	res, err := p.Query(ctx, query, nil)
	if err != nil {
		return nil, fmt.Errorf("redshift: list columns failed: %w", err)
	}

	var out []gowarehouse.TableColumns
	for _, row := range res.Rows {
		table := columnString(row["table_name"])
		if table == "" || isRedshiftCatalogTable(table) {
			continue
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name: columnString(row["column_name"]),
			Type: normalizeRedshiftType(columnString(row["data_type"])),
			// SVV_COLUMNS says "YES"/"NO"; DescribeTable says Nullable as an
			// int32, which GetTableSchemaInDataset reads as != 0.
			Nullable: columnString(row["is_nullable"]) == "YES",
		})
	}
	return out, nil
}

// isRedshiftCatalogTable reports whether a name is one ListTablesInDataset
// drops. Shared with that method so the two filters cannot drift apart.
func isRedshiftCatalogTable(name string) bool {
	return strings.HasPrefix(name, "pg_") ||
		strings.HasPrefix(name, "stl_") ||
		strings.HasPrefix(name, "svv_")
}

// columnString renders a Data API cell as a string. SVV_COLUMNS returns
// varchar columns, which extractFieldValue hands back as Go strings; anything
// else is rendered rather than dropped so a surprise shows up in the result
// instead of as an empty name.
func columnString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

var _ gowarehouse.ColumnLister = (*RedshiftProvider)(nil)
