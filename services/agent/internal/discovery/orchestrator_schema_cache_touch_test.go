package discovery

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// Where a run slides its cache's retention. The whole point of moving the
// clock onto the last use is that a project in daily use never loses its
// cache — which is true only if the paths that USE one actually say so, in
// every shape a datasource comes in.

// A table-shaped datasource: the run is built on these rows, so the retention
// runs from here.
func TestDiscoverSchemas_TouchesTheCacheOnATableHit(t *testing.T) {
	cache := &stubCache{hit: fakeSchemas()}
	o := &Orchestrator{projectID: "proj-1", warehouseID: "ds-a", schemaCache: cache, warehouseHash: "hash-abc"}

	if _, err := o.discoverSchemas(context.Background()); err != nil {
		t.Fatalf("discoverSchemas: %v", err)
	}
	got := cache.touches()
	if len(got) != 1 {
		t.Fatalf("touches = %v, want exactly one", got)
	}
	want := touchedKey{projectID: "proj-1", warehouseID: "ds-a", hash: "hash-abc"}
	if got[0] != want {
		t.Errorf("touched %+v, want %+v — a touch on the wrong key moves nothing", got[0], want)
	}
}

// A catalog-shaped datasource has no table rows to speak for it: its single
// catalog row is the whole of its cache, so the touch has to happen on the
// branch that accepts an empty table map.
func TestDiscoverSchemas_TouchesTheCacheOnACatalogOnlyHit(t *testing.T) {
	cache := &catalogStubCache{refs: []string{"sessions", "country"}}
	o := &Orchestrator{projectID: "proj-1", warehouseID: "ga", schemaCache: cache, warehouseHash: "hash-abc"}

	if _, err := o.discoverSchemas(context.Background()); err != nil {
		t.Fatalf("discoverSchemas: %v", err)
	}
	got := cache.touches()
	if len(got) != 1 {
		t.Fatalf("touches = %v, want exactly one — a catalog source lapses otherwise", got)
	}
	if want := (touchedKey{projectID: "proj-1", warehouseID: "ga", hash: "hash-abc"}); got[0] != want {
		t.Errorf("touched %+v, want %+v", got[0], want)
	}
}

// Nothing was used, so nothing is kept alive. A miss that renewed the lease
// would keep an unusable cache (wrong config hash, or no rows at all) sitting
// in the collection for another retention period.
func TestDiscoverSchemas_DoesNotTouchOnAMiss(t *testing.T) {
	cache := &catalogStubCache{} // no tables, no catalog
	o := &Orchestrator{
		projectID: "proj-1", warehouseID: "ds-a", schemaCache: cache, warehouseHash: "hash-abc",
		warehouse: &fakeProvider{}, statusReporter: &StatusReporter{},
	}

	if _, err := o.discoverSchemas(context.Background()); err == nil {
		t.Fatal("an empty cache over a source with no tables must be an error")
	}
	if got := cache.touches(); len(got) != 0 {
		t.Errorf("touched %v on a cache miss, want none", got)
	}
}

// The cache was read and is usable. A failed bookkeeping write is a warning,
// never a reason to refuse work the operator asked for — the run would be
// refused over the one thing that cannot affect its result.
func TestDiscoverSchemas_ATouchFailureDoesNotStopTheRun(t *testing.T) {
	cache := &stubCache{hit: fakeSchemas(), touchErr: errors.New("mongo is briefly unreachable")}
	o := &Orchestrator{projectID: "proj-1", warehouseID: "ds-a", schemaCache: cache, warehouseHash: "hash-abc"}

	got, err := o.discoverSchemas(context.Background())
	if err != nil {
		t.Fatalf("discoverSchemas: %v — a failed touch must not fail the run", err)
	}
	if len(got) == 0 {
		t.Error("the schemas the run was given were dropped along with the failed touch")
	}
}

// TouchCache is reached with a nil cache on the paths where the cache is
// optional, and must be a no-op there rather than a panic.
func TestTouchCache_NilCacheIsANoOp(t *testing.T) {
	TouchCache(context.Background(), nil, "proj-1", "ds-a", "hash-abc")
}

// A multi-warehouse run reads each datasource's cache separately, so it has to
// touch them separately: one touch per ready datasource, and none for a
// datasource it skipped. A skipped secondary is not in use, and renewing its
// lease would keep a cache nothing can read.
func TestBuildDatasourceContext_TouchesEachReadyDatasourceOnly(t *testing.T) {
	cache := &multiTouchCache{
		byDatasource: map[string]map[string]models.TableSchema{
			"primary":   fakeSchemas(),
			"secondary": fakeSchemas(),
			// "unindexed" is absent, and its source has no tables to read.
		},
	}
	o := newMultiWarehouseOrchestratorForTouch(t, cache)

	if _, err := o.buildDatasourceContext(context.Background()); err != nil {
		t.Fatalf("buildDatasourceContext: %v", err)
	}

	touched := map[string]int{}
	for _, k := range cache.touches() {
		if k.projectID != "proj-1" {
			t.Errorf("touched the wrong project: %+v", k)
		}
		touched[k.warehouseID]++
	}
	for _, id := range []string{"primary", "secondary"} {
		if touched[id] != 1 {
			t.Errorf("datasource %q touched %d times, want exactly 1", id, touched[id])
		}
	}
	if n := touched["unindexed"]; n != 0 {
		t.Errorf("an unindexed datasource was touched %d times, want 0 — nothing read it", n)
	}
}

// Each datasource is touched under ITS OWN config hash. One hash for all of
// them would move no rows at all for every datasource but the one it belongs
// to, which looks exactly like a touch that worked.
func TestBuildDatasourceContext_TouchesEachDatasourceUnderItsOwnHash(t *testing.T) {
	cache := &multiTouchCache{
		byDatasource: map[string]map[string]models.TableSchema{
			"primary":   fakeSchemas(),
			"secondary": fakeSchemas(),
		},
	}
	o := newMultiWarehouseOrchestratorForTouch(t, cache)

	if _, err := o.buildDatasourceContext(context.Background()); err != nil {
		t.Fatalf("buildDatasourceContext: %v", err)
	}
	for _, k := range cache.touches() {
		if k.hash != cache.hashSeenFor(k.warehouseID) {
			t.Errorf("datasource %q touched under hash %q, but its cache was read at %q",
				k.warehouseID, k.hash, cache.hashSeenFor(k.warehouseID))
		}
		if k.hash == "" {
			t.Errorf("datasource %q touched under an empty hash, which matches no rows", k.warehouseID)
		}
	}
	if len(cache.touches()) == 0 {
		t.Fatal("nothing was touched")
	}
	if strings.EqualFold(cache.hashSeenFor("primary"), cache.hashSeenFor("secondary")) {
		t.Fatal("the fixture gave both datasources the same hash, so this test cannot tell them apart")
	}
}

// --- fixtures ---------------------------------------------------------

// multiTouchCache answers Find per datasource, so one run can have a hit on
// some datasources and a miss on another — the state a touch has to tell
// apart. It records the config hash each datasource's cache was read at, so a
// test can check the touch used the same one.
type multiTouchCache struct {
	stubCache
	byDatasource map[string]map[string]models.TableSchema

	mu       sync.Mutex
	hashSeen map[string]string
}

func (c *multiTouchCache) Find(_ context.Context, _, warehouseID, hash string) (map[string]models.TableSchema, error) {
	c.mu.Lock()
	if c.hashSeen == nil {
		c.hashSeen = map[string]string{}
	}
	c.hashSeen[warehouseID] = hash
	c.mu.Unlock()
	return c.byDatasource[warehouseID], nil
}

func (c *multiTouchCache) hashSeenFor(warehouseID string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.hashSeen[warehouseID]
}

// newMultiWarehouseOrchestratorForTouch builds the smallest orchestrator
// buildDatasourceContext will run on: three datasources, each with a provider,
// and each with its own datasets so their config hashes differ.
func newMultiWarehouseOrchestratorForTouch(t *testing.T, cache SchemaCache) *Orchestrator {
	t.Helper()
	provider := &fakeProvider{dialect: "postgresql"}
	return &Orchestrator{
		projectID:   "proj-1",
		warehouseID: "primary",
		warehouses: []models.WarehouseConfig{
			{ID: "primary", Provider: "postgres", Datasets: []string{"public"}},
			{ID: "secondary", Provider: "postgres", Datasets: []string{"analytics"}},
			{ID: "unindexed", Provider: "postgres", Datasets: []string{"cold"}},
		},
		warehouseProviders: map[string]gowarehouse.Provider{
			"primary":   provider,
			"secondary": provider,
			"unindexed": provider,
		},
		schemaCache:    cache,
		statusReporter: &StatusReporter{},
	}
}
