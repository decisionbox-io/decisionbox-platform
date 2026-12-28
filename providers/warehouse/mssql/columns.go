package mssql

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns is GetTableSchemaInDataset's query with the table predicate
// dropped and a join to INFORMATION_SCHEMA.TABLES in its place, so the result
// carries base tables only — the set ListTablesInDataset returns, and not that
// set plus every view.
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
	return gowarehouse.ScanTableColumns(rows, "mssql", normalizeMSSQLType)
}

var _ gowarehouse.ColumnLister = (*MSSQLProvider)(nil)
