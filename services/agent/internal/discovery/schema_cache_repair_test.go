package discovery

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// How a discovery run repairs a schema cache that is gone or out of date. The
// same run over the real repositories is in
// schema_cache_repair_integration_test.go.

// --- fixtures ---------------------------------------------------------

const (
	repairProject = "p1"
	repairHash    = "cfg1"
)

// repairSource is a warehouse whose structure a test changes between runs, and
// which counts every kind of read.
type repairSource struct {
	fakeProvider
	tables   map[string]map[string][]gowarehouse.ColumnSchema // dataset -> table -> columns
	down     error                                            // every call fails
	bulkErr  error                                            // only the structural read fails
	noTable  map[string]bool                                  // tables whose own read fails
	noList   map[string]bool                                  // datasets that fail to list, in bulk too
	queryErr error

	bulkCalls  int
	tableReads []string
	sampledAs  map[string]bool // datasource ids the sample queries ran under
	onRead     func()
}

func (w *repairSource) ListColumns(_ context.Context, dataset string) ([]gowarehouse.TableColumns, error) {
	w.bulkCalls++
	if w.onRead != nil {
		w.onRead()
	}
	if err := errors.Join(w.down, w.bulkErr); err != nil {
		return nil, err
	}
	if w.noList[dataset] {
		return nil, errors.New("connection reset")
	}
	var out []gowarehouse.TableColumns
	for name, cols := range w.tables[dataset] {
		out = append(out, gowarehouse.TableColumns{Table: name, Columns: cols})
	}
	return out, nil
}

func (w *repairSource) ListTablesInDataset(_ context.Context, dataset string) ([]string, error) {
	if w.onRead != nil {
		w.onRead()
	}
	if w.down != nil {
		return nil, w.down
	}
	if w.noList[dataset] {
		return nil, errors.New("connection reset")
	}
	var out []string
	for name := range w.tables[dataset] {
		out = append(out, name)
	}
	sort.Strings(out)
	return out, nil
}

func (w *repairSource) GetTableSchemaInDataset(_ context.Context, dataset, table string) (*gowarehouse.TableSchema, error) {
	key := dataset + "." + table
	w.tableReads = append(w.tableReads, key)
	if w.down != nil || w.noTable[key] {
		return nil, errors.New("permission denied")
	}
	return &gowarehouse.TableSchema{Name: table, RowCount: 7, Columns: w.tables[dataset][table]}, nil
}

func (w *repairSource) Query(ctx context.Context, _ string, _ map[string]interface{}) (*gowarehouse.QueryResult, error) {
	if w.sampledAs == nil {
		w.sampledAs = map[string]bool{}
	}
	w.sampledAs[gowarehouse.WarehouseIDFromContext(ctx)] = true
	if w.queryErr != nil {
		return nil, w.queryErr
	}
	rows := make([]map[string]interface{}, 5)
	for i := range rows {
		rows[i] = map[string]interface{}{"id": i}
	}
	return &gowarehouse.QueryResult{Rows: rows}, nil
}

func (w *repairSource) reset() { w.bulkCalls, w.tableReads = 0, nil }

func cols(pairs ...string) []gowarehouse.ColumnSchema {
	var out []gowarehouse.ColumnSchema
	for i := 0; i < len(pairs); i += 2 {
		out = append(out, gowarehouse.ColumnSchema{Name: pairs[i], Type: pairs[i+1]})
	}
	return out
}

func newRepairSource() *repairSource {
	return &repairSource{tables: map[string]map[string][]gowarehouse.ColumnSchema{
		"sales": {
			"orders":    cols("id", "INT64", "total", "FLOAT64"),
			"items":     cols("sku", "STRING"),
			"customers": cols("id", "INT64", "email", "STRING"),
		},
	}}
}

// memCache is a schema cache that keeps what is written to it.
type memCache struct {
	rows    map[string]map[string]models.TableSchema // datasource -> table
	refs    map[string][]string
	dims    []string
	saveErr error
	upErr   error
	delErr  error
	touched int
}

func newMemCache() *memCache {
	return &memCache{rows: map[string]map[string]models.TableSchema{}, refs: map[string][]string{}}
}

func (c *memCache) Find(_ context.Context, _, wh, _ string) (map[string]models.TableSchema, error) {
	out := map[string]models.TableSchema{}
	for k, v := range c.rows[wh] {
		out[k] = v
	}
	return out, nil
}
func (c *memCache) Save(_ context.Context, _, wh, _ string, s map[string]models.TableSchema) error {
	if c.saveErr != nil {
		return c.saveErr
	}
	c.rows[wh] = map[string]models.TableSchema{}
	return c.UpsertTables(context.Background(), "", wh, "", s)
}
func (c *memCache) UpsertTables(_ context.Context, _, wh, _ string, s map[string]models.TableSchema) error {
	if c.upErr != nil {
		return c.upErr
	}
	for k, v := range s {
		c.rows[wh][k] = v
	}
	return nil
}
func (c *memCache) DeleteTables(_ context.Context, _, wh, _ string, keys []string) error {
	if c.delErr != nil {
		return c.delErr
	}
	for _, k := range keys {
		delete(c.rows[wh], k)
	}
	return nil
}
func (c *memCache) Touch(context.Context, string, string, string) error { c.touched++; return nil }
func (c *memCache) CachedKeys(_ context.Context, _, wh, _ string) (map[string]struct{}, error) {
	return keySet(c.rows[wh]), nil
}
func (c *memCache) FindCatalog(_ context.Context, _, wh, _ string) ([]string, error) {
	return c.refs[wh], nil
}
func (c *memCache) SaveCatalog(_ context.Context, _, wh, _ string, refs, dims []string) error {
	c.refs[wh], c.dims = refs, dims
	return c.saveErr
}

// memPrints is a FingerprintStore with the real one's rules: Retire answers
// only for the fingerprint it was given, and SaveCheck never touches one.
type memPrints struct {
	entries                        map[string]*models.SchemaFingerprintEntry
	findErr, retireErr, checkErr   error
	validated, checksSaved, retire int
}

func (s *memPrints) Find(_ context.Context, _, wh, _ string) (*models.SchemaFingerprintEntry, error) {
	if s.findErr != nil {
		return nil, s.findErr
	}
	if e := s.entries[wh]; e != nil {
		c := *e
		return &c, nil
	}
	return nil, nil
}
func (s *memPrints) Save(_ context.Context, e *models.SchemaFingerprintEntry) error {
	s.entries[e.WarehouseID] = e
	return nil
}
func (s *memPrints) Validate(_ context.Context, _, wh, _, _ string) error {
	s.validated++
	s.entries[wh].ValidatedAt = time.Now()
	return nil
}
func (s *memPrints) Clear(_ context.Context, _, wh, _ string) error {
	delete(s.entries, wh)
	return nil
}
func (s *memPrints) Retire(_ context.Context, _, wh, _, expected string, last models.SchemaCheck) (bool, error) {
	if s.retireErr != nil {
		return false, s.retireErr
	}
	s.retire++
	e := s.entries[wh]
	if expected == "" {
		return e == nil || e.OverallHash == "", nil
	}
	if e == nil || e.OverallHash != expected {
		return false, nil
	}
	s.entries[wh] = &models.SchemaFingerprintEntry{WarehouseID: wh, LastCheck: &last}
	return true, nil
}
func (s *memPrints) SaveCheck(_ context.Context, _, wh, _ string, c models.SchemaCheck) error {
	if s.checkErr != nil {
		return s.checkErr
	}
	if e := s.entries[wh]; e != nil && e.OverallHash != "" {
		return nil
	}
	s.checksSaved++
	s.entries[wh] = &models.SchemaFingerprintEntry{WarehouseID: wh, LastCheck: &c}
	return nil
}

// failingChanges refuses the first write and then records.
type failingChanges struct {
	stubChanges
	err error
}

func (f *failingChanges) Record(ctx context.Context, r *models.SchemaChangeRecord) error {
	if f.err != nil {
		return f.err
	}
	return f.stubChanges.Record(ctx, r)
}

// phaseLog is the run document, keeping the phase details it was given.
type phaseLog struct {
	fakeRunDoc
	details []string
}

func (p *phaseLog) UpdateStatus(_ context.Context, _ string, _, _, detail string, _ int, _ int) error {
	p.details = append(p.details, detail)
	return nil
}

// repairRun is a project that has been indexed: every table cached, and the
// structure recorded when `confirmed` says.
type repairRun struct {
	t       *testing.T
	source  *repairSource
	cache   *memCache
	prints  *memPrints
	changes *failingChanges
	phases  *phaseLog
	wh      string

	datasets []string
}

func newRepairRun(t *testing.T, confirmed time.Duration) *repairRun {
	t.Helper()
	r := &repairRun{
		t: t, source: newRepairSource(), cache: newMemCache(), changes: &failingChanges{},
		prints: &memPrints{entries: map[string]*models.SchemaFingerprintEntry{}}, phases: &phaseLog{}, wh: "wh_a", datasets: []string{"sales"},
	}
	r.index(confirmed)
	return r
}

// index puts the store in the state a completed index run leaves.
func (r *repairRun) index(confirmed time.Duration) {
	r.cache.rows[r.wh] = map[string]models.TableSchema{}
	read, err := NewSchemaFingerprinter(SchemaFingerprinterOptions{Warehouse: r.source, Datasets: r.datasets}).ReadStructure(context.Background())
	if err != nil {
		r.t.Fatalf("read structure: %v", err)
	}
	for _, tb := range read.Tables {
		sch := models.TableSchema{TableName: tb.Key}
		for _, c := range tb.Columns {
			sch.Columns = append(sch.Columns, models.ColumnInfo{Name: c.Name, Type: c.Type})
		}
		r.cache.rows[r.wh][tb.Key] = sch
	}
	fp, at := read.Fingerprint(), time.Now().Add(-confirmed)
	r.prints.entries[r.wh] = &models.SchemaFingerprintEntry{
		WarehouseID: r.wh, OverallHash: fp.Overall, TableHashes: fp.Tables, ComputedAt: at, ValidatedAt: at,
	}
	r.source.reset()
}

// orchestrator is a fresh run. Its LLM fails the test when called, and any
// failed sample query would reach it if the repair had a SQL fixer.
func (r *repairRun) orchestrator() *Orchestrator {
	r.t.Helper()
	client, err := ai.New(&refusingLLM{t: r.t}, "test/refusing")
	if err != nil {
		r.t.Fatalf("ai.New: %v", err)
	}
	return &Orchestrator{
		projectID: repairProject, runID: "run-9", warehouseID: r.wh, warehouseHash: repairHash,
		warehouse: r.source, datasets: r.datasets, aiClient: client,
		embedder:    &refusingEmbedder{t: r.t},
		schemaCache: r.cache, fingerprints: r.prints, schemaChanges: r.changes,
		statusReporter: newStatusReporter(r.phases, &fakeStepWriter{}, repairProject, "run-9", 100),
	}
}

func (r *repairRun) run() (map[string]models.TableSchema, error) {
	return r.orchestrator().discoverSchemas(context.Background())
}

func (r *repairRun) mustRun() map[string]models.TableSchema {
	r.t.Helper()
	got, err := r.run()
	if err != nil {
		r.t.Fatalf("discoverSchemas: %v", err)
	}
	return got
}

// age makes the last check old enough to be due.
func (r *repairRun) age() {
	e := r.prints.entries[r.wh]
	old := time.Now().Add(-schemaRecheckAfter - time.Hour)
	if e.OverallHash != "" {
		e.ValidatedAt = old
		return
	}
	e.LastCheck.At = old
}

func (r *repairRun) noFingerprint() {
	r.t.Helper()
	if e := r.prints.entries[r.wh]; e != nil && e.OverallHash != "" {
		r.t.Error("a repair left a fingerprint, so the next index run could keep an index it no longer describes")
	}
}

func sortedTables(m map[string]models.TableSchema) []string {
	out := keysOf(m)
	sort.Strings(out)
	return out
}

var allTables = []string{"sales.customers", "sales.items", "sales.orders"}

// --- a cold cache -----------------------------------------------------

func TestRepair_ColdCacheIsRebuiltFromTheSource(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	r.source.queryErr = errors.New("sample refused") // reaches the fixer, if there is one
	announced := false
	r.source.onRead = func() {
		announced = len(r.phases.details) == 1 && strings.HasPrefix(r.phases.details[0], "Rebuilding the cached schemas")
		r.source.onRead = nil
	}

	got := r.mustRun()

	if !announced {
		t.Errorf("phase details = %q: the run must say it is rebuilding before it reads the source", r.phases.details)
	}
	if !reflect.DeepEqual(sortedTables(got), allTables) || !reflect.DeepEqual(sortedTables(r.cache.rows[r.wh]), allTables) {
		t.Errorf("run has %v, cache has %v, want all of %v", sortedTables(got), sortedTables(r.cache.rows[r.wh]), allTables)
	}
	if n := len(r.changes.records); n != 0 {
		t.Errorf("recorded %d changes for an unchanged source", n)
	}
	r.noFingerprint()

	r.source.reset()
	r.mustRun()
	if r.source.bulkCalls != 0 || len(r.source.tableReads) != 0 {
		t.Error("the run after a rebuild read the source again")
	}
}

func TestRepair_ColdCacheUsesTheSamplesTheCacheStores(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	if n := len(r.mustRun()["sales.orders"].SampleData); n != 3 {
		t.Errorf("run has %d sample rows, want the 3 the cache keeps", n)
	}
}

func TestRepair_ColdCacheRecordsAChangeAgainstTheLastKnownStructure(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.mustRun()

	if len(r.changes.records) != 1 {
		t.Fatalf("records = %d, want 1", len(r.changes.records))
	}
	got := r.changes.records[0].RetypedTables
	if len(got) != 1 || got[0].Table != "sales.orders" || !got[0].ColumnsUnknown {
		t.Errorf("retyped = %+v, want sales.orders with its columns unknown: the rows that held them are gone", got)
	}
}

func TestRepair_ColdCacheWithoutReadableMetadataStillRebuilds(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	r.source.bulkErr = errors.New("metadata view not granted")
	if got := r.mustRun(); !reflect.DeepEqual(sortedTables(got), allTables) {
		t.Errorf("got %v", sortedTables(got))
	}
	r.noFingerprint()
}

// What a rebuild could not read is fetched by the next run, and is not reported
// as a change at the source.
func TestRepair_APartialRebuildIsCompletedByTheNextRun(t *testing.T) {
	for name, breakIt := range map[string]func(*repairSource){
		"a dataset does not list": func(w *repairSource) { w.noList = map[string]bool{"web": true} },
		"a table does not read":   func(w *repairSource) { w.noTable = map[string]bool{"web.visits": true} },
	} {
		for _, known := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, baseline %t", name, known), func(t *testing.T) {
				r := newRepairRun(t, time.Hour)
				r.datasets = []string{"sales", "web"}
				r.source.tables["web"] = map[string][]gowarehouse.ColumnSchema{"visits": cols("id", "INT64")}
				r.index(time.Hour)
				delete(r.cache.rows, r.wh)
				if !known {
					delete(r.prints.entries, r.wh)
				}

				breakIt(r.source)
				if got := r.mustRun(); len(got) != 3 {
					t.Fatalf("got %v, want the tables that could be read", sortedTables(got))
				}
				r.source.noList, r.source.noTable = nil, nil
				r.source.reset()

				if got := r.mustRun(); len(got) != 4 || len(r.cache.rows[r.wh]) != 4 {
					t.Errorf("run has %v, cache has %v, want all four", sortedTables(got), sortedTables(r.cache.rows[r.wh]))
				}
				if !reflect.DeepEqual(r.source.tableReads, []string{"web.visits"}) {
					t.Errorf("read %v, want only the missing table", r.source.tableReads)
				}
				if len(r.changes.records) != 0 {
					t.Errorf("records = %+v, but the source never changed", r.changes.records)
				}
				r.source.reset()
				if r.mustRun(); r.source.bulkCalls != 0 {
					t.Error("the run after that checked again")
				}
				r.noFingerprint()
			})
		}
	}
}

func TestRepair_ColdCacheWithoutAStoreStillRebuilds(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	o := r.orchestrator()
	o.fingerprints, o.schemaChanges = nil, nil
	got, err := o.discoverSchemas(context.Background())
	if err != nil || len(got) != 3 || len(r.cache.rows[r.wh]) != 3 {
		t.Errorf("got %d tables, cache %d, err %v", len(got), len(r.cache.rows[r.wh]), err)
	}
}

func TestRepair_ColdCacheThatCannotBeSavedStillRuns(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	r.cache.saveErr = errors.New("mongo is briefly unreachable")
	if got := r.mustRun(); len(got) != 3 {
		t.Errorf("got %v, want the schemas it read", sortedTables(got))
	}
}

func TestRepair_ColdCacheOverAnUnreachableSourceFailsWithBothReasons(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	r.source.down = errors.New("connection refused\nHTTP body with rows")
	_, err := r.run()
	if err == nil {
		t.Fatal("want an error")
	}
	for _, want := range []string{"is empty", "connection refused", "/reindex", `"wh_a"`} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not say %q", err, want)
		}
	}
	if strings.Contains(err.Error(), "HTTP body") {
		t.Errorf("error %q carries more than the driver's first line", err)
	}
}

func TestRepair_ACancelledRunSavesNothing(t *testing.T) {
	for _, cold := range []bool{true, false} {
		r := newRepairRun(t, 30*24*time.Hour)
		r.source.tables["sales"]["orders"] = cols("id", "INT64")
		if cold {
			delete(r.cache.rows, r.wh)
		}
		before := sortedTables(r.cache.rows[r.wh])
		ctx, cancel := context.WithCancel(context.Background())
		r.source.onRead = cancel
		_, err := r.orchestrator().discoverSchemas(ctx)
		if !errors.Is(err, context.Canceled) {
			t.Errorf("cold=%v: err = %v, want the cancellation", cold, err)
		}
		if !reflect.DeepEqual(sortedTables(r.cache.rows[r.wh]), before) || r.prints.retire != 0 {
			t.Errorf("cold=%v: a cancelled repair wrote to the store", cold)
		}
	}
}

// --- a catalog-shaped source ------------------------------------------

type repairCatalog struct {
	repairSource
	items []gowarehouse.CatalogItem
	err   error
	calls int
}

func (c *repairCatalog) Catalog(context.Context) ([]gowarehouse.CatalogItem, error) {
	c.calls++
	return c.items, c.err
}

func TestRepair_AReapedCatalogIsReadAgain(t *testing.T) {
	src := &repairCatalog{items: []gowarehouse.CatalogItem{
		{Ref: "sessions", Kind: gowarehouse.ItemKindMetric, Text: "Sessions"},
		{Ref: "country", Kind: gowarehouse.ItemKindDimension, Text: "Country"},
	}}
	src.down = errors.New("this source has no tables")
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	delete(r.prints.entries, r.wh)
	o := r.orchestrator()
	o.warehouse = src

	got, err := o.discoverSchemas(context.Background())
	if err != nil {
		t.Fatalf("discoverSchemas: %v", err)
	}
	want := []string{"sessions", "country"}
	if got == nil || len(got) != 0 || !reflect.DeepEqual(o.catalogRefs, want) {
		t.Errorf("schemas = %v refs = %v, want no tables and %v", got, o.catalogRefs, want)
	}
	if !reflect.DeepEqual(r.cache.refs[r.wh], want) || !reflect.DeepEqual(r.cache.dims, []string{"country"}) {
		t.Errorf("cached refs = %v dimensions = %v", r.cache.refs[r.wh], r.cache.dims)
	}

	// Warm again: the run reads nothing, however old the last check is.
	r.age()
	o = r.orchestrator()
	o.warehouse = src
	if _, err := o.discoverSchemas(context.Background()); err != nil || src.calls != 1 {
		t.Errorf("err = %v, catalog read %d times, want 1", err, src.calls)
	}
}

// Beside a warehouse, which is where such a source always is.
func TestRepair_AReapedSecondaryCatalogIsReadAgain(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.cache.rows, r.wh)
	src := &repairCatalog{items: []gowarehouse.CatalogItem{
		{Ref: "sessions", Kind: gowarehouse.ItemKindMetric, Text: "Sessions"},
		{Ref: "country", Kind: gowarehouse.ItemKindDimension, Text: "Country"},
	}}
	src.down = errors.New("this source has no tables")
	want := []string{"sessions", "country"}

	for run := 1; run <= 2; run++ {
		o := multiRun(r, src)
		dc, err := o.buildDatasourceContext(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(dc.schemasByDS["wh_a"]) != 3 || len(dc.descriptors) != 2 {
			t.Errorf("run %d: primary has %d tables, %d datasources; want 3 and 2", run, len(dc.schemasByDS["wh_a"]), len(dc.descriptors))
		}
		// Without its refs here, search drops every hit from the source.
		if got := o.catalogRefsByDatasource(dc)["wh_b"]; !reflect.DeepEqual(got, want) {
			t.Errorf("run %d: search admits %v from the catalog source, want %v", run, got, want)
		}
		if src.calls != 1 {
			t.Errorf("run %d: catalog read %d times, want 1", run, src.calls)
		}
	}
	if !reflect.DeepEqual(r.cache.refs["wh_b"], want) || !reflect.DeepEqual(r.cache.dims, []string{"country"}) {
		t.Errorf("cached refs = %v dimensions = %v", r.cache.refs["wh_b"], r.cache.dims)
	}

	delete(r.cache.refs, "wh_b")
	src.err = errors.New("403: no access to the property")
	dc, err := multiRun(r, src).buildDatasourceContext(context.Background())
	if err != nil || len(dc.descriptors) != 1 || dc.descriptors[0].id != "wh_a" {
		t.Errorf("an unreadable catalog source must be skipped: %+v, %v", dc, err)
	}
}

func TestRepair_ACatalogThatCannotBeReadFails(t *testing.T) {
	for name, src := range map[string]*repairCatalog{
		"read fails":        {err: errors.New("quota exceeded")},
		"nothing is usable": {items: []gowarehouse.CatalogItem{{Ref: "x", Kind: gowarehouse.ItemKindMetric}}},
	} {
		r := newRepairRun(t, time.Hour)
		delete(r.cache.rows, r.wh)
		o := r.orchestrator()
		o.warehouse = src
		if _, err := o.discoverSchemas(context.Background()); err == nil || !strings.Contains(err.Error(), "is empty") {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}

// --- the staleness check ----------------------------------------------

func TestRecheck_InsideTheWindowReadsNothing(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter-time.Hour)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.mustRun()
	if r.source.bulkCalls != 0 || len(r.source.tableReads) != 0 {
		t.Errorf("read the source %d times inside the window", r.source.bulkCalls)
	}
	if r.cache.touched != 1 {
		t.Errorf("touched %d times, want 1", r.cache.touched)
	}
}

func TestRecheck_DueAndUnchangedOnlyConfirms(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	r.source.tables["ops"] = map[string][]gowarehouse.ColumnSchema{}
	computed := r.prints.entries[r.wh].ComputedAt
	o := r.orchestrator()
	o.datasets = []string{"sales", "ops"}
	if _, err := o.discoverSchemas(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r.source.bulkCalls != 2 || len(r.source.tableReads) != 0 {
		t.Errorf("%d metadata calls and %d table reads, want one per dataset and none", r.source.bulkCalls, len(r.source.tableReads))
	}
	if r.prints.validated != 1 || !r.prints.entries[r.wh].ComputedAt.Equal(computed) {
		t.Error("an unchanged structure must be confirmed, not rewritten")
	}
	r.source.reset()
	r.mustRun()
	if r.source.bulkCalls != 0 {
		t.Error("the confirmation did not hold for the next run")
	}
}

func TestRecheck_WithoutABaselineStoresOneAndRecordsNothing(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	delete(r.prints.entries, r.wh)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	if got := r.mustRun(); len(got["sales.orders"].Columns) != 2 {
		t.Error("a row that may be a hand edit was replaced")
	}
	if r.source.bulkCalls != 1 || len(r.source.tableReads) != 0 || len(r.changes.records) != 0 || r.prints.checksSaved != 1 {
		t.Errorf("reads %d/%v, records %d, checks %d; want one read, one check, nothing else",
			r.source.bulkCalls, r.source.tableReads, len(r.changes.records), r.prints.checksSaved)
	}
	r.mustRun()
	if r.source.bulkCalls != 1 {
		t.Error("the next run checked again")
	}
}

func TestRecheck_FailuresLeaveTheRunOnTheCache(t *testing.T) {
	for name, breakIt := range map[string]func(*repairRun){
		"unreachable source":      func(r *repairRun) { r.source.down = errors.New("connection refused") },
		"source reports nothing":  func(r *repairRun) { r.source.tables = nil },
		"last check not readable": func(r *repairRun) { r.prints.findErr = errors.New("mongo") },
	} {
		t.Run(name, func(t *testing.T) {
			r := newRepairRun(t, schemaRecheckAfter+time.Hour)
			breakIt(r)
			if got := r.mustRun(); !reflect.DeepEqual(sortedTables(got), allTables) {
				t.Errorf("got %v, want the cached schemas", sortedTables(got))
			}
			if r.prints.validated+r.prints.checksSaved+r.prints.retire != 0 || len(r.changes.records) != 0 {
				t.Error("a check that established nothing must leave no trace, or the next run would not try again")
			}
		})
	}
}

// --- a changed structure ----------------------------------------------

func TestRepair_ReReadsOnlyWhatChangedAndRecordsItOnce(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.source.tables["sales"]["refunds"] = cols("id", "INT64", "reason", "STRING")
	delete(r.source.tables["sales"], "items")
	r.source.queryErr = errors.New("sample refused")

	got := r.mustRun()

	want := []string{"sales.customers", "sales.orders", "sales.refunds"}
	if !reflect.DeepEqual(sortedTables(got), want) || !reflect.DeepEqual(sortedTables(r.cache.rows[r.wh]), want) {
		t.Errorf("run has %v, cache has %v, want %v", sortedTables(got), sortedTables(r.cache.rows[r.wh]), want)
	}
	sort.Strings(r.source.tableReads)
	if !reflect.DeepEqual(r.source.tableReads, []string{"sales.orders", "sales.refunds"}) {
		t.Errorf("read %v, want only the changed and the added table", r.source.tableReads)
	}
	if n := len(got["sales.orders"].Columns); n != 1 {
		t.Errorf("sales.orders has %d columns, want the current 1", n)
	}
	last := r.phases.details[len(r.phases.details)-1]
	if last != "Schema structure changed — re-reading 2 table(s)..." {
		t.Errorf("phase detail = %q", last)
	}
	if len(r.changes.records) != 1 {
		t.Fatalf("records = %d, want 1", len(r.changes.records))
	}
	rec := r.changes.records[0]
	if !reflect.DeepEqual(rec.AddedTables, []string{"sales.refunds"}) || !reflect.DeepEqual(rec.RemovedTables, []string{"sales.items"}) ||
		len(rec.RetypedTables) != 1 || !reflect.DeepEqual(rec.RetypedTables[0].RemovedColumns, []string{"total"}) {
		t.Errorf("record = %+v", rec)
	}
	if rec.DetectedByRunID != "run-9" || rec.PreviousHash == "" || rec.CurrentHash == "" || rec.PreviousComputedAt.IsZero() {
		t.Errorf("record = %+v, want it to name the run and both structures", rec)
	}
	r.noFingerprint()

	// A repair leaves the vectors as they were, the dropped table's included.
	hit := func(table string) schema_retrieve.Hit {
		return schema_retrieve.Hit{Blurb: schema_retrieve.TableBlurb{Table: table, Kind: gowarehouse.ItemKindTable}}
	}
	provider, err := NewCacheSchemaProvider(CacheSchemaProviderOptions{Schemas: got, Embedder: &fakeEmbedder{dim: 4}})
	if err != nil {
		t.Fatal(err)
	}
	provider.searcher = &fakeVectorSearcher{hits: []schema_retrieve.Hit{hit("sales.items"), hit("sales.orders")}}
	if hits, err := provider.Search(context.Background(), "sales", 5); err != nil || len(hits) != 1 || hits[0].Table != "sales.orders" {
		t.Errorf("search = %+v (%v), want the dropped table left out", hits, err)
	}
	catalog := (&SchemaContextBuilder{Schemas: got}).BuildCatalog(nil).Catalog
	if !strings.Contains(catalog, "sales.refunds") || strings.Contains(catalog, "sales.items") {
		t.Errorf("catalog = %q, want the added table and not the dropped one", catalog)
	}
	found, err := provider.Lookup(context.Background(), []string{"sales.refunds", "sales.items"})
	if err != nil || len(found.Tables) != 1 || !reflect.DeepEqual(found.NotFound, []string{"sales.items"}) {
		t.Errorf("lookup = %+v (%v), want the added table answered and the dropped one not found", found, err)
	}

	// Nothing certifies the index now, and still the next run does not check,
	// repair or record again.
	r.source.reset()
	r.mustRun()
	if r.source.bulkCalls != 0 || len(r.source.tableReads) != 0 || len(r.changes.records) != 1 {
		t.Errorf("next run: %d checks, read %v, %d records; want nothing new", r.source.bulkCalls, r.source.tableReads, len(r.changes.records))
	}
}

func TestRepair_AChangeThatIsRevertedIsRepairedBack(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	original := r.source.tables["sales"]["orders"]
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.mustRun()
	r.source.tables["sales"]["orders"] = original
	r.age()
	if got := r.mustRun(); len(got["sales.orders"].Columns) != 2 {
		t.Errorf("columns = %+v, want the original two", got["sales.orders"].Columns)
	}
	if len(r.changes.records) != 2 {
		t.Errorf("records = %d, want one per change", len(r.changes.records))
	}
	r.noFingerprint()
}

func TestRepair_ATableThatCannotBeReadIsRetriedAtTheNextCheck(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.source.tables["sales"]["customers"] = cols("id", "INT64")
	r.source.tables["sales"]["refunds"] = cols("id", "INT64")
	r.source.noTable = map[string]bool{"sales.customers": true, "sales.refunds": true}

	got := r.mustRun()
	if len(got["sales.customers"].Columns) != 2 {
		t.Error("a table that could not be read must keep its cached row")
	}
	if _, ok := got["sales.refunds"]; ok {
		t.Error("an added table that could not be read must stay absent")
	}
	if len(r.changes.records) != 1 || len(r.changes.records[0].RetypedTables) != 1 || len(r.changes.records[0].AddedTables) != 0 {
		t.Fatalf("records = %+v, want only the table that was repaired", r.changes.records)
	}

	r.source.noTable = nil
	r.age()
	r.source.reset()
	got = r.mustRun()
	sort.Strings(r.source.tableReads)
	if !reflect.DeepEqual(r.source.tableReads, []string{"sales.customers", "sales.refunds"}) {
		t.Errorf("second check read %v", r.source.tableReads)
	}
	if len(got) != 4 || len(got["sales.customers"].Columns) != 1 || len(r.changes.records) != 2 {
		t.Errorf("tables %v, records %d", sortedTables(got), len(r.changes.records))
	}
}

func TestRepair_KeepsRowsEditedByHand(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	// Somebody removed the email column, and the items table altogether.
	edited := r.cache.rows[r.wh]["sales.customers"]
	edited.Columns = edited.Columns[:1]
	r.cache.rows[r.wh]["sales.customers"] = edited
	delete(r.cache.rows[r.wh], "sales.items")

	if got := r.mustRun(); len(got) != 2 || len(got["sales.customers"].Columns) != 1 {
		t.Fatalf("an unchanged source undid an edit: %+v", got)
	}

	r.source.tables["sales"]["customers"] = cols("id", "INT64", "email", "STRING", "phone", "STRING")
	r.source.tables["sales"]["items"] = cols("sku", "STRING", "price", "FLOAT64")
	r.age()
	got := r.mustRun()
	if len(got) != 2 || len(got["sales.customers"].Columns) != 1 || len(r.source.tableReads) != 0 {
		t.Errorf("a changed table lost its edit: %+v (read %v)", got, r.source.tableReads)
	}
	if len(r.changes.records) != 1 || len(r.changes.records[0].RetypedTables) != 2 {
		t.Fatalf("records = %+v, want the change recorded all the same", r.changes.records)
	}
	for _, c := range r.changes.records[0].RetypedTables {
		if !c.ColumnsUnknown {
			t.Errorf("%s claims to know what changed, but its cached row is an edit", c.Table)
		}
	}
}

// Each write can fail on its own. The run goes on with what it read, and the
// run after it ends with the cache repaired and exactly one record.
func TestRepair_AFailedWriteIsRepairedByTheNextRun(t *testing.T) {
	boom := errors.New("mongo is briefly unreachable")
	for name, fail := range map[string]func(*repairRun, error){
		"retire": func(r *repairRun, e error) { r.prints.retireErr = e },
		"delete": func(r *repairRun, e error) { r.cache.delErr = e },
		"upsert": func(r *repairRun, e error) { r.cache.upErr = e },
		"check":  func(r *repairRun, e error) { r.prints.checkErr = e },
	} {
		t.Run(name, func(t *testing.T) {
			r := newRepairRun(t, schemaRecheckAfter+time.Hour)
			r.source.tables["sales"]["orders"] = cols("id", "INT64")
			delete(r.source.tables["sales"], "items")
			fail(r, boom)
			if got := r.mustRun(); len(got) != 2 || len(got["sales.orders"].Columns) != 1 {
				t.Errorf("run has %+v, want the repaired schemas", got)
			}
			if len(r.changes.records) != 0 {
				t.Error("recorded a change the next run will find again")
			}
			fail(r, nil)
			r.mustRun()
			if len(r.changes.records) != 1 || len(r.cache.rows[r.wh]) != 2 || len(r.cache.rows[r.wh]["sales.orders"].Columns) != 1 {
				t.Errorf("records %d, cache %+v", len(r.changes.records), r.cache.rows[r.wh])
			}
			r.noFingerprint()
		})
	}
	t.Run("record", func(t *testing.T) {
		r := newRepairRun(t, schemaRecheckAfter+time.Hour)
		r.source.tables["sales"]["orders"] = cols("id", "INT64")
		r.changes.err = boom
		if got := r.mustRun(); len(got["sales.orders"].Columns) != 1 {
			t.Error("a record that could not be written must not cost the repair")
		}
	})
}

func TestRepair_LeavesAnIndexBuiltDuringTheRepairAlone(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	r.source.onRead = func() {
		r.source.onRead = nil
		r.index(0)
	}
	if got := r.mustRun(); len(got["sales.orders"].Columns) != 1 {
		t.Error("the run must use what it read")
	}
	if r.prints.entries[r.wh].OverallHash == "" || len(r.changes.records) != 0 {
		t.Error("the repair touched the record of an index built while it ran")
	}
}

// --- several datasources ----------------------------------------------

func multiRun(r *repairRun, secondary gowarehouse.Provider) *Orchestrator {
	o := r.orchestrator()
	o.warehouses = []models.WarehouseConfig{
		{ID: "wh_a", Provider: "postgres", Datasets: []string{"sales"}},
		{ID: "wh_b", Provider: "postgres", Datasets: []string{"sales"}},
	}
	o.warehouseProviders = map[string]gowarehouse.Provider{"wh_a": r.source, "wh_b": secondary}
	return o
}

func TestRepair_AMultiDatasourceRunChecksThePrimaryOnce(t *testing.T) {
	r := newRepairRun(t, schemaRecheckAfter+time.Hour)
	r.source.tables["sales"]["orders"] = cols("id", "INT64")
	second := newRepairSource()
	o := multiRun(r, second)
	ctx := gowarehouse.WithWarehouseID(context.Background(), "wh_a")

	if _, err := o.discoverSchemas(ctx); err != nil {
		t.Fatal(err)
	}
	dc, err := o.buildDatasourceContext(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if r.source.bulkCalls != 1 || len(r.source.tableReads) != 1 || len(r.changes.records) != 1 {
		t.Errorf("primary: %d checks, %v read, %d records; want one of each", r.source.bulkCalls, r.source.tableReads, len(r.changes.records))
	}
	// The secondary was cold, and was rebuilt under its own id.
	if len(dc.schemasByDS["wh_b"]) != 3 || len(r.cache.rows["wh_b"]) != 3 {
		t.Errorf("secondary has %d tables, cache %d, want 3", len(dc.schemasByDS["wh_b"]), len(r.cache.rows["wh_b"]))
	}
	if !reflect.DeepEqual(second.sampledAs, map[string]bool{"wh_b": true}) {
		t.Errorf("the secondary was sampled as %v, so another datasource's masking applied", second.sampledAs)
	}
}

func TestRepair_AnUnreadableSecondaryIsSkippedAndThePrimaryIsNot(t *testing.T) {
	r := newRepairRun(t, time.Hour)
	o := multiRun(r, &repairSource{down: errors.New("connection refused")})
	dc, err := o.buildDatasourceContext(context.Background())
	if err != nil {
		t.Fatalf("a secondary must not fail the run: %v", err)
	}
	if len(dc.descriptors) != 1 || dc.descriptors[0].id != "wh_a" {
		t.Errorf("datasources = %+v, want only the primary", dc.descriptors)
	}

	r = newRepairRun(t, time.Hour)
	delete(r.cache.rows, "wh_a")
	r.source.down = errors.New("connection refused")
	if _, err := multiRun(r, newRepairSource()).buildDatasourceContext(context.Background()); err == nil {
		t.Error("a primary that cannot be read must fail the run")
	}
}

func TestSampleFilterClause(t *testing.T) {
	for _, tt := range []struct{ field, value, want string }{
		{"tenant", "acme", "WHERE tenant = 'acme'"},
		{" tenant ", " o'neil ", "WHERE tenant = 'o''neil'"},
		{"", "acme", ""},
		{"tenant", "  ", ""},
	} {
		if got := SampleFilterClause(tt.field, tt.value); got != tt.want {
			t.Errorf("SampleFilterClause(%q, %q) = %q, want %q", tt.field, tt.value, got, tt.want)
		}
	}
}
