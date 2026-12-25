package mssql

import (
	"context"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// msAccessQuery reads the signed-in account's effective write permissions in
// the current database: server sysadmin, the fixed roles that write, and any
// INSERT, UPDATE, DELETE, ALTER or CONTROL it holds at database level.
const msAccessQuery = `SELECT
  IS_SRVROLEMEMBER('sysadmin') AS sysadmin,
  IS_ROLEMEMBER('db_owner') AS db_owner,
  IS_ROLEMEMBER('db_datawriter') AS db_datawriter,
  IS_ROLEMEMBER('db_ddladmin') AS db_ddladmin,
  (SELECT COUNT(*) FROM fn_my_permissions(NULL, 'DATABASE')
    WHERE permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'ALTER', 'CONTROL', 'CREATE TABLE', 'ALTER ANY SCHEMA')) AS db_write`

func msAccessReport(res *gowarehouse.QueryResult) gowarehouse.AccessReport {
	if res == nil || len(res.Rows) == 0 {
		return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessUnknown}
	}
	row := res.Rows[0]
	var found []string
	for _, role := range []string{"sysadmin", "db_owner", "db_datawriter", "db_ddladmin"} {
		if gowarehouse.TruthyValue(gowarehouse.RowValue(row, role)) {
			found = append(found, role)
		}
	}
	if gowarehouse.CountValue(gowarehouse.RowValue(row, "db_write")) > 0 {
		found = append(found, "INSERT")
	}
	if len(found) > 0 {
		return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessFound, Found: found}
	}
	return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessNone}
}

// InspectWriteAccess reads the account's effective permissions in the
// database. It never reads a table's rows and never tries a write.
func (p *MSSQLProvider) InspectWriteAccess(ctx context.Context) (gowarehouse.AccessReport, error) {
	res, err := p.Query(ctx, msAccessQuery, nil)
	if err != nil {
		return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessUnknown}, err
	}
	return msAccessReport(res), nil
}
