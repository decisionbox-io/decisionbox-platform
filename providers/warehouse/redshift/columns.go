package redshift

import (
	"context"
	"fmt"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns with one SVV_COLUMNS statement.
//
// Redshift reads per-table metadata through the Data API's DescribeTable, so
// this is a different read of the same facts and two things are what make them
// agree:
//
//   - The schema match is LIKE, not =. ListTablesInDataset passes the dataset
//     to the Data API as SchemaPattern, where `%` and `_` are wildcards — so an
//     ordinary name like `sales_eu` is already a pattern there, and matching
//     exactly here would return a different set of tables for it.
//   - The name-prefix filter is shared with ListTablesInDataset, so neither
//     path reports a catalogue table the other hides.
//
// No table-type predicate, deliberately: the Data API's ListTables returns
// views alongside tables, so SVV_COLUMNS must not filter them either.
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
		table := gowarehouse.CellString(row["table_name"])
		if table == "" || isRedshiftCatalogTable(table) {
			continue
		}
		out = gowarehouse.AppendColumn(out, table, gowarehouse.ColumnSchema{
			Name: gowarehouse.CellString(row["column_name"]),
			Type: normalizeRedshiftType(gowarehouse.CellString(row["data_type"])),
			// SVV_COLUMNS says "YES"/"NO"; DescribeTable says Nullable as an
			// int32, which GetTableSchemaInDataset reads as != 0.
			Nullable: gowarehouse.CellString(row["is_nullable"]) == "YES",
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

var _ gowarehouse.ColumnLister = (*RedshiftProvider)(nil)
