package databricks

import (
	"context"
	"fmt"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListColumns is GetTableSchemaInDataset's query with the table predicate
// dropped and a join to information_schema.tables in its place.
//
// That join's predicate is `table_type IN ('MANAGED','EXTERNAL')` rather than
// `= 'BASE TABLE'`, because it is what ListTablesInDataset uses: Unity Catalog
// reports MANAGED or EXTERNAL, so the conventional predicate would return
// nothing here while the per-table path returned everything.
//
// Single-quoted literals rather than ? parameters, as the neighbouring methods
// do — the Databricks SQL driver mishandles multiple positional parameters, and
// validIdentifier has already checked the schema name.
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
	return gowarehouse.ScanTableColumns(rows, "databricks", normalizeDatabricksType)
}

var _ gowarehouse.ColumnLister = (*DatabricksProvider)(nil)
