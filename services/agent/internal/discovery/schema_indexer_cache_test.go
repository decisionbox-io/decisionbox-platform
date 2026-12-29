package discovery

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// Unit tests for SchemaIndexer.resolveSchemas — the cache-aware branch
// of the discover_schemas phase. Extracted from BuildIndex so it can be
// exercised without a live Qdrant.
//
// Covers: nil cache, empty hash disables cache, cache hit, cache miss
// → save, Find error → fallthrough, Save error → run continues,
// DiscoverSchemas error surfaces, zero-schema discovery skips save.

// --- stubs ------------------------------------------------------------

type stubSchemaSource struct {
	result    map[string]models.TableSchema
	err       error
	callCount int32
}

func (s *stubSchemaSource) DiscoverSchemas(_ context.Context) (map[string]models.TableSchema, error) {
	atomic.AddInt32(&s.callCount, 1)
	if s.err != nil {
		return nil, s.err
	}
	return s.result, nil
}

func (s *stubSchemaSource) calls() int32 {
	return atomic.LoadInt32(&s.callCount)
}

type stubCache struct {
	hit map[string]models.TableSchema
	// cachedKeys is what CachedKeys reports. nil means "derive it from hit",
	// which is the consistent state and what most tests want; set it
	// explicitly to describe a cache that diverges from the structure.
	cachedKeys    map[string]struct{}
	cachedKeysSet bool
	keysErr       error
	columns       map[string][]models.ColumnInfo
	findErr       error
	saveErr       error
	// onSave runs at the moment of the replacement, before it is applied, so a
	// test can observe what the rest of the world looks like while a rebuild
	// is halfway through: the cache is about to change and the index has not.
	onSave func()
	touchErr      error
	finds         int32
	saves         int32
	savedKey      struct {
		projectID, warehouseID, hash string
		schemas                      map[string]models.TableSchema
	}
	// touched records the (project, datasource, hash) of every Touch, in
	// order, so a test can assert which datasources a run slid the retention
	// on — and that it slid them at all.
	touchMu sync.Mutex
	touched []touchedKey
}

type touchedKey struct {
	projectID, warehouseID, hash string
}

func (c *stubCache) Find(_ context.Context, projectID, warehouseID, hash string) (map[string]models.TableSchema, error) {
	atomic.AddInt32(&c.finds, 1)
	if c.findErr != nil {
		return nil, c.findErr
	}
	if c.hit == nil {
		return nil, nil
	}
	// Return a shallow copy so the caller can't mutate the stored hit
	// accidentally between test cases.
	out := make(map[string]models.TableSchema, len(c.hit))
	for k, v := range c.hit {
		out[k] = v
	}
	return out, nil
}

func (c *stubCache) Save(_ context.Context, projectID, warehouseID, hash string, schemas map[string]models.TableSchema) error {
	atomic.AddInt32(&c.saves, 1)
	if c.onSave != nil {
		c.onSave()
	}
	c.savedKey.projectID = projectID
	c.savedKey.warehouseID = warehouseID
	c.savedKey.hash = hash
	c.savedKey.schemas = schemas
	// A save REPLACES what the cache holds, columns included. Mirrored here
	// because a stub whose ColumnsFor read a map Save never touched hid a real
	// ordering bug: the change record read the previous columns after the
	// rebuild had already overwritten them, so every column change was
	// recorded as no column change. A real store caught it; this stub had said
	// it was fine.
	if c.columns == nil {
		c.columns = map[string][]models.ColumnInfo{}
	}
	for key, sch := range schemas {
		c.columns[key] = sch.Columns
	}
	return c.saveErr
}

func (c *stubCache) CachedKeys(_ context.Context, projectID, warehouseID, hash string) (map[string]struct{}, error) {
	if c.keysErr != nil {
		return nil, c.keysErr
	}
	if c.cachedKeysSet {
		return c.cachedKeys, nil
	}
	out := make(map[string]struct{}, len(c.hit))
	for k := range c.hit {
		out[k] = struct{}{}
	}
	return out, nil
}

func (c *stubCache) ColumnsFor(_ context.Context, projectID, warehouseID, hash string, requested []string) (map[string][]models.ColumnInfo, error) {
	out := make(map[string][]models.ColumnInfo, len(requested))
	for _, k := range requested {
		if cols, ok := c.columns[k]; ok {
			out[k] = cols
		}
	}
	return out, nil
}

func (c *stubCache) UpsertTables(context.Context, string, string, string, map[string]models.TableSchema) error {
	return nil
}

func (c *stubCache) DeleteTables(context.Context, string, string, string, []string) error {
	return nil
}

func (c *stubCache) Touch(_ context.Context, projectID, warehouseID, hash string) error {
	c.touchMu.Lock()
	c.touched = append(c.touched, touchedKey{projectID: projectID, warehouseID: warehouseID, hash: hash})
	c.touchMu.Unlock()
	return c.touchErr
}

// touches returns a copy of the recorded Touch calls.
func (c *stubCache) touches() []touchedKey {
	c.touchMu.Lock()
	defer c.touchMu.Unlock()
	return append([]touchedKey(nil), c.touched...)
}

func fakeSchemas() map[string]models.TableSchema {
	return map[string]models.TableSchema{
		"dbo.orders": {
			TableName:    "dbo.orders",
			RowCount:     42,
			Columns:      []models.ColumnInfo{{Name: "id", Type: "INTEGER"}},
			DiscoveredAt: time.Date(2026, 4, 24, 0, 0, 0, 0, time.UTC),
		},
	}
}

// --- tests ------------------------------------------------------------

func TestResolveSchemas_NoCache_RunsDiscovery(t *testing.T) {
	src := &stubSchemaSource{result: fakeSchemas()}
	si := &SchemaIndexer{Discovery: src}

	got, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if fromCache {
		t.Error("fromCache should be false when Cache is nil")
	}
	if len(got) != 1 {
		t.Errorf("got %d schemas, want 1", len(got))
	}
	if src.calls() != 1 {
		t.Errorf("DiscoverSchemas calls = %d, want 1", src.calls())
	}
}

func TestResolveSchemas_EmptyHashDisablesCache(t *testing.T) {
	// Cache wired but no hash → behave exactly like nil cache. Guards
	// against a boot path that wires the cache but fails to compute
	// the hash; we MUST NOT query the cache with an empty hash.
	src := &stubSchemaSource{result: fakeSchemas()}
	cache := &stubCache{hit: fakeSchemas()} // would hit if consulted
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: ""}

	_, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if fromCache {
		t.Error("fromCache should be false when WarehouseHash is empty")
	}
	if cache.finds != 0 {
		t.Errorf("cache.Find called %d times with empty hash; must be 0", cache.finds)
	}
	if cache.saves != 0 {
		t.Errorf("cache.Save called %d times with empty hash; must be 0", cache.saves)
	}
	if src.calls() != 1 {
		t.Errorf("DiscoverSchemas calls = %d, want 1", src.calls())
	}
}

func TestResolveSchemas_CacheHit_SkipsDiscovery(t *testing.T) {
	src := &stubSchemaSource{result: fakeSchemas()}
	cache := &stubCache{hit: fakeSchemas()}
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-a"}

	got, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if !fromCache {
		t.Error("fromCache should be true on cache hit")
	}
	if _, ok := got["dbo.orders"]; !ok {
		t.Errorf("expected hit contents, got %+v", got)
	}
	if src.calls() != 0 {
		t.Errorf("DiscoverSchemas called %d times on cache hit; must be 0", src.calls())
	}
	if cache.saves != 0 {
		t.Error("cache.Save must not be called on a hit")
	}
}

func TestResolveSchemas_CacheMiss_RunsDiscoveryAndSaves(t *testing.T) {
	src := &stubSchemaSource{result: fakeSchemas()}
	cache := &stubCache{hit: nil} // cold
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-b"}

	_, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if fromCache {
		t.Error("fromCache should be false on a miss")
	}
	if src.calls() != 1 {
		t.Errorf("DiscoverSchemas calls = %d, want 1", src.calls())
	}
	if cache.saves != 1 {
		t.Errorf("cache.Save calls = %d, want 1", cache.saves)
	}
	if cache.savedKey.hash != "hash-b" {
		t.Errorf("Save called with hash=%q, want %q", cache.savedKey.hash, "hash-b")
	}
	if cache.savedKey.projectID != "p" {
		t.Errorf("Save called with projectID=%q, want %q", cache.savedKey.projectID, "p")
	}
	if _, ok := cache.savedKey.schemas["dbo.orders"]; !ok {
		t.Errorf("Save called with unexpected schemas: %+v", cache.savedKey.schemas)
	}
}

func TestResolveSchemas_FindError_FallsThroughToDiscovery(t *testing.T) {
	// Transient Mongo error on Find must NOT fail the run — we still
	// have a working Discovery path.
	src := &stubSchemaSource{result: fakeSchemas()}
	cache := &stubCache{findErr: errors.New("mongo temporarily unavailable")}
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-c"}

	got, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v (Find error must not surface)", err)
	}
	if fromCache {
		t.Error("fromCache should be false when Find returned an error")
	}
	if len(got) != 1 {
		t.Errorf("got %d schemas, want 1", len(got))
	}
	if src.calls() != 1 {
		t.Errorf("DiscoverSchemas calls = %d, want 1", src.calls())
	}
	if cache.saves != 1 {
		t.Errorf("cache.Save should still be attempted after Find error, got %d saves", cache.saves)
	}
}

// A save that FAILS now fails the run, where it used to be best-effort.
//
// That was safe only because the re-index wiped the cache before the run, so a
// failed save left NO rows. It no longer wipes, and the save clears the
// previous rows before writing — so finishing would publish fresh vectors over
// stale samples under an unchanged configuration hash, which the cache's
// readers serve immediately. A credential replaced with a more restricted one
// would then go on handing the model rows the new one may not read, with the
// project reporting ready.
//
// Declining to CERTIFY the index is not enough: that only stops a future run
// reusing it. Failing restores the property the wipe used to provide.
func TestResolveSchemas_SaveError_FailsTheRun(t *testing.T) {
	src := &stubSchemaSource{result: fakeSchemas()}
	cache := &stubCache{saveErr: errors.New("disk full")}
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-d"}

	_, _, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err == nil {
		t.Fatal("a rebuild that cannot replace the cache must fail, not finish over the rows it was meant to replace")
	}
	if !strings.Contains(err.Error(), "could not replace") {
		t.Fatalf("the error must say what was left in place: %v", err)
	}
}

func TestResolveSchemas_DiscoveryError_Surfaces(t *testing.T) {
	// A real Discovery error is a run-killing failure — the caller
	// records it and fails the run.
	wantErr := errors.New("warehouse auth rejected")
	src := &stubSchemaSource{err: wantErr}
	cache := &stubCache{}
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-e"}

	_, _, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err == nil {
		t.Fatal("expected discovery error to surface")
	}
	if !errors.Is(err, wantErr) {
		t.Errorf("err = %v, want wrap of %v", err, wantErr)
	}
	if cache.saves != 0 {
		t.Error("cache.Save must not be called when discovery fails")
	}
}

func TestResolveSchemas_EmptyDiscovery_SkipsSave(t *testing.T) {
	// Zero-schema discovery happens for a legitimately empty dataset
	// or a permission issue that didn't trigger a hard error. Saving
	// an empty cache entry would poison future runs; the indexer
	// leaves the cache untouched and lets the downstream "no tables
	// discovered" check fail the run.
	src := &stubSchemaSource{result: map[string]models.TableSchema{}}
	cache := &stubCache{}
	si := &SchemaIndexer{Discovery: src, Cache: cache, WarehouseHash: "hash-f"}

	got, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if fromCache {
		t.Error("fromCache should be false")
	}
	if len(got) != 0 {
		t.Errorf("got %d schemas, want 0", len(got))
	}
	if cache.saves != 0 {
		t.Error("cache.Save must not be called when discovery returned 0 tables")
	}
}

func TestResolveSchemas_ContextCancelled_PropagatesThroughDiscovery(t *testing.T) {
	// Cancellation during a miss must propagate — the worker relies
	// on ctx.Err to decide whether to mark the project failed or
	// orphaned-stale.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	src := &stubSchemaSource{err: context.Canceled}
	si := &SchemaIndexer{Discovery: src}

	_, _, _, err := si.resolveSchemas(ctx, IndexOptions{ProjectID: "p"}, true)
	if err == nil {
		t.Fatal("expected context cancellation to surface via discovery error")
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
}

// An index run that answers from the cache is built on those rows, so it is a
// use of them. The path that makes this matter is Retry: it preserves the
// cache, so a run that failed long ago and is retried now would otherwise
// finish ready on rows dated from the original attempt and have them reaped
// shortly after.
func TestResolveSchemas_CacheHitTouchesTheCache(t *testing.T) {
	cache := &stubCache{hit: fakeSchemas()}
	si := &SchemaIndexer{Cache: cache, WarehouseID: "ds-a", WarehouseHash: "hash-abc"}

	_, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if !fromCache {
		t.Fatal("the fixture is not exercising a cache hit")
	}
	got := cache.touches()
	if len(got) != 1 {
		t.Fatalf("touches = %v, want exactly one", got)
	}
	if want := (touchedKey{projectID: "p", warehouseID: "ds-a", hash: "hash-abc"}); got[0] != want {
		t.Errorf("touched %+v, want %+v", got[0], want)
	}
}

// A miss discovers and saves, and the save is what dates those rows — there is
// nothing to slide.
func TestResolveSchemas_CacheMissDoesNotTouch(t *testing.T) {
	cache := &stubCache{}
	src := &stubSchemaSource{result: fakeSchemas()}
	si := &SchemaIndexer{Cache: cache, Discovery: src, WarehouseID: "ds-a", WarehouseHash: "hash-abc"}

	if _, fromCache, _, err := si.resolveSchemas(context.Background(), IndexOptions{ProjectID: "p"}, true); err != nil || fromCache {
		t.Fatalf("resolveSchemas: fromCache=%v err=%v", fromCache, err)
	}
	if got := cache.touches(); len(got) != 0 {
		t.Errorf("touched %v on a cache miss, want none", got)
	}
	if atomic.LoadInt32(&cache.saves) != 1 {
		t.Error("the miss did not save, so the fixture is not exercising the path")
	}
}
