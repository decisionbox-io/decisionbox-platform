package discovery

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/agentplugin"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// fpWarehouse is a table-shaped provider whose structure the test controls.
// Embeds the interface so only the methods under test need implementing.
type fpWarehouse struct {
	gowarehouse.Provider
	tables    map[string][]string                   // dataset -> table names
	columns   map[string][]gowarehouse.ColumnSchema // "dataset.table" -> columns
	listErr   error
	schemaErr error
	perTable  int // how many per-table reads happened
	listCalls int
}

func (w *fpWarehouse) ListTablesInDataset(_ context.Context, dataset string) ([]string, error) {
	w.listCalls++
	if w.listErr != nil {
		return nil, w.listErr
	}
	return w.tables[dataset], nil
}

func (w *fpWarehouse) GetTableSchemaInDataset(_ context.Context, dataset, table string) (*gowarehouse.TableSchema, error) {
	w.perTable++
	if w.schemaErr != nil {
		return nil, w.schemaErr
	}
	return &gowarehouse.TableSchema{
		Name: table,
		// A row count the fallback happens to read must not reach the
		// fingerprint.
		RowCount: 9_999_999,
		Columns:  w.columns[dataset+"."+table],
	}, nil
}

// fpBulkWarehouse is the same source with the bulk capability.
type fpBulkWarehouse struct {
	*fpWarehouse
	bulkCalls int
}

func (w *fpBulkWarehouse) ListColumns(_ context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	w.bulkCalls++
	out := make([]gowarehouse.TableColumns, 0, len(w.tables[dataset]))
	for _, t := range w.tables[dataset] {
		out = append(out, gowarehouse.TableColumns{Table: t, Columns: w.columns[dataset+"."+t]})
	}
	return out, nil
}

func newFPWarehouse() *fpWarehouse {
	return &fpWarehouse{
		tables: map[string][]string{"sales": {"orders", "items"}},
		columns: map[string][]gowarehouse.ColumnSchema{
			"sales.orders": {{Name: "id", Type: "INT64"}, {Name: "total", Type: "FLOAT64"}},
			"sales.items":  {{Name: "sku", Type: "STRING"}},
		},
	}
}

// The two paths must produce the SAME fingerprint for the same warehouse. A
// provider without the bulk capability is walked table by table and gives the
// same answer — which is the capability's whole contract, and the one thing
// this mechanism cannot survive being wrong about.
func TestFingerprinter_BulkAndFallbackAgree(t *testing.T) {
	ctx := context.Background()

	plain := newFPWarehouse()
	fallbackRead, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: plain, ProjectID: "p1", Datasets: []string{"sales"},
	}).ReadStructure(ctx)
	if err != nil {
		t.Fatalf("fallback: %v", err)
	}

	bulkSource := &fpBulkWarehouse{fpWarehouse: newFPWarehouse()}
	bulkRead, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: bulkSource, ProjectID: "p1", Datasets: []string{"sales"},
	}).ReadStructure(ctx)
	if err != nil {
		t.Fatalf("bulk: %v", err)
	}
	bulk, fallback := bulkRead.Fingerprint(), fallbackRead.Fingerprint()

	if bulk.Overall != fallback.Overall {
		t.Fatalf("the bulk and fallback reads of the same warehouse must agree:\n bulk     %s (%+v)\n fallback %s (%+v)",
			bulk.Overall, bulk.Tables, fallback.Overall, fallback.Tables)
	}
	if bulk.Source != FingerprintSourceBulk || fallback.Source != FingerprintSourceFallback {
		t.Fatalf("sources = %q / %q", bulk.Source, fallback.Source)
	}

	// And the bulk path actually took one round trip rather than falling
	// through — a test that passed because both walked would prove nothing.
	if bulkSource.bulkCalls != 1 {
		t.Errorf("bulk path made %d bulk calls, want 1", bulkSource.bulkCalls)
	}
	if bulkSource.perTable != 0 {
		t.Errorf("bulk path made %d per-table reads, want none", bulkSource.perTable)
	}
	if plain.perTable != 2 {
		t.Errorf("fallback made %d per-table reads, want 2", plain.perTable)
	}
}

// Keys must be the ones the cache and the index use, or nothing compares.
func TestFingerprinter_KeysAreQualified(t *testing.T) {
	read, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: newFPWarehouse(), ProjectID: "p1", Datasets: []string{"sales"},
	}).ReadStructure(context.Background())
	if err != nil {
		t.Fatalf("ReadStructure: %v", err)
	}
	fp := read.Fingerprint()
	want := map[string]bool{"sales.orders": true, "sales.items": true}
	for _, k := range fp.Keys() {
		if !want[k] {
			t.Errorf("unexpected key %q", k)
		}
		delete(want, k)
	}
	if len(want) != 0 {
		t.Errorf("missing keys: %v", want)
	}
}

// A table scoped out of the project must never appear — on either path.
// Otherwise it trips the comparison forever, and a re-scope (which genuinely
// changes what the index holds) does not trip it at all.
func TestFingerprinter_HonoursTheTableScope(t *testing.T) {
	defer resetListTablesFiltersForTest()
	resetListTablesFiltersForTest()
	agentplugin.RegisterListTablesFilter("test-scope", func(_ context.Context, _, _ string, tables []string) ([]string, error) {
		var kept []string
		for _, t := range tables {
			if t != "items" {
				kept = append(kept, t)
			}
		}
		return kept, nil
	})

	ctx := context.Background()
	for _, tc := range []struct {
		name string
		wh   gowarehouse.Provider
	}{
		{"fallback", newFPWarehouse()},
		{"bulk", &fpBulkWarehouse{fpWarehouse: newFPWarehouse()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			read, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
				Warehouse: tc.wh, ProjectID: "p1", Datasets: []string{"sales"},
			}).ReadStructure(ctx)
			if err != nil {
				t.Fatalf("ReadStructure: %v", err)
			}
			fp := read.Fingerprint()
			if len(fp.Tables) != 1 || fp.Tables[0].Key != "sales.orders" {
				t.Fatalf("a scoped-out table must not appear: %+v", fp.Tables)
			}
		})
	}
}

// A re-scope narrowing the allow list must read as a changed table set.
func TestFingerprinter_RescopeChangesTheFingerprint(t *testing.T) {
	ctx := context.Background()
	resetListTablesFiltersForTest()
	unscopedRead, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: newFPWarehouse(), ProjectID: "p1", Datasets: []string{"sales"},
	}).ReadStructure(ctx)
	if err != nil {
		t.Fatalf("ReadStructure: %v", err)
	}
	unscoped := unscopedRead.Fingerprint()

	defer resetListTablesFiltersForTest()
	agentplugin.RegisterListTablesFilter("test-scope", func(_ context.Context, _, _ string, _ []string) ([]string, error) {
		return []string{"orders"}, nil
	})
	scopedRead, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: newFPWarehouse(), ProjectID: "p1", Datasets: []string{"sales"},
	}).ReadStructure(ctx)
	if err != nil {
		t.Fatalf("ReadStructure: %v", err)
	}
	scoped := scopedRead.Fingerprint()

	if unscoped.Overall == scoped.Overall {
		t.Fatal("a re-scope must read as a changed table set")
	}
}

// A failure is NOT an empty structure. A dataset that cannot be listed, a
// table whose columns cannot be read, a filter that errors — each one would,
// if swallowed, produce a fingerprint claiming those tables are gone.
func TestFingerprinter_FailuresAreNotEmptyStructures(t *testing.T) {
	ctx := context.Background()
	boom := errors.New("pq: SSL is not enabled on the server")

	t.Run("a dataset that cannot be listed", func(t *testing.T) {
		wh := newFPWarehouse()
		wh.listErr = boom
		_, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
			Warehouse: wh, ProjectID: "p1", Datasets: []string{"sales"},
		}).ReadStructure(ctx)
		if err == nil {
			t.Fatal("a dataset that cannot be listed must fail the pass, not report its tables as gone")
		}
	})

	t.Run("a table whose columns cannot be read", func(t *testing.T) {
		wh := newFPWarehouse()
		wh.schemaErr = boom
		_, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
			Warehouse: wh, ProjectID: "p1", Datasets: []string{"sales"},
		}).ReadStructure(ctx)
		if err == nil {
			t.Fatal("an unreadable table must fail the pass")
		}
	})

	t.Run("a filter that errors", func(t *testing.T) {
		defer resetListTablesFiltersForTest()
		resetListTablesFiltersForTest()
		agentplugin.RegisterListTablesFilter("test-scope", func(_ context.Context, _, _ string, _ []string) ([]string, error) {
			return nil, boom
		})
		_, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
			Warehouse: newFPWarehouse(), ProjectID: "p1", Datasets: []string{"sales"},
		}).ReadStructure(ctx)
		if err == nil {
			t.Fatal("a filter error must fail the pass: a structure that silently omits a dataset reads as the dataset having been dropped")
		}
	})
}

// Several datasets are one structure.
func TestFingerprinter_SpansDatasets(t *testing.T) {
	wh := newFPWarehouse()
	wh.tables["ops"] = []string{"events"}
	wh.columns["ops.events"] = []gowarehouse.ColumnSchema{{Name: "at", Type: "TIMESTAMP"}}

	read, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: wh, ProjectID: "p1", Datasets: []string{"sales", "ops"},
	}).ReadStructure(context.Background())
	if err != nil {
		t.Fatalf("ReadStructure: %v", err)
	}
	if len(read.Tables) != 3 {
		t.Fatalf("expected three tables across two datasets, got %+v", read.Fingerprint().Keys())
	}
}

// A bulk read that blocks must time out rather than wedge the run.
//
// The indexing process starts from a background context and the providers pass
// it straight to QueryContext, so without a bound a metadata query that never
// answers leaves the project stuck in indexing with nothing to end it — on a
// forced rebuild as much as an ordinary run. The per-table walk has always been
// bounded; this is the path that was not.
func TestFingerprinter_ABlockedBulkReadTimesOut(t *testing.T) {
	// The production bound is minutes, which distinguishes slow from stuck on a
	// real warehouse. Shortened here so the test asserts THAT it is bounded
	// rather than waiting for the bound.
	original := fingerprintBulkTimeout
	fingerprintBulkTimeout = 50 * time.Millisecond
	defer func() { fingerprintBulkTimeout = original }()

	blocked := &blockingBulkWarehouse{fpWarehouse: newFPWarehouse(), released: make(chan struct{})}
	defer close(blocked.released)

	// A context with no deadline of its own, as the index run has.
	done := make(chan error, 1)
	go func() {
		_, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{
			Warehouse: blocked, ProjectID: "p1", Datasets: []string{"sales"},
		}).ReadStructure(context.Background())
		done <- err
	}()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a blocked bulk read must fail, not succeed")
		}
		if !strings.Contains(err.Error(), "did not return its columns") {
			t.Fatalf("the error must say the source did not answer: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the bulk read was not bounded: the run would sit in indexing indefinitely")
	}
}

// blockingBulkWarehouse answers ListColumns only when the context ends, which
// is what a metadata query under lock looks like from here.
type blockingBulkWarehouse struct {
	*fpWarehouse
	released chan struct{}
}

func (w *blockingBulkWarehouse) ListColumns(ctx context.Context, _ string) ([]gowarehouse.TableColumns, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-w.released:
		return nil, nil
	}
}
