package snowflake

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

var _ gowarehouse.SchemaLister = (*SnowflakeProvider)(nil)

func TestListSchemasReadsTheConnectedDatabase(t *testing.T) {
	mock := &mockSFClient{
		queryFunc: func(ctx context.Context, query string, args ...interface{}) (*sql.Rows, error) {
			return nil, errors.New("insufficient privileges")
		},
	}
	p := &SnowflakeProvider{client: mock, timeout: 5 * time.Second}

	if _, err := p.ListSchemas(context.Background()); err == nil {
		t.Fatal("want the query's error")
	}
	for _, want := range []string{"FROM information_schema.tables", "<> 'INFORMATION_SCHEMA'", "AS schema_name"} {
		if !strings.Contains(mock.lastQuery, want) {
			t.Errorf("query is missing %q:\n%s", want, mock.lastQuery)
		}
	}
}
