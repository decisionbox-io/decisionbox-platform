package handler

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/database"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"golang.org/x/sync/singleflight"
)

// liveTableCacheTTL bounds how often ListCachedTables spawns a live
// --list-tables agent run for a given (project, datasource-config). Within the
// TTL a prior successful result is reused so repeated picker polls don't each
// spawn an agent job. liveTableFailTTL is shorter so a warehouse that was
// unreachable (bad credentials, VPN down) is retried soon after the operator
// fixes it, while still bounding the spawn rate on a persistent failure.
const (
	liveTableCacheTTL = 60 * time.Second
	liveTableFailTTL  = 15 * time.Second
)

// reindexLockStaleAfter bounds how long a project may sit in the "indexing"
// re-index cleanup lock before another /reindex may take it over. The cleanup
// (cache invalidate + Qdrant drop) is sub-second to a few seconds, so a lock
// younger than this is treated as a live cleanup and a concurrent re-index is
// refused (409); an "indexing" row older than this with no live worker is a
// crashed run / abandoned lock and is reclaimable, so a stuck project stays
// recoverable via the button instead of only via the boot-time stale sweep.
const reindexLockStaleAfter = 2 * time.Minute

type liveTableEntry struct {
	listing WarehouseTableListing
	// err marks a negative-cached entry so ?source=warehouse can answer 503 and
	// an empty-tables success is not mistaken for one. Always errLiveListing,
	// never the driver's own error: only its presence is ever used, and the
	// driver's text can quote a connection string, which an entry that expires
	// without being deleted would then hold until the process restarts.
	err error
	at  time.Time
}

// ttl returns the entry's effective lifetime — shorter for a failed listing so
// a fixed credential/connection recovers quickly.
func (e liveTableEntry) ttl() time.Duration {
	if e.err != nil {
		return liveTableFailTTL
	}
	return liveTableCacheTTL
}

// CollectionDropper is the minimum Qdrant surface the schema-index
// handler needs for /reindex: drop the per-project collection so the
// worker can rebuild from scratch. Matches
// services/agent/internal/ai/schema_retrieve.Retriever.DropCollection
// but kept as an in-package interface so tests can inject a fake.
type CollectionDropper interface {
	DropCollection(ctx context.Context, projectID string) error
}

// IndexCanceller is the minimum worker surface the /cancel endpoint
// needs — signals the in-flight indexing run for this project to
// abort. The concrete schemaindex.Worker type satisfies it; an
// in-package interface keeps the handler test-friendly.
type IndexCanceller interface {
	Cancel(projectID string) bool
	IsRunning(projectID string) bool
}

// SchemaCacheInvalidator is the minimum repo surface the
// /invalidate-cache endpoint needs, plus the LastCachedAt query that
// /cache-info uses to render "Last cached: …" in the dashboard, and
// the ListTables query that the dashboard's discovery-scope picker
// uses to render the warehouse table list.
// Concrete impl is database.SchemaCacheRepository; the in-package
// interface keeps tests from depending on Mongo.
type SchemaCacheInvalidator interface {
	Invalidate(ctx context.Context, projectID string) error
	LastCachedAt(ctx context.Context, projectID string) (time.Time, error)
	// CachedAtForConfigs answers /status's readiness question: has this
	// project — or one named datasource of it — got cached rows written under
	// the configuration it is on NOW. Both halves matter. The datasource,
	// because the dashboard asks on a per-datasource surface and a
	// multi-warehouse project's project-wide maximum hides a datasource whose
	// own rows have gone. The configuration, because changing a dataset list
	// or a connection moves the config hash and deletes nothing, so the rows
	// left behind are rows the agent's own read will not see.
	CachedAtForConfigs(ctx context.Context, projectID string, keys []database.WarehouseCacheKey) (time.Time, error)
	ListTables(ctx context.Context, projectID, warehouseID string) ([]string, error)
}

// SchemaIndexLogLister is the minimum repo surface the /logs endpoint
// needs. Concrete impl is *database.SchemaIndexLogRepository, which
// satisfies it without changes — the in-package interface lets tests
// inject a fake without standing up Mongo.
type SchemaIndexLogLister interface {
	List(ctx context.Context, projectID string, since time.Time, limit int) ([]database.SchemaIndexLog, error)
}

// SchemaIndexRunLister is the minimum repo surface the /runs endpoint needs:
// the durable per-datasource run history the agent stamps on completion.
// Concrete impl is *database.SchemaIndexRunRepository; nullable — when unset
// (a build without the repo wired) /runs returns an empty list.
type SchemaIndexRunLister interface {
	List(ctx context.Context, projectID, datasourceID string, limit int) ([]models.SchemaIndexRun, error)
	// LatestByDatasource returns one (most recent) run per datasource — the
	// project-page roll-up's source, so no datasource is dropped by paging.
	LatestByDatasource(ctx context.Context, projectID string) ([]models.SchemaIndexRun, error)
}

// WarehouseTableLister lists a warehouse's qualified table names live (by
// running the agent's --list-tables mode). It backs a table picker: before the
// first index project_schema_cache is empty, so ListCachedTables falls back to
// this to enumerate the warehouse's tables cheaply (names only, no
// schema/blurb/embed), and ?source=warehouse goes straight here. Concrete impl
// is AgentTableLister over runner.Runner; nullable — when unset (e.g. a build
// without an agent runner) ListCachedTables serves only the indexed cache.
//
// The result reports whether every configured dataset could be read, so a
// partial catalogue is not mistaken for a complete one.
type WarehouseTableLister interface {
	ListWarehouseTables(ctx context.Context, projectID, warehouseID string) (WarehouseTableListing, error)
}

// SchemaIndexHandler serves the lifecycle endpoints the dashboard uses
// to observe and drive schema indexing. Plan §8.4.
type SchemaIndexHandler struct {
	projects  database.ProjectRepo
	progress  database.SchemaIndexProgressRepo
	dropper   CollectionDropper      // nullable — reindex works without it if no prior index exists
	logs      SchemaIndexLogLister   // nullable — log-tail endpoint returns empty when absent
	canceller IndexCanceller         // nullable — cancel endpoint returns 503 when worker isn't wired
	cacheRepo SchemaCacheInvalidator // nullable — invalidate-cache endpoint returns 503 when not wired
	runs      SchemaIndexRunLister   // nullable — /runs endpoint returns empty list when absent
	lister    WarehouseTableLister   // nullable — pre-index live table listing for the scope picker

	liveMu    sync.Mutex                // guards liveCache
	liveCache map[string]liveTableEntry // per-project TTL cache of live table listings (bounds agent spawns)
	liveSF    singleflight.Group        // coalesces concurrent live listings per project
}

// getLiveTables returns a cached live listing for the cache key when it is still
// within its TTL (a failed listing is cached too, on a shorter TTL, so a
// persistent failure backs off instead of re-spawning). The key encodes the
// datasource config so a warehouse/dataset change yields a fresh listing.
func (h *SchemaIndexHandler) getLiveTables(key string) (liveTableEntry, bool) {
	h.liveMu.Lock()
	defer h.liveMu.Unlock()
	e, ok := h.liveCache[key]
	if !ok || time.Since(e.at) > e.ttl() {
		return liveTableEntry{}, false
	}
	return e, true
}

// putLiveTables records a live-listing result (success, or a failure with its
// error) with the current time so subsequent polls within the TTL reuse it.
func (h *SchemaIndexHandler) putLiveTables(key string, listing WarehouseTableListing, err error) {
	h.liveMu.Lock()
	defer h.liveMu.Unlock()
	if h.liveCache == nil {
		h.liveCache = make(map[string]liveTableEntry)
	}
	now := time.Now()
	// Drop entries past their TTL while we hold the lock. Expiry alone only
	// stops an entry being REUSED, and the key encodes the datasource config —
	// so every warehouse edit mints a new key and abandons the old one. Before
	// ?source=warehouse this cache only ever held pre-index projects, a set that
	// stops growing once they are indexed; now every scope-page open populates
	// it, so without this a long-lived API accumulates the catalogue of every
	// datasource anyone ever looked at or edited. Writes are rare (the TTL and
	// singleflight bound them), so sweeping on each one is cheaper than the
	// bookkeeping to avoid it.
	for k, e := range h.liveCache {
		if now.Sub(e.at) > e.ttl() {
			delete(h.liveCache, k)
		}
	}
	h.liveCache[key] = liveTableEntry{listing: listing, err: err, at: now}
}

// liveTables enumerates one datasource's qualified table names live, through the
// TTL cache + singleflight that bound how often an agent --list-tables run is
// spawned: a result (or a failure) inside its TTL is reused, and concurrent
// callers for the same key share one run. Unlike the pre-index fallback it
// RETURNS the failure, so the caller decides whether to degrade to an empty
// list or report it.
//
// Must only be called with h.lister non-nil.
func (h *SchemaIndexHandler) liveTables(ctx context.Context, projectID, whID string, wh models.WarehouseConfig) (WarehouseTableListing, error) {
	// Cache key encodes the datasource config so a warehouse/dataset change
	// invalidates the cached listing immediately (not just after the TTL).
	key := liveTableCacheKey(projectID, wh)
	if e, ok := h.getLiveTables(key); ok {
		// Fresh cached result (possibly empty, possibly a failure) — reuse it;
		// don't re-spawn.
		return e.listing, e.err
	}
	// The shared run must not inherit ONE caller's cancellation: singleflight
	// hands the leader's error to every follower and the failure is then
	// negative-cached, so a leader that navigated away would report a healthy
	// warehouse as unavailable to everyone for the fail TTL. WithoutCancel keeps
	// the request's values (the runner reads them) and drops its cancellation;
	// the lister owns the deadline, derived from LIST_TABLES_TIMEOUT_SECONDS.
	runCtx := context.WithoutCancel(ctx)
	// Coalesce concurrent picker polls for the same key through singleflight so
	// parallel requests share ONE agent run instead of each spawning its own;
	// the TTL cache then bounds sequential polls.
	ch := h.liveSF.DoChan(key, func() (interface{}, error) {
		// Re-check the cache inside the flight: a just-finished leader may have
		// populated it while this call was queued behind the lock.
		if e, ok := h.getLiveTables(key); ok {
			return e.listing, e.err
		}
		live, lerr := h.lister.ListWarehouseTables(runCtx, projectID, whID)
		if lerr != nil {
			// This handler does not log lerr. It carries the driver's own
			// message, which can quote the connection string it failed to
			// parse, and no pattern over arbitrary driver text is reliable
			// enough to be the thing standing between a customer's password and
			// a log sink. Nothing is lost by not keeping a copy: the agent that
			// talked to the warehouse logs its own failure.
			//
			// Note this is not a guarantee about the API PROCESS. In docker and
			// kubernetes runner modes the runner streams the agent's container
			// output to the API's stderr so operators can watch a run, which
			// puts the agent's own line — driver message included — in the API
			// log by a route this handler doesn't control (platform#588).
			apilog.WithFields(apilog.Fields{
				"project_id": projectID, "warehouse_id": whID,
				"failure": listingFailureClass(lerr),
			}).Warn("schema-cache tables: live warehouse enumeration failed")
			// Negative-cache the failure (short TTL) so a persistent problem
			// (bad creds, VPN down) backs off instead of spawning a doomed run
			// per poll, but a fixed connection is retried soon. The sentinel,
			// not lerr — see liveTableEntry.err.
			h.putLiveTables(key, WarehouseTableListing{}, errLiveListing)
			return WarehouseTableListing{}, errLiveListing
		}
		h.putLiveTables(key, live, nil)
		return live, nil
	})
	// DoChan, not Do: Do would keep THIS handler blocked on the shared run until
	// it finishes — up to the lister's full deadline — even after its own caller
	// disconnected. An abandoned request sitting there also eats into the
	// server's HTTP drain budget if a shutdown starts. Waiting on the request's
	// context instead lets this handler return while the run continues for
	// everyone else, and its result still lands in the TTL cache.
	select {
	case res := <-ch:
		listing, _ := res.Val.(WarehouseTableListing)
		return listing, res.Err
	case <-ctx.Done():
		return WarehouseTableListing{}, ctx.Err()
	}
}

// liveTableCacheKey identifies a (project, primary-datasource config) so the
// cached listing is invalidated the moment the datasource or its datasets
// change (via PUT /projects/{id}). Credentials live outside the project doc, so
// a credential fix is covered by the shorter failed-entry TTL instead.
func liveTableCacheKey(projectID string, wh models.WarehouseConfig) string {
	var b strings.Builder
	b.WriteString(projectID)
	b.WriteString("|id=")
	b.WriteString(wh.ID)
	b.WriteString("|prov=")
	b.WriteString(wh.Provider)
	// Top-level connection fields the provider factory reads directly (e.g.
	// BigQuery's data project + location), so editing them invalidates the key
	// even when provider/datasets/config are unchanged.
	b.WriteString("|proj=")
	b.WriteString(wh.ProjectID)
	b.WriteString("|loc=")
	b.WriteString(wh.Location)
	ds := append([]string(nil), wh.Datasets...)
	sort.Strings(ds)
	b.WriteString("|ds=")
	b.WriteString(strings.Join(ds, ","))
	cfgKeys := make([]string, 0, len(wh.Config))
	for k := range wh.Config {
		cfgKeys = append(cfgKeys, k)
	}
	sort.Strings(cfgKeys)
	b.WriteString("|cfg=")
	for _, k := range cfgKeys {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(wh.Config[k])
		b.WriteByte(';')
	}
	return b.String()
}

// SetTableLister installs the live warehouse-table lister used by
// ListCachedTables to populate the discovery-scope picker before the first
// index exists. Optional and wired once at startup; when unset, ListCachedTables
// serves only the indexed schema cache (its prior behaviour).
func (h *SchemaIndexHandler) SetTableLister(l WarehouseTableLister) { h.lister = l }

// NewSchemaIndexHandler constructs the handler. Pass a nil dropper when
// Qdrant is not wired (community smoke-test builds, e.g.); reindex then
// relies on the worker's pre-run DropCollection as the source of truth.
// canceller is also optional — when nil the /cancel endpoint returns
// 503 (service unavailable) so the UI can hide the button gracefully.
// cacheRepo is optional — when nil the /invalidate-cache endpoint
// returns 503. runs is optional — when nil /runs returns an empty list.
func NewSchemaIndexHandler(projects database.ProjectRepo, progress database.SchemaIndexProgressRepo, dropper CollectionDropper, logs SchemaIndexLogLister, canceller IndexCanceller, cacheRepo SchemaCacheInvalidator, runs SchemaIndexRunLister) *SchemaIndexHandler {
	return &SchemaIndexHandler{projects: projects, progress: progress, dropper: dropper, logs: logs, canceller: canceller, cacheRepo: cacheRepo, runs: runs}
}

// SchemaIndexStatusResponse is the wire shape returned by GET /status.
// Kept separate from the Mongo doc so we can drop fields without
// breaking the dashboard; e.g. run_id is internal-only and not useful
// to poll against.
type SchemaIndexStatusResponse struct {
	// Status is one of pending_indexing | indexing | ready | failed,
	// or "" when the project has never been indexed.
	Status string `json:"status"`
	// Error is the most recent failure reason; empty on happy paths.
	Error string `json:"error,omitempty"`
	// UpdatedAt is the schema_index_updated_at from the project doc
	// (last ready transition). Zero when the project has not yet
	// completed an indexing run.
	UpdatedAt string `json:"updated_at,omitempty"`
	// Progress mirrors the live worker counters (nil when no progress
	// doc exists yet — e.g. a project freshly flipped to
	// pending_indexing that the worker hasn't claimed).
	Progress *SchemaIndexProgressView `json:"progress,omitempty"`
	// Cached is whether the schema cache this status claims to describe
	// actually holds anything. Status and cache have independent
	// lifetimes — `schema_index_status` is a stored word with no expiry,
	// the cached rows are reaped — so `ready` can and does outlive the
	// rows behind it, and a project page reading status alone showed a
	// green "Ready" over an empty cache.
	//
	// True when the cache repo is not wired at all: a build without it
	// cannot see a cache, and warning about one it cannot see would be a
	// worse answer than saying nothing.
	Cached bool `json:"cached"`
	// LastCachedAt is when the most recent catalog pass landed in the
	// cache; empty when nothing is cached. Same value /cache-info
	// returns — served here too so the project page can show the state
	// without a second request on every poll.
	LastCachedAt string `json:"last_cached_at,omitempty"`
}

// SchemaIndexProgressView is the subset of
// models.SchemaIndexProgress the dashboard actually needs.
type SchemaIndexProgressView struct {
	Phase        string `json:"phase"`
	TablesTotal  int    `json:"tables_total"`
	TablesDone   int    `json:"tables_done"`
	StartedAt    string `json:"started_at,omitempty"`
	UpdatedAt    string `json:"updated_at,omitempty"`
	ErrorMessage string `json:"error_message,omitempty"`
}

// GetStatus returns the project's schema-indexing status + progress.
// GET /api/v1/projects/{id}/schema-index/status
func (h *SchemaIndexHandler) GetStatus(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	resp := SchemaIndexStatusResponse{Status: p.SchemaIndexStatus, Error: p.SchemaIndexError}
	if p.SchemaIndexUpdatedAt != nil {
		resp.UpdatedAt = p.SchemaIndexUpdatedAt.UTC().Format("2006-01-02T15:04:05Z")
	}

	// Whether the cache behind that status still exists. Deliberately does
	// NOT feed resp.Status: the project page gates its Run button on
	// `status === 'ready'`, and a cold cache is no longer a reason to block a
	// run, so deriving the word from cache presence would turn an honesty fix
	// into an outage. The dashboard renders this as its own actionable state.
	//
	// `cached: true` is the no-warning answer, and it is what every case that
	// cannot answer the question returns: no cache repository wired, a lookup
	// that failed, a `warehouse_id` that is not on the project. None of those
	// is evidence that a cache is gone, and an amber banner over a cache that
	// is fine is a worse failure than no banner at all.
	resp.Cached = true
	if h.cacheRepo != nil {
		if last, ok := h.cachedAt(r.Context(), p, id, r.URL.Query().Get("warehouse_id")); ok {
			resp.Cached = !last.IsZero()
			if !last.IsZero() {
				resp.LastCachedAt = last.UTC().Format(time.RFC3339)
			}
		}
	}

	prog, err := h.progress.Get(r.Context(), id)
	if err != nil {
		apilog.WithError(err).Warn("schema-index: progress lookup failed; serving status without live counters")
	} else if prog != nil {
		resp.Progress = &SchemaIndexProgressView{
			Phase:        prog.Phase,
			TablesTotal:  prog.TablesTotal,
			TablesDone:   prog.TablesDone,
			ErrorMessage: prog.ErrorMessage,
		}
		if !prog.StartedAt.IsZero() {
			resp.Progress.StartedAt = prog.StartedAt.UTC().Format("2006-01-02T15:04:05Z")
		}
		if !prog.UpdatedAt.IsZero() {
			resp.Progress.UpdatedAt = prog.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z")
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

// cachedAt answers when this request's subject was last cached under the
// configuration it is on now, and whether the question could be answered at
// all.
//
// The subject is one datasource: the one `?warehouse_id=` names, or the
// project's PRIMARY when it names none.
//
// The primary, not the newest across all of them. "Is anything cached" is not
// a fact anybody acts on, and reading it that way is a lie in the direction
// that matters: a project whose primary has gone cold while a secondary is
// still warm answers `true` and shows a green banner, and that project's next
// run FAILS — discoverSchemas and buildDatasourceContext both treat a cold
// primary as fatal and a cold secondary as a datasource to skip with a
// warning. So the unscoped answer is the primary's, which is the one that
// decides whether a run can proceed; each secondary is reported on its own
// line, by a request that names it.
//
// Scoped to the current configuration in both cases. Rows written under a
// previous warehouse config survive a dataset-list or connection change — the
// status stays `ready`, nothing deletes them, and the agent's own read, keyed
// on the config hash, sees none of them. Counting those rows would report a
// cache discovery cannot use.
//
// An id that is not on the project is not an error here. This endpoint is
// polled, and failing the whole status — the lifecycle view the dashboard has
// no other source for — over one query parameter would cost more than the
// parameter is worth. It is reported as unanswerable, which is the
// no-warning answer.
func (h *SchemaIndexHandler) cachedAt(ctx context.Context, p *models.Project, projectID, whID string) (time.Time, bool) {
	// WarehouseByID("") resolves to the project's primary, which is what the
	// unscoped question means — see the doc comment.
	wh, ok := p.WarehouseByID(whID)
	if !ok {
		if whID != "" {
			apilog.WithFields(apilog.Fields{
				"project_id": projectID, "warehouse_id": whID,
			}).Warn("schema-index: status asked about a warehouse that is not on the project; serving status without the cache state")
		}
		// Or: the project has no datasource at all. Nothing can be cached and
		// nothing is wrong — such a project has never been indexed either, so
		// its status is not `ready` and the dashboard reads neither field.
		return time.Time{}, false
	}
	id := wh.ID
	if id == "" {
		id = models.DefaultWarehouseID
	}

	last, err := h.cacheRepo.CachedAtForConfigs(ctx, projectID, []database.WarehouseCacheKey{
		{WarehouseID: id, ConfigHash: wh.CacheHash()},
	})
	if err != nil {
		// Best-effort, like the progress lookup: a status request that fails
		// outright costs the dashboard its only view of the indexing
		// lifecycle, and a transient Mongo error is not evidence that a cache
		// is gone.
		apilog.WithError(err).Warn("schema-index: cache lookup failed; serving status without the cache state")
		return time.Time{}, false
	}
	return last, true
}

// SchemaIndexRunView is the wire shape of one durable per-datasource run
// record returned by GET /schema-index/runs. Kept separate from the Mongo doc
// so timestamps are explicit RFC 3339 strings and the project_id (implied by
// the path) is dropped.
type SchemaIndexRunView struct {
	DatasourceID    string           `json:"datasource_id"`
	DatasourceName  string           `json:"datasource_name,omitempty"`
	RunID           string           `json:"run_id"`
	Kind            string           `json:"kind"`
	ObjectsIndexed  int              `json:"objects_indexed"`
	BlurbsGenerated int              `json:"blurbs_generated"`
	Status          string           `json:"status"`
	Error           string           `json:"error,omitempty"`
	PhaseDurations  map[string]int64 `json:"phase_durations,omitempty"`
	TokensIn        int              `json:"tokens_in,omitempty"`
	TokensOut       int              `json:"tokens_out,omitempty"`
	// Outcome and Reason are what the run DID and why — `reused` when the
	// structure had not changed and the existing index was kept. The dashboard
	// branches on them, so a field added to the stored record and not to this
	// hand-maintained view is a feature that exists everywhere except where
	// anyone can see it.
	Outcome    string `json:"outcome,omitempty"`
	Reason     string `json:"reason,omitempty"`
	StartedAt  string `json:"started_at,omitempty"`
	FinishedAt string `json:"finished_at,omitempty"`
}

// ListRuns returns a project's per-datasource schema-index run history, newest
// finished_at first, optionally filtered to one datasource. This is the
// durable audit record — it survives the next run's progress Reset.
//
// GET /api/v1/projects/{id}/schema-index/runs?datasource_id=<id>&limit=<n>&latest=<0|1>
//
// latest=1 returns just the most recent run per datasource (the project-page
// roll-up's source; datasource_id + limit are ignored in that mode). When the
// run repo isn't wired (smoke builds), returns an empty list.
func (h *SchemaIndexHandler) ListRuns(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	type response struct {
		Runs []SchemaIndexRunView `json:"runs"`
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	if h.runs == nil {
		writeJSON(w, http.StatusOK, response{Runs: []SchemaIndexRunView{}})
		return
	}

	var runs []models.SchemaIndexRun
	if r.URL.Query().Get("latest") == "1" || r.URL.Query().Get("latest") == "true" {
		runs, err = h.runs.LatestByDatasource(r.Context(), id)
		// The run collection is append-only, so a datasource removed or replaced
		// by warehouse management keeps its last row forever. The roll-up shows
		// *current* datasources, so drop rows for datasources no longer on the
		// project. The full-history endpoint (non-latest) stays unfiltered — its
		// job is the complete audit trail, including removed datasources.
		if err == nil {
			runs = filterToActiveDatasources(p, runs)
		}
	} else {
		datasourceID := r.URL.Query().Get("datasource_id")
		limit := 0 // 0 → repo default; an out-of-range value is clamped there
		if l := r.URL.Query().Get("limit"); l != "" {
			if n, perr := strconv.Atoi(l); perr == nil && n > 0 {
				limit = n
			}
		}
		runs, err = h.runs.List(r.Context(), id, datasourceID, limit)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "list runs: "+err.Error())
		return
	}
	out := make([]SchemaIndexRunView, len(runs))
	for i, run := range runs {
		v := SchemaIndexRunView{
			DatasourceID:    run.DatasourceID,
			DatasourceName:  run.DatasourceName,
			RunID:           run.RunID,
			Kind:            run.Kind,
			ObjectsIndexed:  run.ObjectsIndexed,
			BlurbsGenerated: run.BlurbsGenerated,
			Status:          run.Status,
			Error:           run.Error,
			PhaseDurations:  run.PhaseDurations,
			TokensIn:        run.TokensIn,
			TokensOut:       run.TokensOut,
			Outcome:         run.Outcome,
			Reason:          run.Reason,
		}
		if !run.StartedAt.IsZero() {
			v.StartedAt = run.StartedAt.UTC().Format(time.RFC3339)
		}
		if !run.FinishedAt.IsZero() {
			v.FinishedAt = run.FinishedAt.UTC().Format(time.RFC3339)
		}
		out[i] = v
	}
	writeJSON(w, http.StatusOK, response{Runs: out})
}

// filterToActiveDatasources keeps only the runs whose datasource is still
// configured on the project, normalising the legacy empty id to the reserved
// default (matching how the agent stamps run records). Used for the roll-up so
// a removed/replaced datasource's stale last run stops appearing as current.
func filterToActiveDatasources(p *models.Project, runs []models.SchemaIndexRun) []models.SchemaIndexRun {
	active := make(map[string]bool)
	for _, wh := range p.EffectiveWarehouses() {
		id := wh.ID
		if id == "" {
			id = models.DefaultWarehouseID
		}
		active[id] = true
	}
	out := make([]models.SchemaIndexRun, 0, len(runs))
	for _, run := range runs {
		if active[run.DatasourceID] {
			out = append(out, run)
		}
	}
	return out
}

// Retry transitions a failed project back to pending_indexing so the
// worker picks it up. Rejects any non-failed starting state so the
// user can't accidentally interrupt an in-flight run — for that they
// use POST /reindex, which explicitly forces it.
// POST /api/v1/projects/{id}/schema-index/retry
func (h *SchemaIndexHandler) Retry(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	if p.SchemaIndexStatus != models.SchemaIndexStatusFailed {
		writeError(w, http.StatusConflict, "retry is only allowed from failed state; current status is \""+p.SchemaIndexStatus+"\"")
		return
	}

	if err := h.projects.SetSchemaIndexStatus(r.Context(), id, models.SchemaIndexStatusPendingIndexing, ""); err != nil {
		writeError(w, http.StatusInternalServerError, "retry: "+err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": models.SchemaIndexStatusPendingIndexing})
}

// Reindex starts a re-index. Works from any status except while a run is
// already in flight (rejected with 409 — cancel it first); the Advanced-tab UI
// uses it to apply config changes that don't auto-reindex (plan §3.3).
//
// A re-index asks the agent to bring the index up to date with the warehouse as
// it is *now*. The agent decides what that costs: it reads the structure
// cheaply and, when nothing has moved and the index is intact, keeps what is
// there rather than buying 1,400 descriptions and their embeddings again. The
// run reports which it did.
//
// `?force=true` is the operator's override, for the things a structure
// comparison cannot see — a manual schema edit, a newly added business
// definition, a description worth regenerating — and for an operator who simply
// does not believe the comparison.
//
// # Why the cleanup is now conditional
//
// This handler used to invalidate the whole schema cache and drop the project's
// Qdrant collection before handing off, which is precisely what made the
// agent's decision impossible: with the cache and the points gone there is
// nothing to keep, so every re-index rebuilt by construction rather than by
// choice. Under `force` it still does exactly that, because that is what the
// operator is asking for and it keeps the old contract intact — including that
// a forced re-index DISCARDS manual schema-editor edits, which are ephemeral by
// design (the edit history lets a user re-apply the ones that still make
// sense). Without `force` neither happens, and the agent replaces what it
// rebuilds: Save clears a datasource's cache rows before writing fresh ones,
// and BuildIndex clears that datasource's points before re-upserting them.
//
// Dropping the whole collection was always over-broad for a multi-datasource
// project — the indexer's own comment says so, since the collection is shared
// and dropping it wipes every other datasource's vectors — so keeping it under
// `force` alone is also the narrower behaviour.
// POST /api/v1/projects/{id}/reindex
func (h *SchemaIndexHandler) Reindex(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	force := reindexForced(r)

	// Refuse while a real indexing run is live on this instance. IsRunning is the
	// authoritative "a worker is actively running right now" signal (it doesn't
	// depend on updated_at, so a long quiet phase like blurb generation can't be
	// mistaken for stale). The schema-index worker is single-node, so an
	// instance-local check is the same signal Cancel uses.
	if h.canceller != nil && h.canceller.IsRunning(id) {
		writeError(w, http.StatusConflict, "a schema-index run is in flight; cancel it first")
		return
	}

	// Exclusively claim the project by locking it into "indexing" (see
	// BeginReindex). This does three jobs atomically: it gates discovery / Ask
	// off (they read the schema cache directly, so must not run while it's being
	// wiped), it makes overlapping re-indexes mutually exclusive (a second, fresh
	// cleanup lock can't be stolen), and it keeps the worker out (it only claims
	// pending_indexing) so nothing runs the destructive cleanup under an in-flight
	// run. It WILL take over a *stale* "indexing" row (updated_at older than the
	// cutoff, with no live worker per the IsRunning check above) so a project left
	// stuck by a crash stays recoverable from the button. false means another
	// re-index's cleanup is already in progress.
	claimed, err := h.projects.BeginReindex(r.Context(), id, time.Now().Add(-reindexLockStaleAfter))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "reindex: "+err.Error())
		return
	}
	if !claimed {
		writeError(w, http.StatusConflict, "another re-index is already in progress; retry in a moment")
		return
	}

	// From here the project is locked in "indexing". On any cleanup failure,
	// downgrade it to needs_reindex — locked out of discovery/Ask, not claimable
	// by the worker, and immediately retryable — rather than leaving it stuck in
	// the indexing lock (which only the boot-time stale sweep would reclaim) or
	// ready with its cache/vectors gone.
	if force {
		// Invalidate the schema cache so the rebuild re-discovers from the
		// warehouse. Nil-safe on Qdrant-less builds; idempotent (a no-op when
		// nothing is cached).
		if h.cacheRepo != nil {
			if err := h.cacheRepo.Invalidate(r.Context(), id); err != nil {
				h.parkNeedsReindex(r.Context(), id)
				writeError(w, http.StatusInternalServerError, "invalidate cache: "+err.Error())
				return
			}
		}

		// Best-effort collection drop so the next indexing run starts from
		// a clean slate. Indexer.BuildIndex also clears this datasource's
		// points, so missing collections here are harmless; we only surface an
		// error when Qdrant itself is unreachable (which would eventually fail
		// the worker run anyway — better to fail fast at the API).
		if h.dropper != nil {
			if err := h.dropper.DropCollection(r.Context(), id); err != nil {
				h.parkNeedsReindex(r.Context(), id)
				writeError(w, http.StatusBadGateway, "drop collection: "+err.Error())
				return
			}
		}

		// Tell the run itself, as well as clearing the ground under it. The
		// cleanup alone would make the agent rebuild — it would find no points
		// and no cache — but it would get there by reporting a datasource whose
		// cache has gone missing, which is a true statement about a state
		// nobody should read as a fault. Saying "forced" outright is both
		// honest and the only form a Qdrant-less or cache-less deployment can
		// rely on. Written while the project is still locked in "indexing", so
		// no worker can claim the run between here and the hand-off below.
		if err := h.projects.RequestForcedReindex(r.Context(), id); err != nil {
			h.parkNeedsReindex(r.Context(), id)
			writeError(w, http.StatusInternalServerError, "reindex: "+err.Error())
			return
		}
	}

	// Hand the project to the worker.
	if err := h.projects.SetSchemaIndexStatus(r.Context(), id, models.SchemaIndexStatusPendingIndexing, ""); err != nil {
		h.parkNeedsReindex(r.Context(), id)
		writeError(w, http.StatusInternalServerError, "reindex: "+err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": models.SchemaIndexStatusPendingIndexing})
}

// reindexForced reads the ?force= parameter.
//
// Anything other than an explicit true is false, including a malformed value: a
// forced re-index spends real money on a large warehouse, so a typo must not
// buy one. A query parameter rather than a body because that is how this
// handler family takes its options (?datasource_id=, ?limit=, ?source=) and
// because the dashboard's existing call sends no body at all.
func reindexForced(r *http.Request) bool {
	v, err := strconv.ParseBool(r.URL.Query().Get("force"))
	return err == nil && v
}

// parkNeedsReindex downgrades a project from the "indexing" re-index lock to
// needs_reindex after a cleanup step fails, so it's locked out of discovery/Ask
// and immediately retryable instead of stranded in the lock. Best-effort: a
// failure to write is logged (the boot-time stale-indexing sweep is the
// backstop), never surfaced over the original cleanup error.
func (h *SchemaIndexHandler) parkNeedsReindex(ctx context.Context, id string) {
	if err := h.projects.SetSchemaIndexStatus(ctx, id, models.SchemaIndexStatusNeedsReindex, ""); err != nil {
		apilog.WithError(err).Warn("reindex: could not downgrade the indexing lock to needs_reindex for project " + id + " after a cleanup failure; boot-time stale sweep will reclaim it")
	}
}

// Cancel aborts the in-flight indexing run for the project. The worker
// signals the agent subprocess via context cancellation; the project
// status transitions to "cancelled" when the subprocess exits.
//
// Responses:
//   - 202 Accepted      — cancel signal delivered; final status will
//     land once the subprocess finishes unwinding
//     (usually <1s; MSSQL can take a few seconds).
//   - 409 Conflict      — no run is in flight right now (either never
//     started or already completed).
//   - 503 Unavailable   — worker is not wired (Qdrant-less build).
//
// POST /api/v1/projects/{id}/schema-index/cancel
func (h *SchemaIndexHandler) Cancel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	if h.canceller == nil {
		writeError(w, http.StatusServiceUnavailable, "schema-index worker is not running on this API instance")
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	// Cheap pre-check so the UI gets a clear "nothing to cancel"
	// signal even if the worker's inflight map is empty for reasons
	// other than a race (e.g. status=ready, status=failed).
	if p.SchemaIndexStatus != models.SchemaIndexStatusIndexing {
		writeError(w, http.StatusConflict, "no indexing run is in flight; current status is \""+p.SchemaIndexStatus+"\"")
		return
	}

	if !h.canceller.Cancel(id) {
		// Raced with completion: status says indexing but the worker
		// has already moved on. UI should just re-poll status.
		writeError(w, http.StatusConflict, "indexing run completed before cancel was delivered")
		return
	}
	apilog.WithField("project_id", id).Info("Cancel request delivered to schema-index worker")
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "cancelling"})
}

// InvalidateCache resets the project's schema-discovery state so the
// next indexing run rediscovers from the warehouse. Three things
// happen, in this order — status flip FIRST so discovery is locked
// out before the slower cleanup runs:
//
//  1. project.schema_index_status flips to "needs_reindex" (atomic
//     Mongo update, ~1ms). From this instant onward, TriggerDiscovery
//     returns 409 — even if a discovery request lands while the cache
//     and Qdrant cleanup is still in flight.
//  2. project_schema_cache rows for the project are deleted (Mongo
//     DeleteMany, typically <100ms even for ERP-scale).
//  3. The Qdrant collection is dropped (a metadata + segment-file
//     operation; sub-second for typical sizes, a few seconds at the
//     extreme high end).
//
// Failure semantics: if step 2 or 3 fails after step 1 succeeded, the
// project is in needs_reindex with leftover cache/Qdrant artifacts.
// That's safe — discovery is already blocked, and clicking Clear
// again is idempotent: cache delete is a no-op when empty,
// DropCollection on a missing collection is a no-op, status is
// already needs_reindex.
//
// Rejects when an indexing run is already in flight: the worker has
// the previous cache loaded in memory by the time it gets to blurb
// generation, so deleting Mongo rows mid-run would just confuse the
// next pass.
//
// Responses:
//   - 202 Accepted      — full cleanup successful.
//   - 409 Conflict      — an indexing run is in flight; cancel first.
//   - 502 Bad Gateway   — Qdrant unreachable while dropping collection
//     (status already flipped — discovery blocked,
//     retry is safe).
//   - 503 Unavailable   — cache repo is not wired on this build.
//
// POST /api/v1/projects/{id}/schema-index/invalidate-cache
func (h *SchemaIndexHandler) InvalidateCache(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	if h.cacheRepo == nil {
		writeError(w, http.StatusServiceUnavailable, "schema cache is not configured on this API instance")
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	if p.SchemaIndexStatus == models.SchemaIndexStatusIndexing {
		writeError(w, http.StatusConflict, "cannot clear cache while an indexing run is in flight; cancel it first")
		return
	}

	// Step 1: lock out discovery FIRST. Even if subsequent steps fail
	// or take seconds, no concurrent /discover request can sneak past.
	if err := h.projects.SetSchemaIndexStatus(r.Context(), id, models.SchemaIndexStatusNeedsReindex, ""); err != nil {
		writeError(w, http.StatusInternalServerError, "reset status: "+err.Error())
		return
	}
	// Step 2: drop the cache. Idempotent on retry.
	if err := h.cacheRepo.Invalidate(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, "invalidate cache: "+err.Error())
		return
	}
	// Step 3: drop Qdrant. Sub-second for typical sizes; on failure
	// surface 502 so the user knows the cleanup is partial — but the
	// project is already in needs_reindex from step 1, so discovery
	// stays locked out and a retry is safe.
	if h.dropper != nil {
		if err := h.dropper.DropCollection(r.Context(), id); err != nil {
			writeError(w, http.StatusBadGateway, "drop collection: "+err.Error())
			return
		}
	}
	apilog.WithField("project_id", id).Info("Schema cache invalidated by user; status set to needs_reindex (no auto-reindex)")
	writeJSON(w, http.StatusAccepted, map[string]string{"status": models.SchemaIndexStatusNeedsReindex})
}

// SchemaCacheInfoResponse is the wire shape returned by GET /cache-info.
type SchemaCacheInfoResponse struct {
	// LastCachedAt is the RFC 3339 timestamp of the most recent
	// catalog pass that landed in the cache, or empty when the cache
	// is empty for this project.
	LastCachedAt string `json:"last_cached_at,omitempty"`
	// Cached is true when the project has at least one cached row.
	// Cheaper for the UI than parsing the timestamp.
	Cached bool `json:"cached"`
}

// GetCacheInfo returns metadata about the project's schema cache so
// the Settings → Advanced section can show "Last cached: 3 hours ago"
// next to the Clear button.
//
// GET /api/v1/projects/{id}/schema-index/cache-info
func (h *SchemaIndexHandler) GetCacheInfo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	if h.cacheRepo == nil {
		// Same shape as a cache miss — UI just renders "No cache".
		writeJSON(w, http.StatusOK, SchemaCacheInfoResponse{Cached: false})
		return
	}

	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	last, err := h.cacheRepo.LastCachedAt(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "cache info: "+err.Error())
		return
	}
	resp := SchemaCacheInfoResponse{Cached: !last.IsZero()}
	if !last.IsZero() {
		resp.LastCachedAt = last.UTC().Format(time.RFC3339)
	}
	writeJSON(w, http.StatusOK, resp)
}

// Table-list sources for GET /schema-cache/tables's ?source= parameter.
//
// tableSourceIndex (the default) answers from the project's schema cache —
// what the agent has actually indexed — and falls back to a live enumeration
// only when the cache is empty. tableSourceWarehouse always enumerates the
// warehouse live, which is what a caller choosing a table scope needs: the
// scope is applied when the index is built, so after a scoped re-index the
// cache holds only in-scope tables and an index-sourced picker can never offer
// a table the scope excluded. It bypasses the INDEX, not a registered
// ListTables filter — those run on the live listing too.
const (
	tableSourceIndex     = "index"
	tableSourceWarehouse = "warehouse"
)

// liveListingFailedMsg is what a failed source=warehouse enumeration tells the
// client. Deliberately generic: the underlying error comes from a warehouse
// driver and can quote the connection string it failed to parse, password
// included, and this route is open to a VIEWER.
//
// It points at the agent's log rather than at the data source's connection
// test, because the cause need not be the connection — a registered ListTables
// filter failing for every dataset lands here too, and HealthCheck would pass.
// The agent logs its own failure in every runner mode.
const liveListingFailedMsg = "could not list the warehouse's tables; check the data source's connection and any table-filter policy on it"

// listingFailureClass names which way a live listing failed, for the log. The
// driver's own message can quote a connection string and so is never logged;
// the class can be, and it is the difference an operator acts on — a refusal
// means the agent ran and said no (credentials, an unreadable catalogue, a
// table filter erroring), the others mean it could not run or did not speak the
// contract. In the default subprocess runner mode the agent's stderr is
// buffered by the runner rather than written anywhere, so without this the
// failure would leave no trace at all.
func listingFailureClass(err error) string {
	switch {
	case errors.Is(err, ErrListingRefused):
		return "refused_by_warehouse_or_filter"
	case errors.Is(err, ErrListingAgentFailed):
		return "agent_failed_to_run"
	case errors.Is(err, ErrListingNoResult):
		return "agent_returned_no_result"
	default:
		return "unknown"
	}
}

// errLiveListing is the sentinel a negative-cached entry holds in place of the
// driver's error. The cache only needs to know THAT the listing failed; keeping
// the real error would retain a possible connection string for the life of the
// process, since entries expire rather than being deleted.
var errLiveListing = errors.New("live warehouse table listing failed")

// ListCachedTables returns one entry per qualified table (the exact form is
// provider-dependent: e.g. "<dataset>.<table>" for BigQuery, "<schema>.<table>"
// for Postgres / Snowflake / Databricks, "dbo.orders" for MSSQL). Backs a
// table-picker UI so the user chooses from real names rather than typing them
// into a free-form input.
//
// GET /api/v1/projects/{id}/schema-cache/tables?warehouse_id=<id>&source=<index|warehouse>
//
//   - source=index (default): the distinct cached schema_key values the agent
//     has stored for the datasource, falling back to a live names-only
//     enumeration when the cache is empty (i.e. before the first index). When
//     the schema cache repository isn't wired, or no rows exist and no live
//     listing is available, returns an empty list — the UI's empty-state
//     render is fine.
//   - source=warehouse: always the live enumeration, so the caller sees the
//     warehouse's whole catalogue regardless of what is INDEXED (filters that
//     also run on the live listing still apply). A failure here is reported
//     (503, with a generic message — see liveListingFailedMsg) rather than
//     degraded to the indexed set: serving the scoped index in its place is
//     exactly the one-way door this parameter exists to open. A dataset the
//     enumeration could not read is named in unlisted_datasets, so a partial
//     catalogue is not served as a complete one.
func (h *SchemaIndexHandler) ListCachedTables(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	type response struct {
		Tables []string `json:"tables"`
		// UnlistedDatasets names the datasets a source=warehouse enumeration
		// could not read. Omitted when the catalogue is complete, and for the
		// index source (which answers from the cache and enumerates nothing).
		// A caller choosing which tables to index has to be able to tell "this
		// dataset has no tables" from "we could not read this dataset".
		UnlistedDatasets []string `json:"unlisted_datasets,omitempty"`
	}
	// Reject an unrecognised source rather than silently treating it as the
	// default: a caller that asked for the warehouse catalogue and quietly got
	// the indexed one has no way to tell.
	// A duplicated source is refused rather than resolved to the first value.
	// Unlike a malformed escape (a broken client, which Get's usual behaviour
	// handles), both values here are well formed and the caller has asked for
	// two different catalogues — picking one silently is the substitution this
	// parameter exists to prevent.
	if vals := r.URL.Query()["source"]; len(vals) > 1 {
		writeError(w, http.StatusBadRequest, "source must be given at most once")
		return
	}
	source := r.URL.Query().Get("source")
	switch source {
	case "", tableSourceIndex, tableSourceWarehouse:
	default:
		writeError(w, http.StatusBadRequest, "source must be "+tableSourceIndex+" or "+tableSourceWarehouse)
		return
	}
	wantWarehouse := source == tableSourceWarehouse
	// source=warehouse never reads the schema cache, so a build without the
	// cache repo wired can still serve it.
	if h.cacheRepo == nil && !wantWarehouse {
		writeJSON(w, http.StatusOK, response{Tables: []string{}})
		return
	}
	p, err := h.projects.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	// Resolve which datasource's tables to list. Empty ?warehouse_id= means the
	// project's primary — the legacy single-warehouse behaviour and the scope
	// page's default. An explicit id must name a real warehouse of THIS project,
	// so a bad/foreign id can't spawn a live agent listing against an arbitrary
	// datasource. All warehouses share the project_schema_cache keyed by warehouse
	// id, so the picker can offer any datasource's tables, each scoped to its own
	// datasource (the enforcement filter is per-warehouse too).
	whID := r.URL.Query().Get("warehouse_id")
	var wh models.WarehouseConfig
	if whID == "" {
		// PrimaryWarehouse().ID matches the id the shipped single-warehouse path
		// used (and normalises a legacy default to "default"), so the empty case is
		// unchanged. A project with no warehouse yields a zero config + empty id;
		// the live-fallback guard below skips the doomed listing.
		wh = p.PrimaryWarehouse()
		whID = wh.ID
	} else {
		var ok bool
		if wh, ok = p.WarehouseByID(whID); !ok {
			writeError(w, http.StatusNotFound, "warehouse not found on project")
			return
		}
	}
	var tables []string
	var unlisted []string
	if !wantWarehouse {
		if tables, err = h.cacheRepo.ListTables(r.Context(), id, whID); err != nil {
			writeError(w, http.StatusInternalServerError, "list cached tables: "+err.Error())
			return
		}
	}
	// Enumerate the warehouse's table names live (cheap — names only, via the
	// agent's --list-tables mode). Always for source=warehouse; for the default
	// source only when the schema cache has nothing, which is the pre-first-index
	// state a table picker needs populating in so the operator can restrict the
	// table set BEFORE paying to index it.
	//
	// Skipped entirely for a project with no datasource configured — a blank
	// project would otherwise spawn a doomed agent run on every poll, and an
	// empty list is the honest answer when there is no warehouse to enumerate.
	needLive := (wantWarehouse || len(tables) == 0) && len(p.EffectiveWarehouses()) > 0
	if needLive && h.lister == nil && wantWarehouse {
		// No agent runner on this build, so there is no live enumeration to run
		// at all. (The default source just degrades to the cache below, as it
		// always has.) Saying so beats answering with a list we did not produce.
		writeError(w, http.StatusServiceUnavailable, "live warehouse table listing is not available on this deployment")
		return
	}
	if needLive && h.lister != nil {
		live, lerr := h.liveTables(r.Context(), id, whID, wh)
		switch {
		case lerr != nil && wantWarehouse:
			// Reporting the failure is the point: answering with the indexed set
			// would, on a project whose index is narrowed, hand back the current
			// selection and silently make widening it impossible.
			writeError(w, http.StatusServiceUnavailable, liveListingFailedMsg)
			return
		case lerr != nil:
			// Default source: keep degrading to the empty list (the picker's
			// empty state) rather than erroring the page.
		default:
			tables = live.Tables
			// Carried through only for source=warehouse: the default source's
			// contract is "what is indexed", and it reaches the live listing
			// only as a pre-index courtesy, so a partial result there is not
			// something its callers are shaped to read.
			if wantWarehouse && !live.Complete {
				unlisted = live.UnlistedDatasets
			}
		}
	}
	if tables == nil {
		tables = []string{}
	}
	writeJSON(w, http.StatusOK, response{Tables: tables, UnlistedDatasets: unlisted})
}

// SchemaIndexLogLine is one line the dashboard tail renders.
type SchemaIndexLogLine struct {
	RunID     string    `json:"run_id"`
	Line      string    `json:"line"`
	CreatedAt time.Time `json:"created_at"`
}

// ListLogs returns recent agent-subprocess log lines for a project,
// optionally since an RFC 3339 cursor so the dashboard's polling view
// only receives new lines.
//
// GET /api/v1/projects/{id}/schema-index/logs?since=<rfc3339>&limit=<n>
//
// When the log repository isn't wired (community smoke builds), returns
// an empty list instead of 404 — the UI's "empty tail" state is a
// perfectly fine no-op render.
func (h *SchemaIndexHandler) ListLogs(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}
	if h.logs == nil {
		writeJSON(w, http.StatusOK, []SchemaIndexLogLine{})
		return
	}

	var since time.Time
	if s := r.URL.Query().Get("since"); s != "" {
		parsed, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			parsed, err = time.Parse(time.RFC3339, s)
		}
		if err != nil {
			writeError(w, http.StatusBadRequest, "since must be RFC 3339: "+err.Error())
			return
		}
		since = parsed
	}

	limit := 200
	if l := r.URL.Query().Get("limit"); l != "" {
		if n, err := strconv.Atoi(l); err == nil && n > 0 {
			limit = n
		}
	}

	rows, err := h.logs.List(r.Context(), id, since, limit)
	if err != nil {
		apilog.WithError(err).Warn("schema-index logs: list failed")
		writeError(w, http.StatusInternalServerError, "failed to list logs")
		return
	}
	out := make([]SchemaIndexLogLine, len(rows))
	for i, r := range rows {
		out[i] = SchemaIndexLogLine{RunID: r.RunID, Line: r.Line, CreatedAt: r.CreatedAt}
	}
	writeJSON(w, http.StatusOK, out)
}
