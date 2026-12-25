package redshift

import (
	"context"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// ListSchemas names the schemas holding a table the account can access, from
// the information_schema Redshift shares with PostgreSQL. It never reads a
// table's rows.
func (p *RedshiftProvider) ListSchemas(ctx context.Context) ([]string, error) {
	res, err := p.Query(ctx, gowarehouse.PGSchemaListQuery, nil)
	if err != nil {
		return nil, err
	}
	return gowarehouse.SchemaNames(res), nil
}
