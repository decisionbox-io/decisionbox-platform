package mssql

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns in the schema in one round trip.
//
// GetTableSchemaInDataset's query with the table predicate dropped and a join
// to INFORMATION_SCHEMA.TABLES in its place, so the result carries base tables
// only — the set ListTablesInDataset returns. Without the join this would also
// describe views, which the per-table path never returns, and the two would
// disagree permanently (see warehouse.ColumnLister).
//
// The row count is not read: the per-table path reaches for
// sys.dm_db_partition_stats and then sys.partitions to get it, which is a
// second and sometimes third round trip per table for a number that is not
// part of the structure.
func (p *MSSQLProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = p.schema
	}

	rows, err := p.client.QueryContext(ctx,
		`SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE
		   FROM INFORMATION_SCHEMA.COLUMNS c
		   JOIN INFORMATION_SCHEMA.TABLES t
		     ON t.TABLE_SCHEMA = c.TABLE_SCHEMA
		    AND t.TABLE_NAME = c.TABLE_NAME
		  WHERE c.TABLE_SCHEMA = @p1
		    AND t.TABLE_TYPE = 'BASE TABLE'
		  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
		dataset,
	)
	if err != nil {
		return nil, fmt.Errorf("mssql: list columns failed: %w", err)
	}
	defer rows.Close()

	var out []gowarehouse.TableColumns
	for rows.Next() {
		var table, name, dataType, nullable string
		if err := rows.Scan(&table, &name, &dataType, &nullable); err != nil {
			return nil, fmt.Errorf("mssql: scan column failed: %w", err)
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name:     name,
			Type:     normalizeMSSQLType(dataType),
			Nullable: nullable == "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("mssql: column iteration error: %w", err)
	}
	return out, nil
}

var _ gowarehouse.ColumnLister = (*MSSQLProvider)(nil)
