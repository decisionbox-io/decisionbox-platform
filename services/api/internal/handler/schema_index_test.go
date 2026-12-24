package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// --- mockProgress: in-memory SchemaIndexProgressRepo ---

type mockProgress struct {
	mu   sync.Mutex
	docs map[string]*models.SchemaIndexProgress
	err  error
}

func newMockProgress() *mockProgress {
	return &mockProgress{docs: make(map[string]*models.SchemaIndexProgress)}
}

func (m *mockProgress) Reset(_ context.Context, projectID, runID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	now := time.Now()
	m.docs[projectID] = &models.SchemaIndexProgress{
		ProjectID: projectID,
		RunID:     runID,
		Phase:     models.SchemaIndexPhaseListingTables,
		StartedAt: now,
		UpdatedAt: now,
	}
	return nil
}
func (m *mockProgress) SetPhase(_ context.Context, projectID, phase string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if doc, ok := m.docs[projectID]; ok {
		doc.Phase = phase
	}
	return nil
}
func (m *mockProgress) UpdateTables(_ context.Context, projectID string, total, done int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if doc, ok := m.docs[projectID]; ok {
		doc.TablesTotal = total
		doc.TablesDone = done
	}
	return nil
}
func (m *mockProgress) IncrementDone(_ context.Context, projectID string, delta int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if doc, ok := m.docs[projectID]; ok {
		doc.TablesDone += delta
	}
	return nil
}
func (m *mockProgress) RecordError(_ context.Context, projectID, msg string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if doc, ok := m.docs[projectID]; ok {
		doc.ErrorMessage = msg
	}
	return nil
}
func (m *mockProgress) Get(_ context.Context, projectID string) (*models.SchemaIndexProgress, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return nil, m.err
	}
	doc, ok := m.docs[projectID]
	if !ok {
		return nil, nil
	}
	cp := *doc
	return &cp, nil
}
func (m *mockProgress) Delete(_ context.Context, projectID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.docs, projectID)
	return nil
}

// --- mockDropper ---

type mockDropper struct {
	calls []string
	err   error
}

func (m *mockDropper) DropCollection(_ context.Context, projectID string) error {
	m.calls = append(m.calls, projectID)
	return m.err
}

// --- helpers ---

func makeHandlerWithProject(t *testing.T, p *models.Project) (*SchemaIndexHandler, *mockProjectRepo, *mockProgress, *mockDropper) {
	t.Helper()
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	prog := newMockProgress()
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, prog, drop, nil, nil, nil, nil)
	return h, projRepo, prog, drop
}

// makeReindexHandler wires both halves of the cleanup — the cache invalidator
// and the collection dropper — so a test can observe whether either ran.
func makeReindexHandler(t *testing.T, p *models.Project) (*SchemaIndexHandler, *mockProjectRepo, *mockCacheInvalidator, *mockDropper) {
	t.Helper()
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	cache := &mockCacheInvalidator{}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, cache, nil)
	return h, projRepo, cache, drop
}

func newReq(method, url, projectID string, body string) *http.Request {
	r := httptest.NewRequest(method, url, strings.NewReader(body))
	r.SetPathValue("id", projectID)
	return r
}

// --- GetStatus ---

func TestSchemaIndex_GetStatus_HappyPath(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	p := &models.Project{
		Name:                 "t",
		Domain:               "gaming",
		Category:             "match3",
		SchemaIndexStatus:    models.SchemaIndexStatusReady,
		SchemaIndexUpdatedAt: &now,
	}
	h, proj, prog, _ := makeHandlerWithProject(t, p)

	// Seed progress doc via the mock (simulates worker in-flight output).
	_ = prog.Reset(context.Background(), p.ID, "run-1")
	_ = prog.SetPhase(context.Background(), p.ID, models.SchemaIndexPhaseEmbedding)
	_ = prog.UpdateTables(context.Background(), p.ID, 100, 42)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	resp := decodeStatus(t, w)
	if resp.Status != "ready" {
		t.Errorf("status = %q", resp.Status)
	}
	if resp.UpdatedAt == "" {
		t.Error("updated_at missing")
	}
	if resp.Progress == nil {
		t.Fatal("progress missing")
	}
	if resp.Progress.Phase != "embedding" {
		t.Errorf("progress.phase = %q", resp.Progress.Phase)
	}
	if resp.Progress.TablesTotal != 100 || resp.Progress.TablesDone != 42 {
		t.Errorf("progress counters = %d/%d", resp.Progress.TablesDone, resp.Progress.TablesTotal)
	}
	_ = proj
}

// decodeStatus unwraps the {"data": {...}} envelope that writeJSON uses.
func decodeStatus(t *testing.T, w *httptest.ResponseRecorder) SchemaIndexStatusResponse {
	t.Helper()
	var env struct {
		Data SchemaIndexStatusResponse `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode body %q: %v", w.Body.String(), err)
	}
	return env.Data
}

func TestSchemaIndex_GetStatus_NoProgressDoc(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	h, _, _, _ := makeHandlerWithProject(t, p)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	resp := decodeStatus(t, w)
	if resp.Progress != nil {
		t.Errorf("progress should be nil, got %+v", resp.Progress)
	}
}

// readyProjectWithCache builds a project already at `ready` plus a handler
// whose cache repo answers with the given state. `ready` is the only status
// where the cache question matters: it is the one the project page trusts.
func readyProjectWithCache(t *testing.T, ci SchemaCacheInvalidator) (*SchemaIndexHandler, *models.Project) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	p := &models.Project{
		Name: "t", Domain: "gaming", Category: "match3",
		SchemaIndexStatus:    models.SchemaIndexStatusReady,
		SchemaIndexUpdatedAt: &now,
		// A ready project always has a datasource, and the readiness lookup is
		// keyed on each datasource's current config hash — so a project
		// without one would exercise a state that cannot be ready.
		Warehouses: []models.WarehouseConfig{{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public"}}},
	}
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	return NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil), p
}

// cachedUnder builds the mock's answer for one warehouse at its CURRENT
// configuration — the only configuration a readiness answer may count.
func cachedUnder(wh models.WarehouseConfig, at time.Time) map[string]time.Time {
	id := wh.ID
	if id == "" {
		id = models.DefaultWarehouseID
	}
	return map[string]time.Time{id + "@" + wh.CacheHash(): at}
}

// TestSchemaIndex_GetStatus_ReportsAnEmptyCache is the defect this field
// exists for: `schema_index_status` is a stored word with no expiry and the
// cached rows are reaped, so the status outlives them and the project page
// showed a green "Ready" over an empty cache.
//
// The status word itself must NOT change — the project page gates its Run
// button on `status === 'ready'`, so deriving the word from cache presence
// would turn an honesty fix into a second outage.
func TestSchemaIndex_GetStatus_ReportsAnEmptyCache(t *testing.T) {
	h, p := readyProjectWithCache(t, &mockCacheInvalidator{}) // zero time → nothing cached

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeStatus(t, w)
	if got.Cached {
		t.Error("cached = true over an empty cache")
	}
	if got.LastCachedAt != "" {
		t.Errorf("last_cached_at = %q, want empty when nothing is cached", got.LastCachedAt)
	}
	if got.Status != models.SchemaIndexStatusReady {
		t.Errorf("status = %q, want it left at ready — the Run button gates on this word", got.Status)
	}
}

// TestSchemaIndex_GetStatus_ReportsACatalogOnlyCacheAsCached covers the
// GA4-class datasource, which caches one catalog row rather than a row per
// table. LastCachedAt reads the project's cache rows without caring which
// shape they are (SaveCatalog stamps cached_at on the catalog entry too), so
// such a project is cached — reporting it as gone would put a permanent
// warning on a project with nothing wrong with it.
func TestSchemaIndex_GetStatus_ReportsACatalogOnlyCacheAsCached(t *testing.T) {
	when := time.Date(2026, 4, 25, 10, 30, 0, 0, time.UTC)
	wh := models.WarehouseConfig{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public"}}
	h, p := readyProjectWithCache(t, &mockCacheInvalidator{perConfig: cachedUnder(wh, when)})

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	got := decodeStatus(t, w)
	if !got.Cached {
		t.Error("cached = false for a project with a cached catalog row")
	}
	if got.LastCachedAt != "2026-04-25T10:30:00Z" {
		t.Errorf("last_cached_at = %q", got.LastCachedAt)
	}
}

// TestSchemaIndex_GetStatus_NoCacheRepoIsNotAWarning: a build with no cache
// repo wired cannot see a cache, and an amber "your cache is gone" banner on
// every project of such a deployment would be a worse answer than silence.
func TestSchemaIndex_GetStatus_NoCacheRepoIsNotAWarning(t *testing.T) {
	h, p := readyProjectWithCache(t, nil)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	got := decodeStatus(t, w)
	if !got.Cached {
		t.Error("cached = false with no cache repo wired; it cannot see a cache, so it must not warn about one")
	}
	if got.LastCachedAt != "" {
		t.Errorf("last_cached_at = %q, want empty when there is no repo to ask", got.LastCachedAt)
	}
}

// TestSchemaIndex_GetStatus_CacheLookupFailureStillServesTheStatus: the cache
// read is best-effort, like the progress read. A failed lookup must neither
// fail the request — that would cost the dashboard its only view of the
// indexing lifecycle — nor invent a warning about a cache that is probably
// fine.
func TestSchemaIndex_GetStatus_CacheLookupFailureStillServesTheStatus(t *testing.T) {
	h, p := readyProjectWithCache(t, &mockCacheInvalidator{configErr: errors.New("mongo is down")})

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want the status served despite the cache lookup failing", w.Code)
	}
	got := decodeStatus(t, w)
	if got.Status != models.SchemaIndexStatusReady {
		t.Errorf("status = %q, want ready", got.Status)
	}
	if !got.Cached {
		t.Error("cached = false on a failed lookup; an unanswerable question is not a missing cache")
	}
}

// TestSchemaIndex_GetStatus_ScopesTheCacheToOneDatasource covers the
// multi-warehouse case the per-datasource surface asks about. Indexed at
// different times, the project-wide maximum stays recent while the datasource
// on screen has nothing left — and answering the narrow question with the wide
// one kept a green Ready and a historical table count next to an empty schema
// editor.
func TestSchemaIndex_GetStatus_ScopesTheCacheToOneDatasource(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	fresh := time.Date(2026, 4, 25, 10, 30, 0, 0, time.UTC)
	primary := models.WarehouseConfig{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public"}}
	secondary := models.WarehouseConfig{ID: "wh_secondary", Provider: "snowflake", Datasets: []string{"sales"}}
	p := &models.Project{
		Name: "t", Domain: "gaming", Category: "match3",
		SchemaIndexStatus:    models.SchemaIndexStatusReady,
		SchemaIndexUpdatedAt: &now,
		Warehouses:           []models.WarehouseConfig{primary, secondary},
		PrimaryWarehouseID:   "wh_primary",
	}
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	// Only the secondary has rows: the primary has gone cold underneath a
	// project that still looks indexed.
	ci := &mockCacheInvalidator{perConfig: cachedUnder(secondary, fresh)}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status?warehouse_id=wh_primary", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if got := decodeStatus(t, w); got.Cached {
		t.Error("cached = true for a datasource whose own rows are gone")
	}
	if len(ci.configsAsked) != 1 || len(ci.configsAsked[0]) != 1 || ci.configsAsked[0][0].WarehouseID != "wh_primary" {
		t.Errorf("asked about %v, want just the warehouse the request named", ci.configsAsked)
	}

	// The same project, asked about the datasource that still has rows.
	w = httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status?warehouse_id=wh_secondary", p.ID, ""))
	if got := decodeStatus(t, w); !got.Cached {
		t.Error("cached = false for a datasource that still has cached rows")
	}
}

// TestSchemaIndex_GetStatus_UnscopedAnswersForThePrimary is the difference
// between a fact nobody acts on and the one that decides whether a run can
// proceed. "Is anything cached" is true as soon as ONE datasource has rows —
// so a project whose primary has gone cold while a secondary is still warm
// would answer `true` and show a green banner, and its next run would fail:
// discoverSchemas and buildDatasourceContext both treat a cold primary as
// fatal, and a cold secondary as a datasource to skip with a warning.
func TestSchemaIndex_GetStatus_UnscopedAnswersForThePrimary(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	fresh := time.Date(2026, 4, 25, 10, 30, 0, 0, time.UTC)
	primary := models.WarehouseConfig{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public"}}
	secondary := models.WarehouseConfig{ID: "wh_secondary", Provider: "snowflake", Datasets: []string{"sales"}}
	newHandler := func(t *testing.T, ci SchemaCacheInvalidator) (*SchemaIndexHandler, *models.Project) {
		t.Helper()
		p := &models.Project{
			Name: "t", Domain: "gaming", Category: "match3",
			SchemaIndexStatus:    models.SchemaIndexStatusReady,
			SchemaIndexUpdatedAt: &now,
			Warehouses:           []models.WarehouseConfig{primary, secondary},
			PrimaryWarehouseID:   "wh_primary",
		}
		projRepo := newMockProjectRepo()
		if err := projRepo.Create(context.Background(), p); err != nil {
			t.Fatal(err)
		}
		return NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil), p
	}

	t.Run("cold primary, warm secondary", func(t *testing.T) {
		ci := &mockCacheInvalidator{perConfig: cachedUnder(secondary, fresh)}
		h, p := newHandler(t, ci)

		w := httptest.NewRecorder()
		h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
		if got := decodeStatus(t, w); got.Cached {
			t.Error("cached = true over a cold primary; that project's next run fails")
		}
		if len(ci.configsAsked) != 1 || len(ci.configsAsked[0]) != 1 || ci.configsAsked[0][0].WarehouseID != "wh_primary" {
			t.Errorf("asked about %v, want the primary alone", ci.configsAsked)
		}
	})

	t.Run("warm primary, cold secondary", func(t *testing.T) {
		// The run proceeds, degraded, and the secondary is reported on its own
		// roll-up line — so the banner must stay quiet.
		h, p := newHandler(t, &mockCacheInvalidator{perConfig: cachedUnder(primary, fresh)})

		w := httptest.NewRecorder()
		h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
		if got := decodeStatus(t, w); !got.Cached {
			t.Error("cached = false with a usable primary; the run can proceed")
		}
	})
}

// TestSchemaIndex_GetStatus_RowsFromAPreviousConfigurationAreNotACache is the
// readiness question's other half. Changing a dataset list or a connection
// moves the warehouse's config hash and deletes nothing: the status stays
// `ready`, the old rows stay in the collection, and the agent's own read —
// keyed on the hash — sees none of them. Counting them would report a cache
// discovery cannot use, which is exactly the kind of lie this field exists to
// stop telling.
func TestSchemaIndex_GetStatus_RowsFromAPreviousConfigurationAreNotACache(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	before := models.WarehouseConfig{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public"}}
	after := models.WarehouseConfig{ID: "wh_primary", Provider: "postgres", Datasets: []string{"public", "staging"}}
	if before.CacheHash() == after.CacheHash() {
		t.Fatal("the two configurations hash the same; this test proves nothing")
	}
	p := &models.Project{
		Name: "t", Domain: "gaming", Category: "match3",
		SchemaIndexStatus:    models.SchemaIndexStatusReady,
		SchemaIndexUpdatedAt: &now,
		Warehouses:           []models.WarehouseConfig{after},
	}
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	// The only rows are the ones the PREVIOUS configuration wrote.
	ci := &mockCacheInvalidator{perConfig: cachedUnder(before, now.Add(-time.Hour))}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	got := decodeStatus(t, w)
	if got.Cached {
		t.Error("cached = true on rows written under a configuration the project has left")
	}
	if len(ci.configsAsked) != 1 || ci.configsAsked[0][0].ConfigHash != after.CacheHash() {
		t.Errorf("asked about %v, want the configuration the project is on now", ci.configsAsked)
	}
}

// TestSchemaIndex_GetStatus_UnknownWarehouseIsNotAWarning: an id that is not
// on the project cannot be answered, and this endpoint is polled — failing the
// whole status, which is the dashboard's only view of the indexing lifecycle,
// over one query parameter would cost more than the parameter is worth.
// Reported as the no-warning answer, like every other unanswerable case.
func TestSchemaIndex_GetStatus_UnknownWarehouseIsNotAWarning(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h, p := readyProjectWithCache(t, ci)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status?warehouse_id=wh_gone", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want the status still served", w.Code)
	}
	got := decodeStatus(t, w)
	if !got.Cached {
		t.Error("cached = false for a warehouse that is not on the project; that is unanswerable, not empty")
	}
	if len(ci.configsAsked) != 0 {
		t.Errorf("asked the cache about %v, want no lookup for an id the project does not have", ci.configsAsked)
	}
}

// TestSchemaIndex_GetStatus_DatasourceLookupFailureStillServesTheStatus: the
// narrow lookup is best-effort for the same reason the wide one is.
func TestSchemaIndex_GetStatus_DatasourceLookupFailureStillServesTheStatus(t *testing.T) {
	h, p := readyProjectWithCache(t, &mockCacheInvalidator{configErr: errors.New("mongo is down")})

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status?warehouse_id=wh_primary", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want the status served despite the lookup failing", w.Code)
	}
	if got := decodeStatus(t, w); !got.Cached {
		t.Error("cached = false on a failed lookup; an unanswerable question is not a missing cache")
	}
}

func TestSchemaIndex_GetStatus_MissingProject(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d", w.Code)
	}
}

func TestSchemaIndex_GetStatus_EmptyProjectID(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d", w.Code)
	}
}

// --- Retry ---

func TestSchemaIndex_Retry_FromFailed_TransitionsToPending(t *testing.T) {
	p := &models.Project{
		Name:              "t",
		Domain:            "gaming",
		Category:          "match3",
		SchemaIndexStatus: models.SchemaIndexStatusFailed,
		SchemaIndexError:  "boom",
	}
	h, proj, _, _ := makeHandlerWithProject(t, p)

	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}
	got, _ := proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != "pending_indexing" {
		t.Errorf("status = %q", got.SchemaIndexStatus)
	}
	if got.SchemaIndexError != "" {
		t.Errorf("error should be cleared, got %q", got.SchemaIndexError)
	}
}

func TestSchemaIndex_Retry_FromReady_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	h, _, _, _ := makeHandlerWithProject(t, p)

	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Errorf("status = %d, want 409", w.Code)
	}
}

func TestSchemaIndex_Retry_FromIndexing_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	h, _, _, _ := makeHandlerWithProject(t, p)

	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Errorf("status = %d, want 409", w.Code)
	}
}

func TestSchemaIndex_Retry_MissingProject(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d", w.Code)
	}
}

// --- Reindex ---

// An ordinary re-index hands the project to the worker WITHOUT wiping the index
// first.
//
// This is the change that makes the agent's decision possible at all: with the
// cache and the points already gone there is nothing to keep, so every
// re-index would rebuild by construction rather than by choice. The agent
// replaces what it rebuilds — a save clears a datasource's cache rows before
// writing fresh ones, and the build clears that datasource's points before
// re-upserting them — so nothing is left stale by not wiping here.
func TestSchemaIndex_Reindex_FromReady_HandsOffWithoutWipingTheIndex(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	h, proj, cache, drop := makeReindexHandler(t, p)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}
	if len(drop.calls) != 0 {
		t.Errorf("an ordinary re-index must not drop the project's collection: %v", drop.calls)
	}
	if len(cache.called) != 0 {
		t.Errorf("an ordinary re-index must not invalidate the schema cache: %d calls", len(cache.called))
	}
	got, _ := proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != "pending_indexing" {
		t.Errorf("status = %q", got.SchemaIndexStatus)
	}
	if got.SchemaIndexForce {
		t.Error("an ordinary re-index must not mark the run forced")
	}
}

// force=true keeps the old contract exactly: wipe the cache, drop the
// collection, and tell the run it is forced.
func TestSchemaIndex_Reindex_ForceWipesAndMarks(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	h, proj, cache, drop := makeReindexHandler(t, p)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}
	if len(drop.calls) != 1 || drop.calls[0] != p.ID {
		t.Errorf("DropCollection called with %v", drop.calls)
	}
	if len(cache.called) != 1 {
		t.Errorf("the schema cache must be invalidated: %d calls", len(cache.called))
	}
	got, _ := proj.GetByID(context.Background(), p.ID)
	if !got.SchemaIndexForce {
		t.Error("the run must be marked forced: the cleanup alone would make the agent rebuild, but it would get there by reporting a cache that has gone missing — and a deployment with no Qdrant and no cache repo has no cleanup to rely on")
	}
	if got.SchemaIndexStatus != "pending_indexing" {
		t.Errorf("status = %q", got.SchemaIndexStatus)
	}
}

// Anything other than an explicit true is not a force. A forced re-index spends
// real money on a large warehouse, so a typo must not buy one.
func TestSchemaIndex_Reindex_ForceParsing(t *testing.T) {
	for _, tc := range []struct {
		query string
		want  bool
	}{
		{"", false},
		{"?force=true", true},
		{"?force=1", true},
		{"?force=false", false},
		{"?force=0", false},
		{"?force=", false},
		{"?force=yes", false},
		{"?force=TRUE", true},
		{"?force=True", true},
		{"?force=t", true},
		{"?forced=true", false},
	} {
		p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
		h, proj, _, _ := makeHandlerWithProject(t, p)
		w := httptest.NewRecorder()
		h.Reindex(w, newReq("POST", "/reindex"+tc.query, p.ID, ""))
		if w.Code != http.StatusAccepted {
			t.Fatalf("%q: status = %d", tc.query, w.Code)
		}
		got, _ := proj.GetByID(context.Background(), p.ID)
		if got.SchemaIndexForce != tc.want {
			t.Errorf("%q: forced = %v, want %v", tc.query, got.SchemaIndexForce, tc.want)
		}
	}
}

func TestSchemaIndex_Reindex_FromFailed_Allowed(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusFailed, SchemaIndexError: "prev err"}
	h, proj, _, _ := makeHandlerWithProject(t, p)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Errorf("status = %d", w.Code)
	}
	got, _ := proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexError != "" {
		t.Errorf("reindex should clear prior error, got %q", got.SchemaIndexError)
	}
}

// Only a FORCED re-index drops the collection, so only a forced one can fail on
// the dropper.
func TestSchemaIndex_Reindex_DropperErrorPropagated(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	h, proj, _, drop := makeHandlerWithProject(t, p)
	drop.err = errors.New("qdrant down")

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", w.Code)
	}
	// On a partial-cleanup failure the project must be parked in needs_reindex
	// (locked out of discovery/Ask, not auto-claimed by the worker), NOT left
	// ready and NOT flipped to pending_indexing — a retry is idempotent.
	got, _ := proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
		t.Errorf("status after dropper failure = %q, want needs_reindex", got.SchemaIndexStatus)
	}
}

func TestSchemaIndex_Reindex_NilDropperSkipsDropStep(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Errorf("status = %d", w.Code)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != "pending_indexing" {
		t.Errorf("status = %q", got.SchemaIndexStatus)
	}
}

func TestSchemaIndex_Reindex_MissingProject(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), &mockDropper{}, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d", w.Code)
	}
}

// A re-index must be refused when the project already holds a FRESH indexing
// row (another cleanup in progress / a live run) — the destructive cleanup must
// not run under it, and the cache must stay untouched. The fresh mock project's
// updated_at is recent, so BeginReindex refuses it.
func TestSchemaIndex_Reindex_WhileIndexing_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", w.Code)
	}
	if len(ci.called) != 0 || len(drop.calls) != 0 {
		t.Errorf("no destructive cleanup may run while indexing: invalidate=%v drop=%v", ci.called, drop.calls)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusIndexing {
		t.Errorf("status must stay indexing, got %q", got.SchemaIndexStatus)
	}
}

// A re-index must be refused (before any claim/cleanup) while a worker run is
// genuinely live on this instance — IsRunning is the authoritative signal.
func TestSchemaIndex_Reindex_LiveRun_IsRunning_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	canceller := &mockCanceller{runningReturn: true}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, canceller, ci, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", w.Code)
	}
	if len(ci.called) != 0 || len(drop.calls) != 0 {
		t.Errorf("no cleanup may run while a live run is in flight: invalidate=%v drop=%v", ci.called, drop.calls)
	}
}

// A project stuck in "indexing" with no live worker (a crash left it there) must
// stay recoverable via /reindex — BeginReindex takes over the stale lock.
func TestSchemaIndex_Reindex_StaleIndexing_Recovers(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	// Make the indexing row stale (crashed run) and confirm no live worker.
	projRepo.projects[p.ID].UpdatedAt = time.Now().Add(-time.Hour)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	canceller := &mockCanceller{runningReturn: false}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, canceller, ci, nil)

	w := httptest.NewRecorder()
	// Forced, so the cleanup it reclaims the lock to perform actually runs —
	// the lock, not the cleanup, is what this pins.
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (stale indexing should be reclaimable), body=%s", w.Code, w.Body.String())
	}
	if len(ci.called) != 1 {
		t.Errorf("stale recovery should run cleanup: invalidate=%v", ci.called)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusPendingIndexing {
		t.Errorf("status = %q, want pending_indexing after recovery", got.SchemaIndexStatus)
	}
}

// A BeginReindex (atomic claim) error surfaces as 500 and no destructive
// cleanup runs.
func TestSchemaIndex_Reindex_BeginReindexError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	projRepo.beginReindexErr = errors.New("mongo down")
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", w.Code)
	}
	if len(ci.called) != 0 || len(drop.calls) != 0 {
		t.Errorf("no cleanup may run when the claim fails: invalidate=%v drop=%v", ci.called, drop.calls)
	}
}

// Model B: a re-index must drop the schema cache so the worker re-discovers
// from the warehouse (making manual schema edits ephemeral and picking up
// schema drift), and it must do so before flipping to pending_indexing.
func TestSchemaIndex_Reindex_InvalidatesCache(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if len(ci.called) != 1 || ci.called[0] != p.ID {
		t.Errorf("Invalidate called with %v, want [%s]", ci.called, p.ID)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusPendingIndexing {
		t.Errorf("status = %q, want pending_indexing", got.SchemaIndexStatus)
	}
}

// A cache-invalidate failure aborts the re-index before the destructive Qdrant
// drop and before the pending flip. The project is parked in needs_reindex
// (already flipped in step 1), its vectors are untouched, and a retry is safe.
// Asserting the dropper is untouched pins the ordering: status → needs_reindex,
// then invalidate, then (never reached) drop.
func TestSchemaIndex_Reindex_CacheInvalidateError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{err: errors.New("mongo down")}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", w.Code)
	}
	if len(drop.calls) != 0 {
		t.Errorf("DropCollection must NOT run when cache invalidation fails, got %v", drop.calls)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
		t.Errorf("status after cache-invalidate failure = %q, want needs_reindex (locked, retryable)", got.SchemaIndexStatus)
	}
}

// --- Cancel ---

// mockCanceller captures Cancel calls so tests can assert the handler
// only signals when its preconditions hold (status==indexing,
// canceller wired, project exists).
type mockCanceller struct {
	cancelCalled  []string
	cancelReturn  bool
	runningReturn bool
}

func (m *mockCanceller) Cancel(projectID string) bool {
	m.cancelCalled = append(m.cancelCalled, projectID)
	return m.cancelReturn
}
func (m *mockCanceller) IsRunning(string) bool { return m.runningReturn }

func TestSchemaIndex_Cancel_HappyPath(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	mc := &mockCanceller{cancelReturn: true}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, mc, nil, nil)

	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}
	if len(mc.cancelCalled) != 1 || mc.cancelCalled[0] != p.ID {
		t.Errorf("Cancel called with %v", mc.cancelCalled)
	}
}

func TestSchemaIndex_Cancel_NoCanceller_503(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", p.ID, ""))
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", w.Code)
	}
}

func TestSchemaIndex_Cancel_NotIndexing_409(t *testing.T) {
	for _, status := range []string{
		models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusPendingIndexing,
		"",
	} {
		t.Run("status="+status, func(t *testing.T) {
			p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: status}
			projRepo := newMockProjectRepo()
			_ = projRepo.Create(context.Background(), p)
			mc := &mockCanceller{cancelReturn: true}
			h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, mc, nil, nil)

			w := httptest.NewRecorder()
			h.Cancel(w, newReq("POST", "/schema-index/cancel", p.ID, ""))
			if w.Code != http.StatusConflict {
				t.Errorf("status = %d, want 409", w.Code)
			}
			if len(mc.cancelCalled) != 0 {
				t.Errorf("Cancel must not be called when status=%q, got %v", status, mc.cancelCalled)
			}
		})
	}
}

func TestSchemaIndex_Cancel_RaceWithCompletion_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	// Worker has already finished by the time we try to cancel: returns
	// false from Cancel, handler maps that to 409.
	mc := &mockCanceller{cancelReturn: false}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, mc, nil, nil)

	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Errorf("status = %d, want 409", w.Code)
	}
}

func TestSchemaIndex_Cancel_MissingProject_404(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, &mockCanceller{}, nil, nil)
	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

func TestSchemaIndex_Cancel_EmptyProjectID_400(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, &mockCanceller{}, nil, nil)
	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

// --- InvalidateCache ---

// mockCacheInvalidator records each Invalidate call so tests can assert
// the handler only fires it when preconditions hold. lastCachedAt /
// lastErr drive the GetCacheInfo path; called/err drive the
// InvalidateCache path.
type mockCacheInvalidator struct {
	called                []string
	err                   error
	lastCachedAt          time.Time
	lastErr               error
	perConfig             map[string]time.Time           // what CachedAtForConfigs answers, by "<warehouse id>@<config hash>"
	configErr             error                          //
	configsAsked          [][]database.WarehouseCacheKey // captures every key set CachedAtForConfigs was asked about
	tables                []string
	tablesErr             error
	listTablesWarehouseID string // captures the warehouse id ListTables was scoped to
}

func (m *mockCacheInvalidator) Invalidate(_ context.Context, projectID string) error {
	m.called = append(m.called, projectID)
	return m.err
}

func (m *mockCacheInvalidator) LastCachedAt(_ context.Context, _ string) (time.Time, error) {
	return m.lastCachedAt, m.lastErr
}

func (m *mockCacheInvalidator) CachedAtForConfigs(_ context.Context, _ string, keys []database.WarehouseCacheKey) (time.Time, error) {
	m.configsAsked = append(m.configsAsked, keys)
	if m.configErr != nil {
		return time.Time{}, m.configErr
	}
	// The repository answers with the most recent match across the key set.
	var newest time.Time
	for _, k := range keys {
		if at, ok := m.perConfig[k.WarehouseID+"@"+k.ConfigHash]; ok && at.After(newest) {
			newest = at
		}
	}
	return newest, nil
}

func (m *mockCacheInvalidator) ListTables(_ context.Context, _, warehouseID string) ([]string, error) {
	m.listTablesWarehouseID = warehouseID
	return m.tables, m.tablesErr
}

func TestSchemaIndex_InvalidateCache_HappyPath(t *testing.T) {
	for _, status := range []string{
		models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusPendingIndexing,
		models.SchemaIndexStatusCancelled,
		"", // never indexed
	} {
		t.Run("status="+status, func(t *testing.T) {
			p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: status, SchemaIndexError: "prev"}
			projRepo := newMockProjectRepo()
			_ = projRepo.Create(context.Background(), p)
			ci := &mockCacheInvalidator{}
			drop := &mockDropper{}
			h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

			w := httptest.NewRecorder()
			h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
			if w.Code != http.StatusAccepted {
				t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
			}
			if len(ci.called) != 1 || ci.called[0] != p.ID {
				t.Errorf("Invalidate called with %v, want [%s]", ci.called, p.ID)
			}
			if len(drop.calls) != 1 || drop.calls[0] != p.ID {
				t.Errorf("DropCollection called with %v, want [%s]", drop.calls, p.ID)
			}
			got, _ := projRepo.GetByID(context.Background(), p.ID)
			if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
				t.Errorf("status after invalidate = %q, want needs_reindex", got.SchemaIndexStatus)
			}
			if got.SchemaIndexError != "" {
				t.Errorf("error should be cleared on invalidate, got %q", got.SchemaIndexError)
			}
		})
	}
}

func TestSchemaIndex_InvalidateCache_NilDropperOK(t *testing.T) {
	// On builds without Qdrant, the dropper is nil. Invalidate-cache
	// must still succeed (cache cleared, status flipped) — the next
	// reindex will rebuild whatever exists.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
		t.Errorf("status = %q, want needs_reindex", got.SchemaIndexStatus)
	}
}

func TestSchemaIndex_InvalidateCache_DropperError_502(t *testing.T) {
	// Qdrant unreachable while dropping the collection. Status was
	// flipped FIRST (step 1), then cache cleared (step 2), then drop
	// failed (step 3). 502 surfaces the partial cleanup; status stays
	// at needs_reindex so discovery is still blocked and the user can
	// safely retry.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{err: errors.New("qdrant down")}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", w.Code)
	}
	// Cache cleared (step 2 ran before the dropper).
	if len(ci.called) != 1 {
		t.Errorf("Invalidate called %d times, want 1", len(ci.called))
	}
	// Status WAS flipped (step 1). Discovery is locked out even
	// though Qdrant cleanup failed — that's the whole point of doing
	// status-flip first.
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
		t.Errorf("status = %q after partial failure, want needs_reindex (must lock out discovery even when cleanup fails)", got.SchemaIndexStatus)
	}
}

func TestSchemaIndex_InvalidateCache_StatusFlippedBeforeCacheDelete(t *testing.T) {
	// Defense-in-depth: if cache-delete itself fails, status must
	// already be needs_reindex so a concurrent /discover request
	// can't sneak through. The whole point of step-1-first ordering.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{err: errors.New("mongo blip")}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), &mockDropper{}, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusNeedsReindex {
		t.Errorf("status = %q after cache-delete failure, want needs_reindex (lock-out must hold even on partial failure)", got.SchemaIndexStatus)
	}
}

func TestSchemaIndex_InvalidateCache_NoRepo_503(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", w.Code)
	}
}

func TestSchemaIndex_InvalidateCache_WhileIndexing_409(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusIndexing}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{}
	drop := &mockDropper{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), drop, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusConflict {
		t.Errorf("status = %d, want 409", w.Code)
	}
	if len(ci.called) != 0 {
		t.Errorf("Invalidate must NOT be called while indexing, got %v", ci.called)
	}
	if len(drop.calls) != 0 {
		t.Errorf("DropCollection must NOT be called while indexing, got %v", drop.calls)
	}
}

func TestSchemaIndex_InvalidateCache_MissingProject_404(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
	if len(ci.called) != 0 {
		t.Errorf("Invalidate must NOT be called when project missing")
	}
}

func TestSchemaIndex_InvalidateCache_EmptyProjectID_400(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_InvalidateCache_RepoError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{err: errors.New("mongo down")}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- GetCacheInfo ---

// decodeCacheInfo unwraps the {"data": {...}} envelope.
func decodeCacheInfo(t *testing.T, w *httptest.ResponseRecorder) SchemaCacheInfoResponse {
	t.Helper()
	var env struct {
		Data SchemaCacheInfoResponse `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode body %q: %v", w.Body.String(), err)
	}
	return env.Data
}

func TestSchemaIndex_GetCacheInfo_HappyPath(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	when := time.Date(2026, 4, 25, 10, 30, 0, 0, time.UTC)
	ci := &mockCacheInvalidator{lastCachedAt: when}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeCacheInfo(t, w)
	if !got.Cached {
		t.Errorf("cached = false, want true")
	}
	if got.LastCachedAt != "2026-04-25T10:30:00Z" {
		t.Errorf("last_cached_at = %q", got.LastCachedAt)
	}
}

func TestSchemaIndex_GetCacheInfo_EmptyCache(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // zero time → empty cache
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeCacheInfo(t, w)
	if got.Cached {
		t.Errorf("cached = true on empty cache")
	}
	if got.LastCachedAt != "" {
		t.Errorf("last_cached_at = %q on empty cache", got.LastCachedAt)
	}
}

func TestSchemaIndex_GetCacheInfo_NoRepo_OK_Empty(t *testing.T) {
	// Builds without the cache repo wired return the same empty shape
	// instead of 503 — the UI can render "No cache" without special-
	// casing.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeCacheInfo(t, w)
	if got.Cached {
		t.Errorf("cached = true when repo not wired")
	}
}

func TestSchemaIndex_GetCacheInfo_MissingProject_404(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

func TestSchemaIndex_GetCacheInfo_EmptyProjectID_400(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_GetCacheInfo_RepoError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{lastErr: errors.New("mongo down")}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.GetCacheInfo(w, newReq("GET", "/schema-index/cache-info", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- ListCachedTables ---

// decodeListCachedTables decodes the {"data": {"tables": [...]}}
// response envelope returned by the ListCachedTables handler. The
// outer "data" wrap is added by writeJSON.
func decodeListCachedTables(t *testing.T, w *httptest.ResponseRecorder) []string {
	t.Helper()
	var got struct {
		Data struct {
			Tables []string `json:"tables"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v (body=%s)", err, w.Body.String())
	}
	return got.Data.Tables
}

func TestSchemaIndex_ListCachedTables_HappyPath(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{tables: []string{"a.x", "a.y", "b.z"}}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", w.Code, w.Body.String())
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 3 || got[0] != "a.x" || got[1] != "a.y" || got[2] != "b.z" {
		t.Errorf("tables = %v, want [a.x a.y b.z]", got)
	}
}

func TestSchemaIndex_ListCachedTables_EmptyCache(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // tables nil → empty list, not null
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	// JSON must serialise an empty list as `[]`, not `null`, so the
	// dashboard's mapping helpers don't need to special-case nil.
	if !strings.Contains(w.Body.String(), `"tables":[]`) {
		t.Errorf("body = %s, want tables:[]", w.Body.String())
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 0 {
		t.Errorf("tables = %v, want empty", got)
	}
}

// fakeTableLister is a WarehouseTableLister test double: it records whether it
// was called, which warehouse ids it was asked for, and returns a canned list
// (or a per-warehouse list via byWarehouse) or an error.
type fakeTableLister struct {
	tables       []string
	unlisted     []string            // datasets the enumeration could not read
	byWarehouse  map[string][]string // optional per-warehouse result; falls back to tables
	err          error
	called       bool
	calls        int
	gotWarehouse []string // warehouse ids seen, in call order
	// block, when non-nil, holds the listing until it is closed — for the
	// cancellation test, which needs a run in flight while its caller goes away.
	block chan struct{}
	// started, when non-nil, is closed as the listing begins, so a test can wait
	// for the run to be in flight without racing on a plain bool.
	started chan struct{}
	// gotCancelled records whether the context the handler passed was already
	// cancelled by the time the listing ran. Written before block is released
	// and read only after the handler has returned, so it needs no lock.
	gotCancelled bool
}

func (f *fakeTableLister) ListWarehouseTables(ctx context.Context, _, warehouseID string) (WarehouseTableListing, error) {
	f.called = true
	f.calls++
	f.gotWarehouse = append(f.gotWarehouse, warehouseID)
	if f.started != nil {
		close(f.started)
	}
	if f.block != nil {
		<-f.block
	}
	f.gotCancelled = ctx.Err() != nil
	tables := f.tables
	if f.byWarehouse != nil {
		if v, ok := f.byWarehouse[warehouseID]; ok {
			tables = v
		}
	}
	if f.err != nil {
		return WarehouseTableListing{}, f.err
	}
	return WarehouseTableListing{
		Tables:           tables,
		UnlistedDatasets: f.unlisted,
		Complete:         len(f.unlisted) == 0,
	}, nil
}

// pgProject is a single-datasource Postgres project — the shape every
// source-mode test needs, so each one only shows what it actually varies.
func pgProject() *models.Project {
	return &models.Project{Name: "t", Domain: "gaming", Category: "match3",
		Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
}

// sourceModeHandler creates the project and wires a handler over it with the
// given schema cache and lister, so each source-mode test shows only what it
// varies. Pass a nil cache to leave the repo unwired, a nil lister to leave the
// live path unwired.
func sourceModeHandler(t *testing.T, p *models.Project, ci SchemaCacheInvalidator, lister WarehouseTableLister) *SchemaIndexHandler {
	t.Helper()
	projRepo := newMockProjectRepo()
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatalf("create project: %v", err)
	}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	if lister != nil {
		h.SetTableLister(lister)
	}
	return h
}

// decodeUnlistedDatasets pulls the unlisted_datasets field out of the response
// envelope; absent (a complete catalogue) decodes as nil.
func decodeUnlistedDatasets(t *testing.T, w *httptest.ResponseRecorder) []string {
	t.Helper()
	var got struct {
		Data struct {
			UnlistedDatasets []string `json:"unlisted_datasets"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v (body=%s)", err, w.Body.String())
	}
	return got.Data.UnlistedDatasets
}

func TestSchemaIndex_ListCachedTables_LiveFallback_WhenCacheEmpty(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3",
		Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache → triggers the live fallback
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{tables: []string{"dbo.orders", "dbo.customers"}}
	h.SetTableLister(lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", w.Code, w.Body.String())
	}
	if !lister.called {
		t.Error("expected live lister to be called when the cache is empty")
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 2 || got[0] != "dbo.orders" || got[1] != "dbo.customers" {
		t.Errorf("tables = %v, want the live-enumerated set", got)
	}
}

func TestSchemaIndex_ListCachedTables_LiveFallback_SkippedWhenCacheNonEmpty(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{tables: []string{"a.x"}} // cache has rows → indexed set wins
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{tables: []string{"dbo.should_not_appear"}}
	h.SetTableLister(lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if lister.called {
		t.Error("live lister must not be called when the schema cache already has tables")
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 1 || got[0] != "a.x" {
		t.Errorf("tables = %v, want the indexed cache set [a.x]", got)
	}
}

func TestSchemaIndex_ListCachedTables_LiveFallback_CachedAcrossPolls(t *testing.T) {
	// A second poll within the TTL must reuse the first result and NOT spawn
	// another agent run (bounds doomed spawns on a flaky/unreachable warehouse).
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3",
		Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{tables: []string{"dbo.orders"}}
	h.SetTableLister(lister)

	for i := 0; i < 3; i++ {
		w := httptest.NewRecorder()
		h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
		if got := decodeListCachedTables(t, w); len(got) != 1 || got[0] != "dbo.orders" {
			t.Fatalf("poll %d: tables = %v, want [dbo.orders]", i, got)
		}
	}
	if lister.calls != 1 {
		t.Errorf("lister spawned %d times across 3 polls, want 1 (TTL-cached)", lister.calls)
	}
}

func TestSchemaIndex_ListCachedTables_LiveFallback_SkippedWithoutWarehouse(t *testing.T) {
	// A blank project with no datasource must NOT spawn a doomed --list-tables
	// agent run on every poll.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"} // no warehouse
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{tables: []string{"dbo.should_not_appear"}}
	h.SetTableLister(lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if lister.called {
		t.Error("live lister must not be called for a project with no warehouse")
	}
	if got := decodeListCachedTables(t, w); len(got) != 0 {
		t.Errorf("tables = %v, want empty (no warehouse, no cache)", got)
	}
}

func TestSchemaIndex_ListCachedTables_LiveFallback_ErrorDegradesToEmpty(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3",
		Warehouse: models.WarehouseConfig{Provider: "postgres", Datasets: []string{"public"}}}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	h.SetTableLister(&fakeTableLister{err: errors.New("warehouse unreachable")})

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	// A live-listing failure must not error the page — the picker's empty
	// state is a fine render.
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (live-list failure degrades to empty)", w.Code)
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 0 {
		t.Errorf("tables = %v, want empty on live-list error", got)
	}
}

// twoWarehouseProject builds a managed multi-warehouse project: primary
// wh_mssql (dbo) + secondary wh_pg (public). Used by the per-datasource
// discovery-scope picker tests.
func twoWarehouseProject() *models.Project {
	return &models.Project{
		Name: "t", Domain: "gaming", Category: "match3",
		Warehouses: []models.WarehouseConfig{
			{ID: "wh_mssql", Provider: "sqlserver", Datasets: []string{"dbo"}},
			{ID: "wh_pg", Provider: "postgres", Datasets: []string{"public"}},
		},
		PrimaryWarehouseID: "wh_mssql",
	}
}

func TestSchemaIndex_ListCachedTables_WarehouseID_ScopesCacheToDatasource(t *testing.T) {
	// An explicit ?warehouse_id= must scope the cached-table lookup to THAT
	// datasource, so the picker shows the secondary's tables — not the primary's.
	p := twoWarehouseProject()
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{tables: []string{"public.customer"}} // cache hit → no live fallback
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?warehouse_id=wh_pg", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", w.Code, w.Body.String())
	}
	if ci.listTablesWarehouseID != "wh_pg" {
		t.Errorf("ListTables scoped to %q, want wh_pg", ci.listTablesWarehouseID)
	}
}

func TestSchemaIndex_ListCachedTables_WarehouseID_EmptyResolvesToPrimary(t *testing.T) {
	// No ?warehouse_id= must resolve to the primary — the shipped single-warehouse
	// behaviour, preserved for a multi-warehouse project's default view.
	p := twoWarehouseProject()
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{tables: []string{"dbo.orders"}}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if ci.listTablesWarehouseID != "wh_mssql" {
		t.Errorf("ListTables scoped to %q, want the primary wh_mssql", ci.listTablesWarehouseID)
	}
}

func TestSchemaIndex_ListCachedTables_WarehouseID_Unknown_404(t *testing.T) {
	// A warehouse id that isn't on the project must 404 — and must NOT spawn a
	// live --list-tables agent run against an arbitrary/foreign datasource.
	p := twoWarehouseProject()
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache — would trigger the live fallback if we got that far
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{tables: []string{"dbo.should_not_appear"}}
	h.SetTableLister(lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?warehouse_id=wh_nope", p.ID, ""))
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 for an unknown warehouse id", w.Code)
	}
	if lister.called {
		t.Error("live lister must not be called for an unknown warehouse id")
	}
}

func TestSchemaIndex_ListCachedTables_WarehouseID_LiveFallback_PerDatasource(t *testing.T) {
	// The live-listing TTL cache key must be per-datasource: polling two
	// warehouses must return each one's own tables (not the first's cached
	// result), proving the cache key isn't primary-only.
	p := twoWarehouseProject()
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{} // empty cache → live fallback for both
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)
	lister := &fakeTableLister{byWarehouse: map[string][]string{
		"wh_mssql": {"dbo.orders"},
		"wh_pg":    {"public.customer"},
	}}
	h.SetTableLister(lister)

	// Primary (empty id → wh_mssql).
	w1 := httptest.NewRecorder()
	h.ListCachedTables(w1, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if got := decodeListCachedTables(t, w1); len(got) != 1 || got[0] != "dbo.orders" {
		t.Fatalf("primary tables = %v, want [dbo.orders]", got)
	}
	// Secondary — must NOT return the primary's cached result.
	w2 := httptest.NewRecorder()
	h.ListCachedTables(w2, newReq("GET", "/schema-cache/tables?warehouse_id=wh_pg", p.ID, ""))
	if got := decodeListCachedTables(t, w2); len(got) != 1 || got[0] != "public.customer" {
		t.Fatalf("secondary tables = %v, want [public.customer] (per-datasource cache key)", got)
	}
	if lister.calls != 2 {
		t.Errorf("lister spawned %d times, want 2 (one per distinct datasource key)", lister.calls)
	}
	if len(lister.gotWarehouse) != 2 || lister.gotWarehouse[0] != "wh_mssql" || lister.gotWarehouse[1] != "wh_pg" {
		t.Errorf("lister saw warehouse ids %v, want [wh_mssql wh_pg]", lister.gotWarehouse)
	}
}

func TestSchemaIndex_ListCachedTables_NoRepo_OK_Empty(t *testing.T) {
	// Smoke build without the cache repo wired returns the empty shape
	// instead of 503 — same contract as GetCacheInfo.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 0 {
		t.Errorf("tables = %v, want empty when repo not wired", got)
	}
}

func TestSchemaIndex_ListCachedTables_MissingProject_404(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

func TestSchemaIndex_ListCachedTables_EmptyProjectID_400(t *testing.T) {
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, ci, nil)
	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_ListCachedTables_RepoError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	ci := &mockCacheInvalidator{tablesErr: errors.New("mongo down")}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- GetStatus error branches ---

func TestSchemaIndex_GetStatus_ProjectGetError_500(t *testing.T) {
	projRepo := newMockProjectRepo()
	projRepo.getErr = errors.New("mongo down")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", "any", ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// Progress lookup failure is non-fatal: the handler logs a warning and
// returns the project's status without live progress counters.
func TestSchemaIndex_GetStatus_ProgressErrorDegradesGracefully(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	prog := newMockProgress()
	prog.err = errors.New("mongo blip")
	h := NewSchemaIndexHandler(projRepo, prog, nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.GetStatus(w, newReq("GET", "/schema-index/status", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (progress error must not fail the request)", w.Code)
	}
	resp := decodeStatus(t, w)
	if resp.Status != "ready" {
		t.Errorf("status = %q, want ready", resp.Status)
	}
	if resp.Progress != nil {
		t.Errorf("progress should be nil when repo errors, got %+v", resp.Progress)
	}
}

// --- Retry error branches ---

func TestSchemaIndex_Retry_EmptyProjectID_400(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_Retry_ProjectGetError_500(t *testing.T) {
	projRepo := newMockProjectRepo()
	projRepo.getErr = errors.New("mongo down")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", "any", ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- Reindex error branches ---

func TestSchemaIndex_Reindex_EmptyProjectID_400(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_Reindex_ProjectGetError_500(t *testing.T) {
	projRepo := newMockProjectRepo()
	projRepo.getErr = errors.New("mongo down")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), &mockDropper{}, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", "any", ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- Cancel projects.GetByID error branch ---

func TestSchemaIndex_Cancel_ProjectGetError_500(t *testing.T) {
	projRepo := newMockProjectRepo()
	projRepo.getErr = errors.New("mongo down")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, &mockCanceller{}, nil, nil)

	w := httptest.NewRecorder()
	h.Cancel(w, newReq("POST", "/schema-index/cancel", "any", ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- ListLogs ---

// mockLogLister implements SchemaIndexLogLister with a canned set of
// rows + optional error injection. Tracks calls so tests can assert
// the handler forwards `since` and `limit` correctly.
type mockLogLister struct {
	mu    sync.Mutex
	rows  []database.SchemaIndexLog
	err   error
	calls []listLogCall
}

type listLogCall struct {
	projectID string
	since     time.Time
	limit     int
}

func (m *mockLogLister) List(_ context.Context, projectID string, since time.Time, limit int) ([]database.SchemaIndexLog, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, listLogCall{projectID: projectID, since: since, limit: limit})
	if m.err != nil {
		return nil, m.err
	}
	return m.rows, nil
}

// decodeLogList unwraps {"data": [...]}.
func decodeLogList(t *testing.T, w *httptest.ResponseRecorder) []SchemaIndexLogLine {
	t.Helper()
	var env struct {
		Data []SchemaIndexLogLine `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode body %q: %v", w.Body.String(), err)
	}
	return env.Data
}

func TestSchemaIndex_ListLogs_HappyPath(t *testing.T) {
	when := time.Date(2026, 4, 25, 10, 30, 0, 0, time.UTC)
	lister := &mockLogLister{rows: []database.SchemaIndexLog{
		{ProjectID: "p1", RunID: "r1", Line: "first", CreatedAt: when},
		{ProjectID: "p1", RunID: "r1", Line: "second", CreatedAt: when.Add(time.Second)},
	}}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)

	w := httptest.NewRecorder()
	h.ListLogs(w, newReq("GET", "/schema-index/logs", "p1", ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	got := decodeLogList(t, w)
	if len(got) != 2 || got[0].Line != "first" || got[1].Line != "second" {
		t.Errorf("rows = %+v", got)
	}
	if len(lister.calls) != 1 || lister.calls[0].projectID != "p1" {
		t.Errorf("List called with %+v", lister.calls)
	}
	if lister.calls[0].limit != 200 {
		t.Errorf("default limit = %d, want 200", lister.calls[0].limit)
	}
	if !lister.calls[0].since.IsZero() {
		t.Errorf("since should be zero when query missing, got %v", lister.calls[0].since)
	}
}

func TestSchemaIndex_ListLogs_NilRepo_OK_Empty(t *testing.T) {
	// Builds without the log repo wired return an empty list (not 503)
	// so the dashboard tail just shows "no logs yet" without special-
	// casing.
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	w := httptest.NewRecorder()
	h.ListLogs(w, newReq("GET", "/schema-index/logs", "p1", ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeLogList(t, w)
	if len(got) != 0 {
		t.Errorf("rows = %+v, want empty", got)
	}
}

func TestSchemaIndex_ListLogs_EmptyProjectID_400(t *testing.T) {
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, &mockLogLister{}, nil, nil, nil)
	w := httptest.NewRecorder()
	h.ListLogs(w, newReq("GET", "/schema-index/logs", "", ""))
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestSchemaIndex_ListLogs_ParsesSinceQuery(t *testing.T) {
	lister := &mockLogLister{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)

	since := "2026-04-25T10:30:00.500Z" // RFC 3339Nano
	r := httptest.NewRequest("GET", "/schema-index/logs?since="+url.QueryEscape(since), nil)
	r.SetPathValue("id", "p1")
	w := httptest.NewRecorder()
	h.ListLogs(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	if len(lister.calls) != 1 {
		t.Fatalf("List call count = %d", len(lister.calls))
	}
	want, _ := time.Parse(time.RFC3339Nano, since)
	if !lister.calls[0].since.Equal(want) {
		t.Errorf("since = %v, want %v", lister.calls[0].since, want)
	}
}

func TestSchemaIndex_ListLogs_FallsBackToRFC3339(t *testing.T) {
	// Plain RFC 3339 (no fractional seconds) must also be accepted —
	// the parser tries Nano first then falls back.
	lister := &mockLogLister{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)

	since := "2026-04-25T10:30:00Z"
	r := httptest.NewRequest("GET", "/schema-index/logs?since="+url.QueryEscape(since), nil)
	r.SetPathValue("id", "p1")
	w := httptest.NewRecorder()
	h.ListLogs(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}
	want, _ := time.Parse(time.RFC3339, since)
	if !lister.calls[0].since.Equal(want) {
		t.Errorf("since = %v, want %v", lister.calls[0].since, want)
	}
}

func TestSchemaIndex_ListLogs_BadSince_400(t *testing.T) {
	lister := &mockLogLister{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)
	r := httptest.NewRequest("GET", "/schema-index/logs?since=notadate", nil)
	r.SetPathValue("id", "p1")
	w := httptest.NewRecorder()
	h.ListLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
	if len(lister.calls) != 0 {
		t.Errorf("List must not be called on bad since, got %+v", lister.calls)
	}
}

func TestSchemaIndex_ListLogs_HonoursLimitQuery(t *testing.T) {
	lister := &mockLogLister{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)
	r := httptest.NewRequest("GET", "/schema-index/logs?limit=42", nil)
	r.SetPathValue("id", "p1")
	w := httptest.NewRecorder()
	h.ListLogs(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if lister.calls[0].limit != 42 {
		t.Errorf("limit = %d, want 42", lister.calls[0].limit)
	}
}

func TestSchemaIndex_ListLogs_BadLimitFallsBackToDefault(t *testing.T) {
	// A non-numeric or zero/negative limit must NOT fail the request —
	// the handler silently drops back to the default of 200.
	lister := &mockLogLister{}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)
	r := httptest.NewRequest("GET", "/schema-index/logs?limit=abc", nil)
	r.SetPathValue("id", "p1")
	w := httptest.NewRecorder()
	h.ListLogs(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if lister.calls[0].limit != 200 {
		t.Errorf("limit = %d, want default 200", lister.calls[0].limit)
	}
}

func TestSchemaIndex_ListLogs_RepoError_500(t *testing.T) {
	lister := &mockLogLister{err: errors.New("mongo down")}
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, lister, nil, nil, nil)
	w := httptest.NewRecorder()
	h.ListLogs(w, newReq("GET", "/schema-index/logs", "p1", ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- SetSchemaIndexStatus error branches (the final write step that
// transitions the project's lifecycle) ---

func TestSchemaIndex_Retry_SetStatusError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusFailed}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	projRepo.setStatusErr = errors.New("mongo write failed")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Retry(w, newReq("POST", "/schema-index/retry", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

func TestSchemaIndex_Reindex_SetStatusError_500(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	projRepo.setStatusErr = errors.New("mongo write failed")
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), &mockDropper{}, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

func TestSchemaIndex_InvalidateCache_SetStatusError_500(t *testing.T) {
	// Step 1 of invalidate-cache (SetSchemaIndexStatus) fails. Cache
	// delete must NOT have run — we bail before stepping into Mongo
	// writes for the cache rows.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	projRepo.setStatusErr = errors.New("mongo write failed")
	ci := &mockCacheInvalidator{}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), &mockDropper{}, nil, nil, ci, nil)

	w := httptest.NewRecorder()
	h.InvalidateCache(w, newReq("POST", "/schema-index/invalidate-cache", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
	if len(ci.called) != 0 {
		t.Errorf("Invalidate must NOT run when status flip fails, got %v", ci.called)
	}
}

// --- ListRuns ---

type mockRunLister struct {
	runs         []models.SchemaIndexRun
	latest       []models.SchemaIndexRun
	err          error
	gotProjectID string
	gotDSID      string
	gotLimit     int
	latestCalled bool
}

func (m *mockRunLister) List(_ context.Context, projectID, datasourceID string, limit int) ([]models.SchemaIndexRun, error) {
	m.gotProjectID, m.gotDSID, m.gotLimit = projectID, datasourceID, limit
	if m.err != nil {
		return nil, m.err
	}
	return m.runs, nil
}

func (m *mockRunLister) LatestByDatasource(_ context.Context, projectID string) ([]models.SchemaIndexRun, error) {
	m.gotProjectID = projectID
	m.latestCalled = true
	if m.err != nil {
		return nil, m.err
	}
	return m.latest, nil
}

func makeRunsHandler(t *testing.T, p *models.Project, lister SchemaIndexRunLister) *SchemaIndexHandler {
	t.Helper()
	projRepo := newMockProjectRepo()
	if p != nil {
		if err := projRepo.Create(context.Background(), p); err != nil {
			t.Fatal(err)
		}
	}
	return NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, lister)
}

func decodeRuns(t *testing.T, w *httptest.ResponseRecorder) []SchemaIndexRunView {
	t.Helper()
	var env struct {
		Data struct {
			Runs []SchemaIndexRunView `json:"runs"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode body %q: %v", w.Body.String(), err)
	}
	return env.Data.Runs
}

func TestSchemaIndex_ListRuns_HappyPath(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	start := time.Now().UTC().Add(-time.Minute).Truncate(time.Second)
	fin := time.Now().UTC().Truncate(time.Second)
	lister := &mockRunLister{runs: []models.SchemaIndexRun{
		{DatasourceID: "wh_a", DatasourceName: "Redshift", RunID: "r2", Kind: "tables",
			ObjectsIndexed: 42, BlurbsGenerated: 40, Status: models.SchemaIndexStatusReady,
			PhaseDurations: map[string]int64{"schema_discovery": 3000}, TokensIn: 10, TokensOut: 20,
			StartedAt: start, FinishedAt: fin},
		{DatasourceID: "wh_a", RunID: "r1", Kind: "tables", Status: models.SchemaIndexStatusFailed, Error: "boom", FinishedAt: start},
	}}
	h := makeRunsHandler(t, p, lister)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d (%s)", w.Code, w.Body.String())
	}
	runs := decodeRuns(t, w)
	if len(runs) != 2 {
		t.Fatalf("got %d runs, want 2", len(runs))
	}
	if runs[0].RunID != "r2" || runs[0].ObjectsIndexed != 42 || runs[0].BlurbsGenerated != 40 {
		t.Errorf("run[0] mapped wrong: %+v", runs[0])
	}
	if runs[0].Status != "ready" || runs[0].DatasourceName != "Redshift" {
		t.Errorf("run[0] status/name wrong: %+v", runs[0])
	}
	if runs[0].StartedAt == "" || runs[0].FinishedAt == "" {
		t.Errorf("run[0] timestamps not formatted: %+v", runs[0])
	}
	if runs[0].PhaseDurations["schema_discovery"] != 3000 {
		t.Errorf("run[0] phase_durations = %+v", runs[0].PhaseDurations)
	}
	if runs[1].Status != "failed" || runs[1].Error != "boom" {
		t.Errorf("run[1] failure mapped wrong: %+v", runs[1])
	}
}

func TestSchemaIndex_ListRuns_DatasourceAndLimitPassthrough(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	lister := &mockRunLister{}
	h := makeRunsHandler(t, p, lister)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs?datasource_id=wh_a&limit=5", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if lister.gotDSID != "wh_a" {
		t.Errorf("datasource_id passthrough = %q", lister.gotDSID)
	}
	if lister.gotLimit != 5 {
		t.Errorf("limit passthrough = %d, want 5", lister.gotLimit)
	}
	if lister.gotProjectID != p.ID {
		t.Errorf("project_id passthrough = %q", lister.gotProjectID)
	}
}

func TestSchemaIndex_ListRuns_BadLimitIgnored(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	lister := &mockRunLister{}
	h := makeRunsHandler(t, p, lister)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs?limit=notanumber", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d (malformed limit should not 400)", w.Code)
	}
	if lister.gotLimit != 0 {
		t.Errorf("malformed limit should pass 0 (repo default), got %d", lister.gotLimit)
	}
}

func TestSchemaIndex_ListRuns_MissingProject(t *testing.T) {
	h := makeRunsHandler(t, nil, &mockRunLister{})
	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", "nope", ""))
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

func TestSchemaIndex_ListRuns_NilListerReturnsEmpty(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	h := makeRunsHandler(t, p, nil) // no run lister wired

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if runs := decodeRuns(t, w); len(runs) != 0 {
		t.Errorf("nil lister should yield empty list, got %+v", runs)
	}
}

func TestSchemaIndex_ListRuns_ListerError(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	h := makeRunsHandler(t, p, &mockRunLister{err: errors.New("mongo down")})

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", p.ID, ""))
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

func TestSchemaIndex_ListRuns_LatestMode(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", Warehouses: []models.WarehouseConfig{
		{ID: "wh_a", Provider: "redshift"},
		{ID: "wh_b", Provider: "snowflake"},
	}}
	lister := &mockRunLister{latest: []models.SchemaIndexRun{
		{DatasourceID: "wh_a", RunID: "a2", Status: models.SchemaIndexStatusReady, ObjectsIndexed: 42},
		{DatasourceID: "wh_b", RunID: "b1", Status: models.SchemaIndexStatusFailed, Error: "boom"},
	}}
	h := makeRunsHandler(t, p, lister)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs?latest=1", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if !lister.latestCalled {
		t.Error("latest=1 should route to LatestByDatasource")
	}
	runs := decodeRuns(t, w)
	if len(runs) != 2 {
		t.Fatalf("got %d runs, want one per datasource (2)", len(runs))
	}
	if runs[0].DatasourceID != "wh_a" || runs[1].DatasourceID != "wh_b" {
		t.Errorf("datasources = %q, %q", runs[0].DatasourceID, runs[1].DatasourceID)
	}
}

func TestSchemaIndex_ListRuns_LatestMode_DropsRemovedDatasources(t *testing.T) {
	// Append-only history keeps a row for wh_gone after it was removed from the
	// project; latest-mode (the roll-up) must not present it as a current
	// datasource, but the full-history endpoint still would.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", Warehouses: []models.WarehouseConfig{
		{ID: "wh_a", Provider: "redshift"},
	}}
	lister := &mockRunLister{latest: []models.SchemaIndexRun{
		{DatasourceID: "wh_a", RunID: "a1", Status: models.SchemaIndexStatusReady, ObjectsIndexed: 42},
		{DatasourceID: "wh_gone", RunID: "g1", Status: models.SchemaIndexStatusReady, ObjectsIndexed: 7},
	}}
	h := makeRunsHandler(t, p, lister)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs?latest=1", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	runs := decodeRuns(t, w)
	if len(runs) != 1 || runs[0].DatasourceID != "wh_a" {
		t.Fatalf("latest roll-up should drop removed datasources, got %+v", runs)
	}

	// Full history (no latest) is unfiltered — wh_gone still appears.
	lister2 := &mockRunLister{runs: []models.SchemaIndexRun{
		{DatasourceID: "wh_a", RunID: "a1", Status: models.SchemaIndexStatusReady},
		{DatasourceID: "wh_gone", RunID: "g1", Status: models.SchemaIndexStatusReady},
	}}
	h2 := makeRunsHandler(t, p, lister2)
	w2 := httptest.NewRecorder()
	h2.ListRuns(w2, newReq("GET", "/schema-index/runs", p.ID, ""))
	if got := decodeRuns(t, w2); len(got) != 2 {
		t.Fatalf("full history should be unfiltered, got %d runs", len(got))
	}
}

// --- ListCachedTables ?source=warehouse ---
//
// The scope picker asks for the warehouse's catalogue rather than the indexed
// one. The scope is applied when the index is built, so on a scoped project the
// two sets are identical and an index-sourced picker can only ever offer the
// tables already in scope — narrowing a scope works, widening it is impossible.

func TestSchemaIndex_ListCachedTables_SourceWarehouse_IgnoresNonEmptyCache(t *testing.T) {
	// The regression: a scoped re-index leaves the cache holding only the
	// in-scope table, and the default source would serve exactly that. With
	// source=warehouse the picker sees the whole warehouse, excluded tables
	// included, so the scope can be widened.
	p := pgProject()
	lister := &fakeTableLister{tables: []string{"public.orders", "public.customers", "public.payments"}}
	// The cache holds the saved allow-scope, which is all a scoped index has.
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", w.Code, w.Body.String())
	}
	if !lister.called {
		t.Error("source=warehouse must enumerate live even when the schema cache has rows")
	}
	got := decodeListCachedTables(t, w)
	if len(got) != 3 {
		t.Fatalf("tables = %v, want the full warehouse catalogue (3 entries)", got)
	}
	for _, want := range []string{"public.orders", "public.customers", "public.payments"} {
		if !slices.Contains(got, want) {
			t.Errorf("tables = %v, missing %s", got, want)
		}
	}
}

func TestSchemaIndex_ListCachedTables_SourceIndex_ExplicitKeepsCache(t *testing.T) {
	// source=index is the documented spelling of the default: the indexed set,
	// no live enumeration while the cache has rows.
	p := pgProject()
	lister := &fakeTableLister{tables: []string{"public.should_not_appear"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=index", p.ID, ""))
	if lister.called {
		t.Error("source=index must not enumerate live when the schema cache has rows")
	}
	if got := decodeListCachedTables(t, w); len(got) != 1 || got[0] != "public.orders" {
		t.Errorf("tables = %v, want the indexed set [public.orders]", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceUnknown_400(t *testing.T) {
	// An unrecognised source must be rejected, not silently read as the default:
	// a caller that asked for the warehouse and got the index has no way to tell.
	p := pgProject()
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=live", p.ID, ""))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for an unknown source", w.Code)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_ListerError_503(t *testing.T) {
	// A live-listing failure must NOT fall back to the indexed set: on a scoped
	// project that is the current scope, so the picker would look complete while
	// still being impossible to widen. Report it instead.
	p := pgProject()
	// A driver error that quotes the DSN it could not parse — the shape that
	// makes relaying it to a viewer a credential leak.
	lister := &fakeTableLister{
		err: errors.New(`cannot parse "postgres://admin:s3cret@db.internal/sales": invalid port`),
	}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503, body=%s", w.Code, w.Body.String())
	}
	// The driver's own text stays out of a viewer-readable response: a warehouse
	// error can quote the connection string it failed to parse.
	if strings.Contains(w.Body.String(), "postgres://admin:s3cret@db.internal") {
		t.Errorf("body = %s, leaks the underlying warehouse error", w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "could not list the warehouse's tables") {
		t.Errorf("body = %s, want the generic listing-failed message", w.Body.String())
	}
	// The cache must not retain the driver's error either: entries expire
	// without being deleted, so a connection string stored here would outlive
	// the datasource that produced it.
	e, ok := h.getLiveTables(liveTableCacheKey(p.ID, p.PrimaryWarehouse()))
	if !ok || e.err == nil {
		t.Fatal("expected the failure to be negative-cached")
	}
	if !errors.Is(e.err, errLiveListing) {
		t.Errorf("cached error = %v, want the sentinel", e.err)
	}
	if strings.Contains(e.err.Error(), "s3cret") || strings.Contains(e.err.Error(), "db.internal") {
		t.Errorf("cached error retains the driver's text: %q", e.err.Error())
	}
	if strings.Contains(w.Body.String(), "public.orders") {
		t.Errorf("body = %s, must not serve the indexed set in place of the warehouse's", w.Body.String())
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_ListerError_NegativeCached(t *testing.T) {
	// A failure is negative-cached, so repeated polls back off instead of each
	// spawning a doomed agent run — and every one of them still reports 503
	// rather than a cached empty success.
	p := pgProject()
	lister := &fakeTableLister{err: errors.New("warehouse unreachable")}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister)

	for i := 0; i < 3; i++ {
		w := httptest.NewRecorder()
		h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("poll %d: status = %d, want 503", i, w.Code)
		}
	}
	if lister.calls != 1 {
		t.Errorf("lister spawned %d times across 3 polls, want 1 (failure negative-cached)", lister.calls)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_NoLister_503(t *testing.T) {
	// A build with no agent runner has no live enumeration to run. Saying so
	// beats answering with the indexed set the caller did not ask for.
	p := pgProject()
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 when no lister is wired", w.Code)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_NoCacheRepo_StillLists(t *testing.T) {
	// source=warehouse never reads the schema cache, so a build without the
	// cache repo wired must still serve the live catalogue instead of the
	// empty-list shortcut the default source takes.
	p := pgProject()
	h := sourceModeHandler(t, p, nil, &fakeTableLister{tables: []string{"public.orders"}})

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", w.Code, w.Body.String())
	}
	if got := decodeListCachedTables(t, w); len(got) != 1 || got[0] != "public.orders" {
		t.Errorf("tables = %v, want [public.orders]", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_NoWarehouse_EmptyNoSpawn(t *testing.T) {
	// A project with no datasource has nothing to enumerate: the empty list is
	// the honest answer, and no agent run is spawned for it.
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"} // no warehouse
	lister := &fakeTableLister{tables: []string{"public.should_not_appear"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if lister.called {
		t.Error("must not spawn a live listing for a project with no warehouse")
	}
	if got := decodeListCachedTables(t, w); len(got) != 0 {
		t.Errorf("tables = %v, want empty", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_CachedAcrossPolls(t *testing.T) {
	// Always-live must still be bounded: the scope page re-fetches on every open
	// and on every datasource switch, so polls inside the TTL reuse one listing.
	p := pgProject()
	lister := &fakeTableLister{tables: []string{"public.orders", "public.customers"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, lister)

	for i := 0; i < 3; i++ {
		w := httptest.NewRecorder()
		h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
		if got := decodeListCachedTables(t, w); len(got) != 2 {
			t.Fatalf("poll %d: tables = %v, want 2 entries", i, got)
		}
	}
	if lister.calls != 1 {
		t.Errorf("lister spawned %d times across 3 polls, want 1 (TTL-cached)", lister.calls)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_PerDatasource(t *testing.T) {
	// Each datasource has its own scope, so the picker must enumerate the
	// datasource it is configuring — not whichever one was listed first.
	p := twoWarehouseProject()
	lister := &fakeTableLister{byWarehouse: map[string][]string{
		"wh_mssql": {"dbo.orders"},
		"wh_pg":    {"public.customer"},
	}}
	// Non-empty cache: ignored by source=warehouse.
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"indexed.only"}}, lister)

	w1 := httptest.NewRecorder()
	h.ListCachedTables(w1, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if got := decodeListCachedTables(t, w1); len(got) != 1 || got[0] != "dbo.orders" {
		t.Fatalf("primary tables = %v, want [dbo.orders]", got)
	}
	w2 := httptest.NewRecorder()
	h.ListCachedTables(w2, newReq("GET", "/schema-cache/tables?source=warehouse&warehouse_id=wh_pg", p.ID, ""))
	if got := decodeListCachedTables(t, w2); len(got) != 1 || got[0] != "public.customer" {
		t.Fatalf("secondary tables = %v, want [public.customer]", got)
	}
	if len(lister.gotWarehouse) != 2 || lister.gotWarehouse[0] != "wh_mssql" || lister.gotWarehouse[1] != "wh_pg" {
		t.Errorf("lister saw warehouse ids %v, want [wh_mssql wh_pg]", lister.gotWarehouse)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_UnknownWarehouseID_404(t *testing.T) {
	// The datasource check must run before the live enumeration, so a foreign id
	// can't spawn a listing against an arbitrary warehouse.
	p := twoWarehouseProject()
	lister := &fakeTableLister{tables: []string{"dbo.should_not_appear"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse&warehouse_id=wh_nope", p.ID, ""))
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
	if lister.called {
		t.Error("live lister must not be called for an unknown warehouse id")
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_ReportsUnlistedDatasets(t *testing.T) {
	// A dataset the enumeration could not read is named, so a partial catalogue
	// is not served as a complete one. Serving it silently is the bug this
	// source exists to fix, in miniature: the picker can't offer the skipped
	// dataset's tables and nothing says why.
	p := twoWarehouseProject()
	lister := &fakeTableLister{tables: []string{"dbo.orders"}, unlisted: []string{"staging"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — the tables that DID list are still useful", w.Code)
	}
	// The partial result is still served: an unreadable dataset must not blank
	// a picker that can otherwise be used.
	if got := decodeListCachedTables(t, w); len(got) != 1 || got[0] != "dbo.orders" {
		t.Errorf("tables = %v, want [dbo.orders]", got)
	}
	got := decodeUnlistedDatasets(t, w)
	if len(got) != 1 || got[0] != "staging" {
		t.Errorf("unlisted_datasets = %v, want [staging]", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_CompleteOmitsUnlisted(t *testing.T) {
	// A complete catalogue says nothing, so a caller can treat the field's
	// presence as "incomplete" without comparing lengths.
	p := pgProject()
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, &fakeTableLister{tables: []string{"public.orders"}})

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if strings.Contains(w.Body.String(), "unlisted_datasets") {
		t.Errorf("body = %s, want unlisted_datasets omitted for a complete listing", w.Body.String())
	}
}

func TestSchemaIndex_ListCachedTables_SourceIndex_DropsUnlistedDatasets(t *testing.T) {
	// The default source's contract is "what is indexed"; it reaches the live
	// listing only as a pre-index courtesy, so its callers are not shaped to
	// read a partial-enumeration field.
	p := pgProject()
	lister := &fakeTableLister{tables: []string{"public.orders"}, unlisted: []string{"staging"}}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister) // empty cache → live fallback

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if got := decodeUnlistedDatasets(t, w); got != nil {
		t.Errorf("unlisted_datasets = %v, want absent on the default source", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceWarehouse_LeaderCancellationDoesNotFailFollowers(t *testing.T) {
	// singleflight hands the leader's error to every follower and the failure is
	// then negative-cached, so a leader that navigated away mid-listing would
	// report a healthy warehouse as unavailable to everyone for the fail TTL.
	// The shared run must not inherit one caller's cancellation.
	p := pgProject()
	lister := &fakeTableLister{
		tables:  []string{"public.orders"},
		block:   make(chan struct{}),
		started: make(chan struct{}),
	}
	h := sourceModeHandler(t, p, &mockCacheInvalidator{}, lister)

	// A second caller shares the flight; it is the one whose response proves the
	// leader's cancellation didn't poison the run.
	follower := httptest.NewRecorder()
	followerDone := make(chan struct{})

	// Start the listing under a context we then cancel, as a disconnect would.
	ctx, cancel := context.WithCancel(context.Background())
	req := newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, "").WithContext(ctx)
	leaderDone := make(chan struct{})
	go func() { defer close(leaderDone); h.ListCachedTables(httptest.NewRecorder(), req) }()

	// Wait for the run to actually be in flight — a channel, not a polled bool,
	// which the race detector rightly rejects.
	select {
	case <-lister.started:
	case <-time.After(5 * time.Second):
		t.Fatal("listing never started")
	}
	// Drop the leader, then let the run finish.
	cancel()
	// The leader's handler must not wait for the shared run once its caller is
	// gone; the run continues for everyone else.
	select {
	case <-leaderDone:
	case <-time.After(5 * time.Second):
		t.Fatal("the leader's handler blocked on the shared run after its caller disconnected")
	}

	go func() {
		defer close(followerDone)
		h.ListCachedTables(follower, newReq("GET", "/schema-cache/tables?source=warehouse", p.ID, ""))
	}()
	close(lister.block)
	select {
	case <-followerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("follower never completed")
	}

	if lister.gotCancelled {
		t.Error("the shared listing ran under the leader's cancelled context")
	}
	if follower.Code != http.StatusOK {
		t.Fatalf("follower status = %d, want 200 — the leader going away must not fail the listing", follower.Code)
	}
	if got := decodeListCachedTables(t, follower); len(got) != 1 || got[0] != "public.orders" {
		t.Errorf("tables = %v, want [public.orders]", got)
	}
}

func TestSchemaIndex_ListCachedTables_SourceDuplicated_400(t *testing.T) {
	// Both values are well formed and name different catalogues. Resolving to
	// the first silently is the substitution the parameter exists to prevent.
	p := pgProject()
	h := sourceModeHandler(t, p, &mockCacheInvalidator{tables: []string{"public.orders"}}, nil)

	w := httptest.NewRecorder()
	h.ListCachedTables(w, newReq("GET", "/schema-cache/tables?source=index&source=warehouse", p.ID, ""))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for a duplicated source", w.Code)
	}
	if !strings.Contains(w.Body.String(), "at most once") {
		t.Errorf("body = %s, want it to say the parameter was repeated", w.Body.String())
	}
}

func TestSchemaIndex_LiveTableCache_EvictsExpiredEntries(t *testing.T) {
	// Expiry alone only stops an entry being reused. The key encodes the
	// datasource config, so every warehouse edit mints a new key — and since
	// ?source=warehouse populates this for every scope-page open, not just
	// pre-index projects, the abandoned ones would accumulate until restart.
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)

	// An entry old enough to be past even the success TTL.
	h.putLiveTables("stale-key", WarehouseTableListing{Tables: []string{"a.b"}}, nil)
	h.liveMu.Lock()
	e := h.liveCache["stale-key"]
	e.at = time.Now().Add(-2 * liveTableCacheTTL)
	h.liveCache["stale-key"] = e
	h.liveMu.Unlock()

	// Any subsequent write sweeps it.
	h.putLiveTables("fresh-key", WarehouseTableListing{Tables: []string{"c.d"}}, nil)

	h.liveMu.Lock()
	_, stalePresent := h.liveCache["stale-key"]
	_, freshPresent := h.liveCache["fresh-key"]
	size := len(h.liveCache)
	h.liveMu.Unlock()

	if stalePresent {
		t.Error("expired entry survived a write — the cache grows without bound")
	}
	if !freshPresent {
		t.Error("the entry just written is missing")
	}
	if size != 1 {
		t.Errorf("cache holds %d entries, want 1", size)
	}
}

func TestSchemaIndex_LiveTableCache_KeepsUnexpiredEntries(t *testing.T) {
	// The sweep must not take entries that are still serving: two datasources
	// of one project are both live at once on the scope page.
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	h.putLiveTables("wh-a", WarehouseTableListing{Tables: []string{"a.b"}}, nil)
	h.putLiveTables("wh-b", WarehouseTableListing{Tables: []string{"c.d"}}, nil)

	if _, ok := h.getLiveTables("wh-a"); !ok {
		t.Error("a fresh entry was evicted by a later write")
	}
	if _, ok := h.getLiveTables("wh-b"); !ok {
		t.Error("the entry just written is missing")
	}
}

func TestSchemaIndex_LiveTableCache_SweepRespectsTheShorterFailTTL(t *testing.T) {
	// A negative entry lives on the shorter fail TTL, so it must be swept on
	// that schedule rather than held for the success TTL.
	h := NewSchemaIndexHandler(newMockProjectRepo(), newMockProgress(), nil, nil, nil, nil, nil)
	h.putLiveTables("failed-key", WarehouseTableListing{}, errLiveListing)
	h.liveMu.Lock()
	e := h.liveCache["failed-key"]
	// Older than the fail TTL, younger than the success TTL.
	e.at = time.Now().Add(-(liveTableFailTTL + time.Second))
	h.liveCache["failed-key"] = e
	h.liveMu.Unlock()

	h.putLiveTables("other-key", WarehouseTableListing{}, nil)

	h.liveMu.Lock()
	_, present := h.liveCache["failed-key"]
	h.liveMu.Unlock()
	if present {
		t.Error("a negative entry past its own shorter TTL was not swept")
	}
}

// --- listingFailureClass ---

func TestListingFailureClass(t *testing.T) {
	// The class is what reaches the log; the wrapped message never does. In the
	// default subprocess mode the runner buffers the agent's stderr without
	// writing it anywhere, so this is the only trace a failure leaves.
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"refused", fmt.Errorf("%w: %s", ErrListingRefused, "permission denied for schema staging"), "refused_by_warehouse_or_filter"},
		{"agent failed", fmt.Errorf("%w: %s", ErrListingAgentFailed, "exit status 1"), "agent_failed_to_run"},
		{"no result", ErrListingNoResult, "agent_returned_no_result"},
		{"something else", errors.New("boom"), "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := listingFailureClass(tc.err); got != tc.want {
				t.Errorf("listingFailureClass(%v) = %q, want %q", tc.err, got, tc.want)
			}
		})
	}
}

func TestAgentTableLister_ErrorsWrapAClass(t *testing.T) {
	// The handler classifies by sentinel, so the lister has to wrap one — and
	// a refusal must stay distinguishable from an agent that could not run.
	refused := NewAgentTableLister(&stubListRunner{
		mockRunner: newMockRunner(),
		out:        []byte(`{"success":false,"error":"permission denied"}`),
	})
	if _, err := refused.ListWarehouseTables(context.Background(), "p1", ""); !errors.Is(err, ErrListingRefused) {
		t.Errorf("err = %v, want it to wrap ErrListingRefused", err)
	}

	crashed := NewAgentTableLister(&stubListRunner{
		mockRunner: newMockRunner(),
		out:        []byte(`not json`),
		err:        errors.New("exit status 2"),
	})
	if _, err := crashed.ListWarehouseTables(context.Background(), "p1", ""); !errors.Is(err, ErrListingAgentFailed) {
		t.Errorf("err = %v, want it to wrap ErrListingAgentFailed", err)
	}

	empty := NewAgentTableLister(&stubListRunner{
		mockRunner: newMockRunner(),
		out:        []byte(`{"success":false}`),
	})
	if _, err := empty.ListWarehouseTables(context.Background(), "p1", ""); !errors.Is(err, ErrListingNoResult) {
		t.Errorf("err = %v, want ErrListingNoResult", err)
	}
}

// A forced request survives the hand-off and is cleared only when the run it
// was made for SETTLES — not on the way into one.
//
// The marker lives on the project because that is the only channel between this
// handler and the worker: the handler hands off by setting pending_indexing and
// the worker claims the run later, so a request made here has nowhere else to
// wait. Clearing it on pending_indexing or indexing would drop it between being
// made and being read.
func TestSchemaIndex_Reindex_ForceSurvivesTheHandoffAndClearsOnSettle(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	h, proj, _, _ := makeReindexHandler(t, p)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}

	// Handed off: still forced, because the worker has not read it yet.
	got, _ := proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexStatus != models.SchemaIndexStatusPendingIndexing || !got.SchemaIndexForce {
		t.Fatalf("after hand-off: status %q forced %v — the request must survive to the claim", got.SchemaIndexStatus, got.SchemaIndexForce)
	}

	// Claimed into the run: still forced, because this is the read that
	// consumes it.
	if err := proj.SetSchemaIndexStatus(context.Background(), p.ID, models.SchemaIndexStatusIndexing, ""); err != nil {
		t.Fatal(err)
	}
	got, _ = proj.GetByID(context.Background(), p.ID)
	if !got.SchemaIndexForce {
		t.Fatal("the request must survive the transition into the run that reads it")
	}

	// Settled: cleared, so the next ordinary re-index is not silently forced.
	if err := proj.SetSchemaIndexStatus(context.Background(), p.ID, models.SchemaIndexStatusReady, ""); err != nil {
		t.Fatal(err)
	}
	got, _ = proj.GetByID(context.Background(), p.ID)
	if got.SchemaIndexForce {
		t.Fatal("a settled run must clear the request, or every later re-index would be forced too")
	}
}

// A deployment with neither a cache repo nor a dropper — a Qdrant-less build —
// still honours force. The cleanup is not what makes a forced run rebuild; the
// marker is.
func TestSchemaIndex_Reindex_ForceWorksWithoutAnyCleanupWired(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3"}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, nil)

	w := httptest.NewRecorder()
	h.Reindex(w, newReq("POST", "/reindex?force=true", p.ID, ""))
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d", w.Code)
	}
	got, _ := projRepo.GetByID(context.Background(), p.ID)
	if !got.SchemaIndexForce {
		t.Fatal("force must reach the run even where there is no cleanup to perform")
	}
}

// The runs endpoint must carry every field the dashboard branches on.
//
// `SchemaIndexRunView` is a hand-maintained wire shape beside the stored
// record, so a field added to the record and not to the view is a feature that
// exists everywhere except where anyone can see it — which is what happened:
// `outcome` never reached the dashboard, so a reused run rendered as a rebuild
// and the forced-rebuild control could never appear. The dashboard's own tests
// could not catch it, because they mock the API client.
func TestSchemaIndex_ListRuns_CarriesOutcomeAndReason(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	runs := &mockRunLister{runs: []models.SchemaIndexRun{{
		ProjectID: p.ID, DatasourceID: "wh_a", RunID: "r1", Kind: "tables",
		ObjectsIndexed: 1416, BlurbsGenerated: 0,
		Status:  models.SchemaIndexStatusReady,
		Outcome: models.SchemaIndexOutcomeReused,
		Reason:  "unchanged",
		PhaseDurations: map[string]int64{
			models.SchemaIndexPhaseStructureFingerprint: 410,
		},
		StartedAt: time.Now().Add(-time.Minute), FinishedAt: time.Now(),
	}}}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, runs)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", p.ID, ""))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", w.Code, w.Body.String())
	}

	body := w.Body.String()
	for _, want := range []string{`"outcome":"reused"`, `"reason":"unchanged"`, `"structure_fingerprint":410`} {
		if !strings.Contains(body, want) {
			t.Errorf("response is missing %s — the dashboard branches on it\n%s", want, body)
		}
	}
}

// A rebuilt run says so rather than saying nothing, so the dashboard does not
// have to read an absent field as a rebuild on the current path as well as the
// legacy one.
func TestSchemaIndex_ListRuns_RebuiltOutcomeSurvivesToo(t *testing.T) {
	p := &models.Project{Name: "t", Domain: "gaming", Category: "match3", SchemaIndexStatus: models.SchemaIndexStatusReady}
	projRepo := newMockProjectRepo()
	_ = projRepo.Create(context.Background(), p)
	runs := &mockRunLister{runs: []models.SchemaIndexRun{{
		ProjectID: p.ID, DatasourceID: "wh_a", RunID: "r1", Kind: "tables",
		Status: models.SchemaIndexStatusReady, Outcome: models.SchemaIndexOutcomeRebuilt,
		Reason: "structure_changed", StartedAt: time.Now(), FinishedAt: time.Now(),
	}}}
	h := NewSchemaIndexHandler(projRepo, newMockProgress(), nil, nil, nil, nil, runs)

	w := httptest.NewRecorder()
	h.ListRuns(w, newReq("GET", "/schema-index/runs", p.ID, ""))
	if !strings.Contains(w.Body.String(), `"outcome":"rebuilt"`) {
		t.Errorf("response is missing the rebuilt outcome:\n%s", w.Body.String())
	}
}
