package mssql

import (
	"context"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

func TestMSSQLAccessReport(t *testing.T) {
	read := map[string]interface{}{"sysadmin": int64(0), "db_owner": int64(0), "db_datawriter": int64(0), "db_ddladmin": int64(0), "db_write": int64(0), "object_write": int64(0)}
	if got := msAccessReport(&gowarehouse.QueryResult{Rows: []map[string]interface{}{read}}); got.Access != gowarehouse.WriteAccessNone {
		t.Fatalf("db_datareader only: want none, got %+v", got)
	}
	writer := map[string]interface{}{"sysadmin": int64(0), "db_owner": int64(0), "db_datawriter": int64(1), "db_ddladmin": int64(0), "db_write": int64(3)}
	got := msAccessReport(&gowarehouse.QueryResult{Rows: []map[string]interface{}{writer}})
	if got.Access != gowarehouse.WriteAccessFound || len(got.Found) != 2 {
		t.Fatalf("db_datawriter: want write with two kinds, got %+v", got)
	}

	// UPDATE on one table, granted to a role the account is in.
	onTable := map[string]interface{}{"sysadmin": int64(0), "db_owner": int64(0), "db_datawriter": int64(0), "db_ddladmin": int64(0), "db_write": int64(0), "object_write": int64(1)}
	if got := msAccessReport(&gowarehouse.QueryResult{Rows: []map[string]interface{}{onTable}}); got.Access != gowarehouse.WriteAccessFound {
		t.Fatalf("a table-level grant: want write, got %+v", got)
	}
}

func TestMSSQLInspectWriteAccessRunsThePermissionQuery(t *testing.T) {
	mock := &mockMSClient{}
	p := &MSSQLProvider{client: mock, timeout: 5 * time.Second}

	rep, err := p.InspectWriteAccess(context.Background())
	if err == nil {
		t.Fatal("want the query's error")
	}
	if rep.Access != gowarehouse.WriteAccessUnknown {
		t.Fatalf("access = %q, want unknown when permissions can't be read", rep.Access)
	}
	if mock.lastQuery != msAccessQuery {
		t.Fatalf("ran %q, want the permission query", mock.lastQuery)
	}
	if got := msAccessReport(nil); got.Access != gowarehouse.WriteAccessUnknown {
		t.Fatalf("no result = %+v, want unknown", got)
	}
}
