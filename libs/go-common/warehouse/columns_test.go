package warehouse

import (
	"context"
	"testing"
)

// bareProvider implements Provider and nothing else.
type bareProvider struct{ Provider }

// listerProvider implements Provider and ColumnLister.
type listerProvider struct {
	Provider
	called string
}

func (p *listerProvider) ListColumns(_ context.Context, dataset string) ([]TableColumns, error) {
	p.called = dataset
	return []TableColumns{{Table: "orders", Columns: []ColumnSchema{{Name: "id", Type: "INT64"}}}}, nil
}

// wrapper is a middleware-shaped decorator: it satisfies Provider by embedding
// and exposes Unwrap, as the registered middlewares do.
type wrapper struct{ inner Provider }

func (w *wrapper) Unwrap() Provider { return w.inner }
func (w *wrapper) Query(ctx context.Context, q string, p map[string]interface{}) (*QueryResult, error) {
	return w.inner.Query(ctx, q, p)
}
func (w *wrapper) ListTables(ctx context.Context) ([]string, error) { return w.inner.ListTables(ctx) }
func (w *wrapper) ListTablesInDataset(ctx context.Context, d string) ([]string, error) {
	return w.inner.ListTablesInDataset(ctx, d)
}
func (w *wrapper) GetTableSchema(ctx context.Context, t string) (*TableSchema, error) {
	return w.inner.GetTableSchema(ctx, t)
}
func (w *wrapper) GetTableSchemaInDataset(ctx context.Context, d, t string) (*TableSchema, error) {
	return w.inner.GetTableSchemaInDataset(ctx, d, t)
}
func (w *wrapper) GetDataset() string                         { return w.inner.GetDataset() }
func (w *wrapper) SQLDialect() string                         { return w.inner.SQLDialect() }
func (w *wrapper) QuoteRef(parts ...string) string            { return w.inner.QuoteRef(parts...) }
func (w *wrapper) SQLFixPrompt() string                       { return w.inner.SQLFixPrompt() }
func (w *wrapper) ValidateReadOnly(ctx context.Context) error { return w.inner.ValidateReadOnly(ctx) }
func (w *wrapper) ValidateSQL(ctx context.Context, s string) error {
	return w.inner.ValidateSQL(ctx, s)
}
func (w *wrapper) HealthCheck(ctx context.Context) error { return w.inner.HealthCheck(ctx) }
func (w *wrapper) Close() error                          { return w.inner.Close() }

func TestAsColumnLister_ReportsWhatTheProviderIs(t *testing.T) {
	if _, ok := AsColumnLister(&bareProvider{}); ok {
		t.Fatal("a provider that does not implement ColumnLister must report false, or every such source is asked for a bulk read it cannot do")
	}
	lister := &listerProvider{}
	got, ok := AsColumnLister(lister)
	if !ok {
		t.Fatal("a provider that implements ColumnLister must report true")
	}
	if _, err := got.ListColumns(context.Background(), "sales"); err != nil {
		t.Fatalf("ListColumns: %v", err)
	}
	if lister.called != "sales" {
		t.Fatalf("the probe must return the provider itself, not an adapter: dataset reached the provider as %q", lister.called)
	}
}

// A wrapper that does not re-declare the capability must HIDE it, and
// AsColumnLister must not look through the wrapper to find it.
//
// This is the point of the probe being a plain assertion rather than
// FindCapability. ListColumns executes against the source, and a middleware
// that filters which tables and columns a caller may see would be bypassed by
// a bulk read taken from the provider underneath it — the result would both
// disagree with the filtered per-table read for good and return what the
// middleware exists to withhold.
func TestAsColumnLister_DoesNotLookThroughAWrapper(t *testing.T) {
	wrapped := &wrapper{inner: &listerProvider{}}
	if _, ok := AsColumnLister(wrapped); ok {
		t.Fatal("AsColumnLister reached through a wrapper; a bulk read must never bypass a middleware")
	}
	// And the capability IS reachable through the unwrap chain, so this is a
	// deliberate refusal rather than a chain that happens not to work: if this
	// ever starts failing, someone has switched the probe to FindCapability.
	if _, ok := FindCapability[ColumnLister](wrapped); !ok {
		t.Fatal("test fixture is wrong: the wrapper must expose the inner ColumnLister via Unwrap")
	}
}
