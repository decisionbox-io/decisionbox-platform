package postgres

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns reads every table's columns in the schema in one round trip.
//
// It is GetTableSchemaInDataset's query with the table predicate dropped and a
// join to information_schema.tables put in its place. The join is the whole
// point: information_schema.columns describes views and materialised views
// alongside base tables, while ListTablesInDataset returns base tables only —
// so without it this would report tables the per-table path denies, which is a
// disagreement nothing about the database reconciles (see
// warehouse.ColumnLister).
//
// The row count is not read. ListColumns answers what the structure is, and a
// per-table pg_class lookup for a number that changes on every insert is not
// part of that.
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
	defer rows.Close()

	// Ordered by table, so each table's columns arrive together and the result
	// is built by appending rather than by grouping through a map — which also
	// keeps the column order the ordinal_position order, as the per-table path
	// returns it.
	var out []gowarehouse.TableColumns
	for rows.Next() {
		var table, name, dataType, nullable string
		if err := rows.Scan(&table, &name, &dataType, &nullable); err != nil {
			return nil, fmt.Errorf("postgres: scan column failed: %w", err)
		}
		if len(out) == 0 || out[len(out)-1].Table != table {
			out = append(out, gowarehouse.TableColumns{Table: table})
		}
		cur := &out[len(out)-1]
		cur.Columns = append(cur.Columns, gowarehouse.ColumnSchema{
			Name: name,
			Type: normalizePostgresType(dataType),
			// Read, although the caller that motivated this interface ignores
			// it, so that the two paths return identical values: the contract
			// is that they agree, and a field left unset here would show up as
			// a disagreement that is this method's omission rather than the
			// database's.
			Nullable: nullable == "YES",
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("postgres: column iteration error: %w", err)
	}
	return out, nil
}

// The provider must keep satisfying the capability: a signature change on
// either side otherwise un-implements it silently, and a caller's type
// assertion then falls back to the per-table walk with nothing failing to
// build and nothing in the logs.
var _ gowarehouse.ColumnLister = (*PostgresProvider)(nil)
