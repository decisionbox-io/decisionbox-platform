package mssql

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

var _ gowarehouse.SchemaLister = (*MSSQLProvider)(nil)

func TestListSchemasLeavesOutTheSystemSchemas(t *testing.T) {
	mock := &mockMSClient{
		queryFunc: func(ctx context.Context, query string, args ...interface{}) (*sql.Rows, error) {
			return nil, errors.New("login failed")
		},
	}
	p := &MSSQLProvider{client: mock, timeout: 5 * time.Second}

	if _, err := p.ListSchemas(context.Background()); err == nil {
		t.Fatal("want the query's error")
	}
	for _, want := range []string{"FROM INFORMATION_SCHEMA.TABLES", "NOT IN ('INFORMATION_SCHEMA', 'sys')", "AS schema_name"} {
		if !strings.Contains(mock.lastQuery, want) {
			t.Errorf("query is missing %q:\n%s", want, mock.lastQuery)
		}
	}
}
