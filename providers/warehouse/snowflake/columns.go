package snowflake

import (
	"context"
	"fmt"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns in the schema in one round trip.
//
// GetTableSchemaInDataset's query with the table predicate dropped and a join
// to INFORMATION_SCHEMA.TABLES in its place, restricted to base tables so the
// result is the set ListTablesInDataset returns and not that set plus every
// view (see warehouse.ColumnLister).
//
// The dataset is upper-cased, as both neighbouring methods do: Snowflake stores
// unquoted identifiers folded to upper case, so a lower-cased schema name
// matches nothing. Table names come back as the catalogue holds them, which is
// exactly what ListTablesInDataset returns, so the two sets compare directly.
//
// The row count is not read: the per-table path takes a second statement
// against INFORMATION_SCHEMA.TABLES for it, and it is not part of the
// structure.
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
	defer rows.Close()

	var out []gowarehouse.TableColumns
	for rows.Next() {
		var table, name, dataType, nullable string
		if err := rows.Scan(&table, &name, &dataType, &nullable); err != nil {
			return nil, fmt.Errorf("snowflake: scan column failed: %w", err)
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name:     name,
			Type:     normalizeSnowflakeType(dataType),
			Nullable: nullable == "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("snowflake: column iteration error: %w", err)
	}
	return out, nil
}

var _ gowarehouse.ColumnLister = (*SnowflakeProvider)(nil)
