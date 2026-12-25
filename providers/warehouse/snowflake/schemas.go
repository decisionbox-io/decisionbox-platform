package snowflake

import (
	"context"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// sfSchemaListQuery reads the connected database's INFORMATION_SCHEMA, which
// only shows the tables the current role can access.
const sfSchemaListQuery = `SELECT DISTINCT table_schema AS schema_name
FROM information_schema.tables
WHERE table_schema <> 'INFORMATION_SCHEMA'
ORDER BY 1`

// ListSchemas names the schemas of the connected database holding a table the
// current role can access. It never reads a table's rows.
func (p *SnowflakeProvider) ListSchemas(ctx context.Context) ([]string, error) {
	res, err := p.Query(ctx, sfSchemaListQuery, nil)
	if err != nil {
		return nil, err
	}
	return gowarehouse.SchemaNames(res), nil
}
