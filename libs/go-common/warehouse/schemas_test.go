package warehouse

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

type listingProvider struct {
	Provider
	schemas []string
	err     error
}

func (p listingProvider) ListSchemas(context.Context) ([]string, error) {
	return p.schemas, p.err
}

func TestListSchemasIsFoundBehindAMiddleware(t *testing.T) {
	inner := listingProvider{schemas: []string{"public", "sales"}}
	got, supported, err := ListSchemas(context.Background(), plainWrapper{inner: inner})
	if err != nil || !supported || !reflect.DeepEqual(got, []string{"public", "sales"}) {
		t.Fatalf("want the inner provider's schemas, got %v %v %v", got, supported, err)
	}
}

func TestListSchemasWithoutTheCapabilityIsUnsupported(t *testing.T) {
	got, supported, err := ListSchemas(context.Background(), plainWrapper{})
	if err != nil || supported || got == nil || len(got) != 0 {
		t.Fatalf("want unsupported with an empty list, got %v %v %v", got, supported, err)
	}
}

func TestListSchemasPassesTheErrorOn(t *testing.T) {
	_, supported, err := ListSchemas(context.Background(), listingProvider{err: errors.New("permission denied")})
	if err == nil || !supported {
		t.Fatalf("want the provider's error, got %v %v", supported, err)
	}
}

func TestListSchemasNeverReturnsNil(t *testing.T) {
	got, _, err := ListSchemas(context.Background(), listingProvider{})
	if err != nil || got == nil {
		t.Fatalf("want an empty list, got %#v %v", got, err)
	}
}

func TestSchemaNamesReadsTheFirstColumnWhateverItsCase(t *testing.T) {
	upper := &QueryResult{
		Columns: []string{"SCHEMA_NAME"},
		Rows:    []map[string]interface{}{{"SCHEMA_NAME": "PUBLIC"}, {"SCHEMA_NAME": []byte("SALES")}},
	}
	if got := SchemaNames(upper); !reflect.DeepEqual(got, []string{"PUBLIC", "SALES"}) {
		t.Fatalf("upper case: got %v", got)
	}
	// A driver that reports no column list: the alias is read case-insensitively.
	noColumns := &QueryResult{Rows: []map[string]interface{}{{"Schema_Name": "dbo"}, {"schema_name": ""}, {"schema_name": nil}}}
	if got := SchemaNames(noColumns); !reflect.DeepEqual(got, []string{"dbo"}) {
		t.Fatalf("no columns: got %v", got)
	}
	if got := SchemaNames(nil); got == nil || len(got) != 0 {
		t.Fatalf("nil result: got %#v", got)
	}
}

func TestPGSchemaListQueryLeavesOutTheSystemSchemas(t *testing.T) {
	for _, want := range []string{"information_schema.tables", "'information_schema'", "'pg_catalog'", "LEFT(table_schema, 3) <> 'pg_'", "table_type = 'BASE TABLE'", "AS schema_name"} {
		if !strings.Contains(PGSchemaListQuery, want) {
			t.Errorf("query is missing %q:\n%s", want, PGSchemaListQuery)
		}
	}
}
