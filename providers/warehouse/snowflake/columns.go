package snowflake

import (
	"context"
	"fmt"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns is GetTableSchemaInDataset's query with the table predicate
// dropped and a join to INFORMATION_SCHEMA.TABLES in its place, restricted to
// base tables so the result is the set ListTablesInDataset returns.
//
// The dataset is upper-cased as both neighbouring methods do: Snowflake folds
// unquoted identifiers to upper case, so a lower-cased schema name matches
// nothing.
func (p *SnowflakeProvider) ListColumns(ctx context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	if dataset == "" {
		dataset = p.schema
	}

	query := fmt.Sprintf(
		`SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE
		   FROM %[1]s.INFORMATION_SCHEMA.COLUMNS c
		   JOIN %[1]s.INFORMATION_SCHEMA.TABLES t
		     ON t.TABLE_SCHEMA = c.TABLE_SCHEMA
		    AND t.TABLE_NAME = c.TABLE_NAME
		  WHERE c.TABLE_SCHEMA = ?
		    AND t.TABLE_TYPE = 'BASE TABLE'
		  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
		p.database,
	)

	rows, err := p.client.QueryContext(ctx, query, strings.ToUpper(dataset))
	if err != nil {
		return nil, fmt.Errorf("snowflake: list columns failed: %w", err)
	}
	return gowarehouse.ScanTableColumns(rows, "snowflake", normalizeSnowflakeType)
}

var _ gowarehouse.ColumnLister = (*SnowflakeProvider)(nil)
