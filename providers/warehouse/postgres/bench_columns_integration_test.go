//go:build integration_postgres

package postgres

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// TestIntegration_ListColumns_Cost measures what the structural read costs
// against what the per-table read it replaces costs, on a warehouse of the
// size this exists for.
//
// Reported rather than asserted: the numbers depend on the machine, and a
// threshold would be a flaky test rather than a fact. Which is also why it is
// OPT-IN and does not run in CI — the agreement test beside it is the guard,
// this is a measurement.
//
//	BENCH_TABLES=1400 go test -tags integration_postgres -run Cost -v ./...
//
// Use a table count near the warehouse you care about. Below a few hundred the
// single join is planner-dependent and the result is noise: the per-table walk
// is nearly free on a local container, where a round trip costs almost nothing.
func TestIntegration_ListColumns_Cost(t *testing.T) {
	v := os.Getenv("BENCH_TABLES")
	if v == "" {
		t.Skip("set BENCH_TABLES=<n> to measure the cost of a structural read")
	}
	tables, err := strconv.Atoi(v)
	if err != nil {
		t.Fatalf("BENCH_TABLES: %v", err)
	}

	provider, cleanup := setupPostgres(t)
	defer cleanup()
	const columnsPerTable = 30

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
	defer cancel()

	// Seed a warehouse of the stated size. One statement per table, batched, so
	// the setup itself is not the slow part.
	seedStart := time.Now()
	const batch = 50
	for i := 0; i < tables; i += batch {
		sql := ""
		for j := i; j < i+batch && j < tables; j++ {
			sql += fmt.Sprintf("CREATE TABLE bench_%04d (id bigint", j)
			for c := range columnsPerTable - 1 {
				sql += fmt.Sprintf(", col_%02d text", c)
			}
			sql += ");\n"
		}
		if _, err := provider.Query(ctx, sql, nil); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	t.Logf("seeded %d tables x %d columns in %s", tables, columnsPerTable, time.Since(seedStart).Round(time.Millisecond))

	lister, ok := gowarehouse.AsColumnLister(provider)
	if !ok {
		t.Fatal("postgres must implement ColumnLister")
	}

	// One untimed read first. The measurement compares three ways of reading
	// the same catalog, and whichever ran first would otherwise also pay for
	// warming it — at 200 tables that artifact was larger than the difference
	// being measured.
	if _, err := lister.ListColumns(ctx, "public"); err != nil {
		t.Fatalf("warm-up ListColumns: %v", err)
	}

	// 1. The structural read, bulk: one query for the whole dataset.
	bulkStart := time.Now()
	bulk, err := lister.ListColumns(ctx, "public")
	if err != nil {
		t.Fatalf("ListColumns: %v", err)
	}
	bulkDur := time.Since(bulkStart)

	// 2. The structural read, fallback: list, then one metadata read per table.
	fallbackStart := time.Now()
	names, err := provider.ListTablesInDataset(ctx, "public")
	if err != nil {
		t.Fatalf("ListTablesInDataset: %v", err)
	}
	for _, name := range names {
		if _, err := provider.GetTableSchemaInDataset(ctx, "public", name); err != nil {
			t.Fatalf("GetTableSchemaInDataset(%q): %v", name, err)
		}
	}
	fallbackDur := time.Since(fallbackStart)

	// 3. What a rebuild's schema discovery costs for the same tables: the same
	//    per-table metadata read PLUS a sample query each, which is what
	//    DiscoverSchemas actually does. The description and embedding passes
	//    that follow it are not measurable here — they are the LLM bill — and
	//    they are the larger half of what a reused index saves.
	discoveryStart := time.Now()
	for _, name := range names {
		if _, err := provider.GetTableSchemaInDataset(ctx, "public", name); err != nil {
			t.Fatalf("GetTableSchemaInDataset(%q): %v", name, err)
		}
		q := fmt.Sprintf("SELECT * FROM %s LIMIT 5", provider.QuoteRef("public", name))
		if _, err := provider.Query(ctx, q, nil); err != nil {
			t.Fatalf("sample %q: %v", name, err)
		}
	}
	discoveryDur := time.Since(discoveryStart)

	t.Logf("tables=%d columns/table=%d", len(bulk), columnsPerTable)
	t.Logf("  structural read, bulk      %12s   round trips: 1", bulkDur.Round(time.Millisecond))
	t.Logf("  structural read, fallback  %12s   round trips: %d", fallbackDur.Round(time.Millisecond), 1+2*len(names))
	t.Logf("  schema discovery (no LLM)  %12s   round trips: %d", discoveryDur.Round(time.Millisecond), 1+3*len(names))
	if bulkDur > 0 {
		t.Logf("  bulk vs the discovery it decides against: %.1fx faster here", float64(discoveryDur)/float64(bulkDur))
	}
	// The round-trip counts are the invariant; the durations are this machine's.
	// On a LOCAL container a round trip is near-free, so the per-table walk is
	// far cheaper here than against a real warehouse, where every one of those
	// thousands of round trips carries the network. Read the counts as the
	// result and the durations as a floor.
	t.Log("  note: durations are local-container figures; the saving scales with per-round-trip latency, and the counts above are what carries it")
}
