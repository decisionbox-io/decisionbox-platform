package postgres

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

func TestInspectWriteAccessReadsTheCatalogForTheSchema(t *testing.T) {
	for _, tc := range []struct{ schema, want string }{
		{"", "public"},
		{"sales", "sales"},
	} {
		mock := &mockPGClient{
			queryFunc: func(ctx context.Context, query string, args ...interface{}) (*sql.Rows, error) {
				return nil, errors.New("permission denied")
			},
		}
		p := &PostgresProvider{client: mock, schema: tc.schema, timeout: 5 * time.Second}

		rep, err := p.InspectWriteAccess(context.Background())
		if err == nil {
			t.Fatal("want the query's error")
		}
		if rep.Access != gowarehouse.WriteAccessUnknown {
			t.Fatalf("access = %q, want unknown when the catalog can't be read", rep.Access)
		}
		if want := gowarehouse.PGCatalogAccessQuery(tc.want, true); mock.lastQuery != want {
			t.Fatalf("schema %q: ran %q, want the catalog query for %q", tc.schema, mock.lastQuery, tc.want)
		}
	}
}
