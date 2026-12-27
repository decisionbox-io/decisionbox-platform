package warehouse

import (
	"context"
	"strings"
	"testing"
)

type inspectingProvider struct {
	Provider
	report AccessReport
}

func (p inspectingProvider) InspectWriteAccess(context.Context) (AccessReport, error) {
	return p.report, nil
}

type plainWrapper struct {
	Provider
	inner Provider
}

func (w plainWrapper) Unwrap() Provider { return w.inner }

func TestInspectWriteAccessIsFoundBehindAMiddleware(t *testing.T) {
	inner := inspectingProvider{report: AccessReport{Access: WriteAccessNone}}
	got, err := InspectWriteAccess(context.Background(), plainWrapper{inner: inner})
	if err != nil || got.Access != WriteAccessNone {
		t.Fatalf("want none through the wrapper, got %+v %v", got, err)
	}
}

func TestInspectWriteAccessWithoutTheCapabilityIsUnknown(t *testing.T) {
	got, err := InspectWriteAccess(context.Background(), plainWrapper{})
	if err != nil || got.Access != WriteAccessUnknown {
		t.Fatalf("want unknown, got %+v %v", got, err)
	}
}

func TestPGCatalogAccessReport(t *testing.T) {
	cases := []struct {
		name string
		row  map[string]interface{}
		want WriteAccess
	}{
		{"read only", map[string]interface{}{"writable_tables": int64(0), "schema_create": false, "superuser": false}, WriteAccessNone},
		{"writes a table", map[string]interface{}{"writable_tables": "3", "schema_create": "f", "superuser": "f"}, WriteAccessFound},
		{"creates in the schema", map[string]interface{}{"writable_tables": int64(0), "schema_create": "t", "superuser": nil}, WriteAccessFound},
		{"superuser", map[string]interface{}{"WRITABLE_TABLES": 0, "SCHEMA_CREATE": false, "SUPERUSER": true}, WriteAccessFound},
	}
	for _, c := range cases {
		got := PGCatalogAccessReport(&QueryResult{Rows: []map[string]interface{}{c.row}})
		if got.Access != c.want {
			t.Errorf("%s: want %s, got %+v", c.name, c.want, got)
		}
	}
	if got := PGCatalogAccessReport(&QueryResult{}); got.Access != WriteAccessUnknown {
		t.Errorf("no row: want unknown, got %+v", got)
	}
}

func TestPGCatalogAccessQueryQuotesTheSchema(t *testing.T) {
	q := PGCatalogAccessQuery("o'brien", true)
	if !strings.Contains(q, "'TRUNCATE'") {
		t.Fatalf("PostgreSQL's check leaves out TRUNCATE: %s", q)
	}
	if strings.Contains(PGCatalogAccessQuery("public", false), "TRUNCATE") {
		t.Fatal("Redshift's check asks for TRUNCATE, which it does not know")
	}
	if want := "'o''brien'"; !strings.Contains(q, want) {
		t.Fatalf("schema not quoted as a literal: %s", q)
	}
}
