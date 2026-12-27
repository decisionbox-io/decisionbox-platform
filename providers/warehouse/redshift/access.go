package redshift

import (
	"context"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// InspectWriteAccess reads the account's privileges on its schema from the
// catalog Redshift shares with PostgreSQL. It never reads a table's rows and
// never tries a write.
func (p *RedshiftProvider) InspectWriteAccess(ctx context.Context) (gowarehouse.AccessReport, error) {
	schema := p.dataset
	if schema == "" {
		schema = "public"
	}
	res, err := p.Query(ctx, gowarehouse.PGCatalogAccessQuery(schema, false), nil)
	if err != nil {
		return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessUnknown}, err
	}
	return gowarehouse.PGCatalogAccessReport(res), nil
}
