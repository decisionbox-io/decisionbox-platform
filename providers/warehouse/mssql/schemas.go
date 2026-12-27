package mssql

import (
	"context"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// msSchemaListQuery reads the current database's INFORMATION_SCHEMA.TABLES,
// which only shows the tables the account holds a permission on.
const msSchemaListQuery = `SELECT DISTINCT TABLE_SCHEMA AS schema_name
FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA NOT IN ('INFORMATION_SCHEMA', 'sys')
ORDER BY 1`

// ListSchemas names the schemas of the current database holding a table the
// account can access. It never reads a table's rows.
func (p *MSSQLProvider) ListSchemas(ctx context.Context) ([]string, error) {
	res, err := p.Query(ctx, msSchemaListQuery, nil)
	if err != nil {
		return nil, err
	}
	return gowarehouse.SchemaNames(res), nil
}
