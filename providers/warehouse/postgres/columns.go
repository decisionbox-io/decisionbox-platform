package postgres

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns is GetTableSchemaInDataset's query with the table predicate
// dropped and a join to information_schema.tables in its place. The join is the
// point: information_schema.columns describes views and materialised views
// alongside base tables, while ListTablesInDataset returns base tables only.
func (p *PostgresProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = p.schema
	}

	rows, err := p.client.QueryContext(ctx,
		`SELECT c.table_name, c.column_name, c.data_type, c.is_nullable
		   FROM information_schema.columns c
		   JOIN information_schema.tables t
		     ON t.table_schema = c.table_schema
		    AND t.table_name = c.table_name
		  WHERE c.table_schema = $1
		    AND t.table_type = 'BASE TABLE'
		  ORDER BY c.table_name, c.ordinal_position`,
		dataset,
	)
	if err != nil {
		return nil, fmt.Errorf("postgres: list columns failed: %w", err)
	}
	return gowarehouse.ScanTableColumns(rows, "postgres", normalizePostgresType)
}

var _ gowarehouse.ColumnLister = (*PostgresProvider)(nil)
