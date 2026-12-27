package postgres

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

var _ gowarehouse.SchemaLister = (*PostgresProvider)(nil)

func TestListSchemasRunsTheCatalogQuery(t *testing.T) {
	mock := &mockPGClient{
		queryFunc: func(ctx context.Context, query string, args ...interface{}) (*sql.Rows, error) {
			return nil, errors.New("permission denied")
		},
	}
	p := &PostgresProvider{client: mock, timeout: 5 * time.Second}

	if _, err := p.ListSchemas(context.Background()); err == nil {
		t.Fatal("want the query's error")
	}
	if mock.lastQuery != gowarehouse.PGSchemaListQuery {
		t.Fatalf("ran %q, want the shared catalog query", mock.lastQuery)
	}
}

func TestSSLModeOffersItsValues(t *testing.T) {
	meta, _ := gowarehouse.GetProviderMeta("postgres")
	for _, f := range meta.ConfigFields {
		if f.Key != "sslmode" {
			continue
		}
		if want := gowarehouse.Choices("disable", "require", "verify-ca", "verify-full"); !reflect.DeepEqual(f.Options, want) {
			t.Fatalf("sslmode options = %v, want %v", f.Options, want)
		}
		if f.Default != "require" {
			t.Fatalf("sslmode default = %q, want require", f.Default)
		}
		return
	}
	t.Fatal("no sslmode field")
}
