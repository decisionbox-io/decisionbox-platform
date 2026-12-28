//go:build integration_postgres

package postgres

import (
	"context"
	"reflect"
	"sort"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// agreementSQL adds the objects that make the bulk read and the per-table read
// disagree if ListColumns gets its table predicate wrong. Created in the test
// rather than in the shared seedSQL, which other tests assert table counts
// against.
//
//   - a VIEW and a MATERIALIZED VIEW appear in information_schema.columns but
//     not in ListTablesInDataset: the classic extra table
//   - a PARTITIONED table and its partitions are all BASE TABLE, so all of
//     them must appear in both
//   - an EMPTY table has columns but no rows
//   - a table in ANOTHER SCHEMA must appear in neither read of `public`
//   - quoted / mixed-case / reserved-word names must survive both paths
const agreementSQL = `
CREATE TABLE empty_table (id integer, label text);
CREATE TABLE "MixedCase" (id integer, "CamelCol" text);
CREATE TABLE measurements (
    id        integer NOT NULL,
    taken_at  timestamptz NOT NULL,
    reading   numeric(10,2)
) PARTITION BY RANGE (taken_at);
CREATE TABLE measurements_2026 PARTITION OF measurements
    FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE VIEW all_types_view AS SELECT id, col_text FROM all_types;
CREATE MATERIALIZED VIEW all_types_matview AS SELECT id FROM all_types;
CREATE SCHEMA other_schema;
CREATE TABLE other_schema.hidden (id integer, secret text);
`

// TestIntegration_ListColumns_AgreesWithPerTableRead is the guard the whole
// bulk-read capability rests on.
//
// A caller compares a bulk read against a structure recorded earlier, and the
// structure recorded earlier came from the per-table path. If the two
// enumerate different tables — or describe the same column with different
// types — every comparison reports a change, forever, and nothing anybody does
// to the database reconciles them. The symptom in production is a datasource
// that rebuilds its whole index on every run with no error anywhere; the cause
// is three characters of SQL in a predicate.
//
// So this asserts the contract literally: the same table set, and
// column-for-column equality with GetTableSchemaInDataset over the same
// database.
func TestIntegration_ListColumns_AgreesWithPerTableRead(t *testing.T) {
	provider, cleanup := setupPostgres(t)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	if _, err := provider.Query(ctx, agreementSQL, nil); err != nil {
		t.Fatalf("seed agreement fixtures: %v", err)
	}

	lister, ok := gowarehouse.AsColumnLister(provider)
	if !ok {
		t.Fatal("postgres must implement ColumnLister")
	}

	bulk, err := lister.ListColumns(ctx, "public")
	if err != nil {
		t.Fatalf("ListColumns: %v", err)
	}
	perTableNames, err := provider.ListTablesInDataset(ctx, "public")
	if err != nil {
		t.Fatalf("ListTablesInDataset: %v", err)
	}

	// 1. The same table set, exactly.
	bulkNames := make([]string, 0, len(bulk))
	for _, tc := range bulk {
		bulkNames = append(bulkNames, tc.Table)
	}
	sort.Strings(bulkNames)
	sort.Strings(perTableNames)
	if !reflect.DeepEqual(bulkNames, perTableNames) {
		t.Fatalf("table sets disagree — this is permanent false drift, not a cosmetic difference\n bulk: %v\n list: %v", bulkNames, perTableNames)
	}

	// 2. Column-for-column equality, per table.
	for _, tc := range bulk {
		want, err := provider.GetTableSchemaInDataset(ctx, "public", tc.Table)
		if err != nil {
			t.Fatalf("GetTableSchemaInDataset(%q): %v", tc.Table, err)
		}
		if !reflect.DeepEqual(tc.Columns, want.Columns) {
			t.Errorf("columns disagree for %q\n bulk: %+v\n per-table: %+v", tc.Table, tc.Columns, want.Columns)
		}
	}

	// 3. The fixtures that would expose a wrong predicate are actually
	//    present, so a passing test means the predicate was exercised rather
	//    than that nothing interesting was in the database.
	present := map[string]bool{}
	for _, n := range bulkNames {
		present[n] = true
	}
	for _, must := range []string{"all_types", "empty_table", "MixedCase", "measurements", "measurements_2026"} {
		if !present[must] {
			t.Errorf("expected base table %q in the bulk read", must)
		}
	}
	for _, mustNot := range []string{"all_types_view", "all_types_matview", "hidden"} {
		if present[mustNot] {
			t.Errorf("%q must not appear: a view, a materialised view and another schema's table are all in information_schema.columns and none is in ListTablesInDataset", mustNot)
		}
	}
}

// A dataset with no tables answers empty rather than erroring, because the
// caller treats "no tables" as a fact about the source, not a failure.
func TestIntegration_ListColumns_EmptySchema(t *testing.T) {
	provider, cleanup := setupPostgres(t)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if _, err := provider.Query(ctx, "CREATE SCHEMA vacant", nil); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	lister, _ := gowarehouse.AsColumnLister(provider)
	got, err := lister.ListColumns(ctx, "vacant")
	if err != nil {
		t.Fatalf("ListColumns on an empty schema must not error: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("ListColumns on an empty schema = %v, want none", got)
	}
}

// An empty dataset argument resolves to the provider's configured schema, as
// ListTablesInDataset does — the two are compared against each other, so they
// have to default the same way.
func TestIntegration_ListColumns_DefaultsToConfiguredSchema(t *testing.T) {
	provider, cleanup := setupPostgres(t)
	defer cleanup()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	lister, _ := gowarehouse.AsColumnLister(provider)
	defaulted, err := lister.ListColumns(ctx, "")
	if err != nil {
		t.Fatalf("ListColumns(\"\"): %v", err)
	}
	explicit, err := lister.ListColumns(ctx, "public")
	if err != nil {
		t.Fatalf("ListColumns(\"public\"): %v", err)
	}
	if !reflect.DeepEqual(defaulted, explicit) {
		t.Fatal("ListColumns(\"\") must resolve to the configured schema, as ListTablesInDataset does")
	}
}
