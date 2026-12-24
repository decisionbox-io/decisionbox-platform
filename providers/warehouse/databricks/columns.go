package databricks

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns in the schema in one round trip.
//
// GetTableSchemaInDataset's query with the table predicate dropped and a join
// to information_schema.tables in its place. The predicate on that join is
// `table_type IN ('MANAGED','EXTERNAL')` and not `= 'BASE TABLE'`, because that
// is what ListTablesInDataset uses: Unity Catalog reports a table's type as
// MANAGED or EXTERNAL rather than BASE TABLE, so the conventional predicate
// would return nothing at all here while the per-table path returned
// everything (see warehouse.ColumnLister).
//
// Single-quoted literals rather than ? parameters, as the neighbouring methods
// do — the Databricks SQL driver mishandles multiple positional parameters, and
// the schema name is checked by validIdentifier first.
//
// The row count is not read: the per-table path runs DESCRIBE EXTENDED for it,
// one statement per table, and gets 0 on any table whose statistics have never
// been computed.
func (p *DatabricksProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = p.schema
	}
	if !validIdentifier(dataset) {
		return nil, fmt.Errorf("databricks: invalid schema name %q", dataset)
	}

	query := fmt.Sprintf(
		`SELECT c.table_name, c.column_name, c.data_type, c.is_nullable
		   FROM %[1]s.information_schema.columns c
		   JOIN %[1]s.information_schema.tables t
		     ON t.table_schema = c.table_schema
		    AND t.table_name = c.table_name
		  WHERE c.table_schema = '%[2]s'
		    AND t.table_type IN ('MANAGED', 'EXTERNAL')
		  ORDER BY c.table_name, c.ordinal_position`,
		p.catalog, dataset,
	)

	rows, err := p.client.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("databricks: list columns failed: %w", err)
	}
	defer rows.Close()

	var out []gowarehouse.TableColumns
	for rows.Next() {
		var table, name, dataType, nullable string
		if err := rows.Scan(&table, &name, &dataType, &nullable); err != nil {
			return nil, fmt.Errorf("databricks: scan column failed: %w", err)
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name:     name,
			Type:     normalizeDatabricksType(dataType),
			Nullable: nullable == "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("databricks: column iteration error: %w", err)
	}
	return out, nil
}

var _ gowarehouse.ColumnLister = (*DatabricksProvider)(nil)
