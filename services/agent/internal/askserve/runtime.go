package askserve

import (
	"context"
	"fmt"
	"sync"
	"time"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

// defaultMaxWarmDatasources bounds how many warehouse connections one project
// keeps warm at once (Risk R3 — a project with many datasources must not pin N
// live connections indefinitely). A turn spans at most a handful of datasources
// and per-project turn concurrency is small, so this is generous; the LRU only
// bites for pathological projects. Evicted connections are rebuilt on next use.
const defaultMaxWarmDatasources = 8

// ProjectRuntime is the per-project hand-off the dependency builder returns. It
// holds the datasource-agnostic pieces (the reasoning LLM, the insights search,
// the cross-datasource schema knowledge, and the datasource descriptors) plus a
// lazy, LRU-bounded cache of per-datasource warehouse connections. One runtime
// is shared across concurrent turns for the project; the connection cache is
// mutex-guarded and single-flights builds, exactly like the project pool one
// level up.
type ProjectRuntime struct {
	// AIClient drives the reasoning LLM (multi-turn CreateMessage), shared
	// across every datasource in the project.
	AIClient *ai.Client
	// Model is the project's configured model id (for the transcript record).
	Model string
	// RouterClient drives the datasource router — its own layer
	// (llmlayer.LayerAskRouter), because picking a datasource is a small,
	// mechanical decision a cheap model makes well. Nil ⇒ the router uses
	// AIClient, which is today's behaviour.
	RouterClient *ai.Client
	// RouterOutputCap is that layer's resolved output ceiling. The router's
	// own reservation is small and fixed, but "small" is relative to the
	// model: a layer pointed at one that accepts less rejects the call, and
	// a failed route silently costs the turn its datasource decision. 0 ⇒ no
	// known ceiling, so the reservation stands.
	RouterOutputCap int
	// RouterThinks says the router layer's model thinks before it answers
	// (ai.LayerLLM.Thinks), so its reservation gets
	// llmlayer.ThinkingHeadroom on top. Read only when RouterClient is set;
	// otherwise the router runs on the answer client and Thinks applies.
	RouterThinks bool
	// OutputCap bounds one assistant message, from the `ask` layer's resolved
	// budget. 0 ⇒ the package default. It replaced a hardcoded 4096, which
	// silently truncated a model whose real cap was lower and wasted headroom
	// on one whose cap was higher.
	OutputCap int
	// Thinks says the `ask` layer's model thinks before it answers, so one
	// step gets llmlayer.ThinkingHeadroom on top of the default (see
	// stepOutputCap).
	Thinks bool
	// InsightsProvider serves search_insights (semantic search over the
	// project's discovered insights). Project-level and datasource-agnostic.
	// May be nil when the project has no embedder / vector store.
	InsightsProvider ai.InsightsProvider

	// KnowledgeProvider serves search_knowledge (semantic search over the
	// project's knowledge base — uploaded documents + operator notes). Nil when
	// no knowledge provider is registered (community build) or wired, in which
	// case the tool is not offered.
	KnowledgeProvider KnowledgeProvider

	// MutationTools are the write actions the loop may offer (e.g. save_note),
	// supplied by the agentserver from the go-common askmutation registry. Empty
	// on a community build (no plugin registers any), so no write tool is offered
	// and the loop stays read-only. Offered only on the native tool-calling path.
	MutationTools []MutationTool

	// ImagesSupported says the ask layer's model can be shown images on a tool
	// result (llm.SupportsImages). Read tools are told, and images are passed
	// on only when it is true.
	ImagesSupported bool

	// Schema serves lookup_schema (per datasource) and search_tables (across
	// all datasources). Built eagerly from every datasource's cached schema —
	// it needs no warehouse connection. May be nil when nothing is indexed.
	Schema *SchemaRouter

	// Datasources describes each of the project's warehouses for the prompt +
	// routing, primary first. Never empty for a runnable project.
	Datasources []DatasourceInfo
	// PrimaryID is the datasource a query targets when it names none.
	PrimaryID string

	// BusinessSummary is the project's LLM-authored "what this business does"
	// summary (distilled from the knowledge sources). Rendered compactly into the
	// system prompt as the primary "what is this project" anchor. Empty when the
	// project has no summary yet. (The domain-pack base-context template is NOT
	// injected here: it carries {{PROFILE}}/{{DIALECT}}/… tokens that only the
	// discovery orchestrator renders — a live warehouse provider is required — so
	// injecting it raw would leak unresolved placeholders. BusinessSummary is the
	// already-rendered project-context summary, plus the card carries structure.)
	BusinessSummary string

	// build lazily constructs a datasource's execution context (open + validate
	// read-only + wire the executor).
	build   WarehouseBuilder
	maxWarm int

	// onUse is called when a turn takes this runtime; see noteUse.
	onUse func(ctx context.Context)

	mu   sync.Mutex
	warm map[string]*connEntry

	// sharedClosers release project-level resources (schema retriever handle,
	// etc.). Per-datasource connections are closed via their own entries.
	sharedClosers []func() error
}

// connEntry is one warm datasource connection in the runtime's cache. It mirrors
// the project pool's poolEntry: a ready channel single-flights the build, a
// reference count keeps an in-flight query from being evicted, and lastUsed
// drives LRU eviction.
type connEntry struct {
	id       string
	ready    chan struct{} // closed when the build completes
	conn     *WarehouseConn
	err      error
	inUse    int
	lastUsed time.Time
}

// ProjectRuntimeOptions assembles a ProjectRuntime. The agentserver package
// owns provider/secret wiring and builds this; askserve consumes it.
type ProjectRuntimeOptions struct {
	AIClient          *ai.Client
	Model             string
	RouterClient      *ai.Client
	RouterOutputCap   int
	RouterThinks      bool
	OutputCap         int
	Thinks            bool
	InsightsProvider  ai.InsightsProvider
	KnowledgeProvider KnowledgeProvider
	MutationTools     []MutationTool
	ImagesSupported   bool
	Schema            *SchemaRouter
	Datasources       []DatasourceInfo
	PrimaryID         string
	BusinessSummary   string
	Build             WarehouseBuilder
	// MaxWarmDatasources bounds warm connections per project (0 → default).
	MaxWarmDatasources int
	SharedClosers      []func() error

	// OnUse is called at the start of every turn that takes this runtime,
	// warm or cold. Optional, and the caller decides what "use" means — this
	// package only knows when one happens.
	//
	// It exists because a runtime's lifetime is not a proxy for how recently
	// a project was used: the pool rebuilds an entry only after it has gone
	// quiet for the whole idle TTL, so a project queried steadily keeps the
	// same runtime for as long as it stays busy. Anything that has to know a
	// project is still in use therefore cannot hang off the build.
	OnUse func(ctx context.Context)
}

// noteUse reports that a turn is about to use this runtime. Nil-safe in both
// directions: a runtime built without an OnUse, and a nil runtime, are both
// no-ops rather than a panic on a path that only exists to record something.
func (r *ProjectRuntime) noteUse(ctx context.Context) {
	if r == nil || r.onUse == nil {
		return
	}
	r.onUse(ctx)
}

// NewProjectRuntime builds a ProjectRuntime from its options.
func NewProjectRuntime(opts ProjectRuntimeOptions) *ProjectRuntime {
	maxWarm := opts.MaxWarmDatasources
	if maxWarm <= 0 {
		maxWarm = defaultMaxWarmDatasources
	}
	return &ProjectRuntime{
		AIClient:          opts.AIClient,
		Model:             opts.Model,
		RouterClient:      opts.RouterClient,
		RouterOutputCap:   opts.RouterOutputCap,
		RouterThinks:      opts.RouterThinks,
		OutputCap:         opts.OutputCap,
		Thinks:            opts.Thinks,
		InsightsProvider:  opts.InsightsProvider,
		KnowledgeProvider: opts.KnowledgeProvider,
		MutationTools:     opts.MutationTools,
		ImagesSupported:   opts.ImagesSupported,
		Schema:            opts.Schema,
		Datasources:       opts.Datasources,
		PrimaryID:         opts.PrimaryID,
		BusinessSummary:   opts.BusinessSummary,
		build:             opts.Build,
		maxWarm:           maxWarm,
		onUse:             opts.OnUse,
		warm:              make(map[string]*connEntry),
		sharedClosers:     opts.SharedClosers,
	}
}

// datasource returns the descriptor for id, or false when id is not a
// configured datasource of this project.
func (r *ProjectRuntime) datasource(id string) (DatasourceInfo, bool) {
	for _, d := range r.Datasources {
		if d.ID == id {
			return d, true
		}
	}
	return DatasourceInfo{}, false
}

// mutationTool returns the registered mutation tool with the given wire name, or
// false when no mutation tool by that name is offered.
func (r *ProjectRuntime) mutationTool(name string) (MutationTool, bool) {
	// A mutation tool that shadows a built-in name is ignored, so a built-in
	// call is never dispatched to a mutation executor.
	if reservedToolName(name) {
		return MutationTool{}, false
	}
	for _, t := range r.MutationTools {
		if t.Name == name {
			return t, true
		}
	}
	return MutationTool{}, false
}

// acquireConn returns the datasource's execution context, building it lazily on
// first use (and rebuilding it if it was evicted), plus a release the caller
// MUST invoke when it is done using the connection for this hop. The connection
// is reference-counted for the release window so an LRU eviction never closes a
// connection with a query in flight. Concurrent callers for the same datasource
// share one build and one connection.
func (r *ProjectRuntime) acquireConn(ctx context.Context, id string) (*WarehouseConn, func(), error) {
	if r.build == nil {
		return nil, nil, fmt.Errorf("datasource %q: no warehouse builder configured", id)
	}

	r.mu.Lock()
	e, ok := r.warm[id]
	if !ok {
		// Reserve the entry (inUse=1) before releasing the lock so a concurrent
		// acquire's capacity eviction can't drop and close this connection during
		// the build window — evictForCapacityLocked skips in-use entries. Without
		// this, a first touch of another datasource that trips the warm cap could
		// evict this just-built entry between its ready-close and the refcount
		// bump, handing this caller a closed connection.
		e = &connEntry{id: id, ready: make(chan struct{}), lastUsed: time.Now(), inUse: 1}
		r.warm[id] = e
		r.evictForCapacityLocked(id)
		r.mu.Unlock()
		// Build asynchronously so the select below can race the connect against
		// ctx.Done(): buildConn runs the connect under context.WithoutCancel (so a
		// shared conn survives one hop's cancellation), which means a cold connect
		// would otherwise block this caller past its turn/query timeout on first
		// touch. On cancel the caller returns promptly; the entry (inUse held at 1
		// until then) stays warm for reuse or eventual eviction — no leak.
		go r.buildConn(ctx, e)
	} else {
		// Existing entry: reserve under the same lock we read it on so it can't be
		// evicted between the read and the refcount bump.
		e.inUse++
		e.lastUsed = time.Now()
		r.mu.Unlock()
	}

	select {
	case <-e.ready:
	case <-ctx.Done():
		r.releaseConn(id)
		return nil, nil, ctx.Err()
	}

	if e.err != nil {
		r.mu.Lock()
		e.inUse--
		// Drop a failed entry so the next hop retries the build instead of
		// inheriting the cached error for the rest of the turn.
		if cur, ok := r.warm[id]; ok && cur == e && e.inUse == 0 {
			delete(r.warm, id)
		}
		r.mu.Unlock()
		return nil, nil, e.err
	}

	return e.conn, func() { r.releaseConn(id) }, nil
}

// buildConn runs the datasource builder under a detached context so one hop's
// cancellation can't poison a connection shared across concurrent turns.
func (r *ProjectRuntime) buildConn(ctx context.Context, e *connEntry) {
	conn, err := r.build(context.WithoutCancel(ctx), e.id)
	e.conn, e.err = conn, err
	close(e.ready)
	if err != nil {
		applog.WithError(err).WithField("datasource_id", e.id).Warn("ask-serve: datasource connection build failed")
	}
}

func (r *ProjectRuntime) releaseConn(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e, ok := r.warm[id]; ok {
		if e.inUse > 0 {
			e.inUse--
		}
		e.lastUsed = time.Now()
	}
	// The warm cap can be temporarily exceeded when more than maxWarm datasources
	// are acquired concurrently — eviction skips in-use entries, so the map grows
	// past the cap and nothing trims it once the queries finish. Now that this one
	// is idle again, reclaim any idle LRU entries back down to the cap.
	r.evictForCapacityLocked("")
}

// evictForCapacityLocked drops least-recently-used idle connections until the
// cache is at or under capacity (or nothing idle remains to evict). Caller holds
// r.mu. The named entry (keep) is exempt — used by acquireConn to protect the
// entry it is about to build.
func (r *ProjectRuntime) evictForCapacityLocked(keep string) {
	if r.maxWarm <= 0 {
		return
	}
	for len(r.warm) > r.maxWarm {
		var lru *connEntry
		for id, e := range r.warm {
			if id == keep || e.inUse > 0 {
				continue
			}
			select {
			case <-e.ready: // only evict fully-built entries
			default:
				continue
			}
			if lru == nil || e.lastUsed.Before(lru.lastUsed) {
				lru = e
			}
		}
		if lru == nil {
			return // nothing idle left to evict; cap stays temporarily exceeded
		}
		delete(r.warm, lru.id)
		go closeConn(lru.conn)
	}
}

// Close releases every warm datasource connection and the project-level
// shared resources. Called by the pool on eviction / shutdown.
func (r *ProjectRuntime) Close() {
	r.mu.Lock()
	entries := r.warm
	r.warm = make(map[string]*connEntry)
	r.mu.Unlock()
	for _, e := range entries {
		select {
		case <-e.ready:
			closeConn(e.conn)
		default:
			// Build still in flight. buildConn runs under context.WithoutCancel,
			// so it will finish and produce a live connection after we've cleared
			// r.warm — which nothing else would then close. Wait for it on a
			// detached goroutine and close it so the connection can't leak past
			// shutdown. (Only reachable from closeAll's shutdown sweep; capacity/
			// idle eviction never closes a runtime with an in-flight build, since
			// its turn still holds a pool reference.)
			go func(e *connEntry) {
				<-e.ready
				closeConn(e.conn)
			}(e)
		}
	}
	for _, c := range r.sharedClosers {
		if c != nil {
			_ = c()
		}
	}
}

func closeConn(conn *WarehouseConn) {
	if conn == nil {
		return
	}
	for _, c := range conn.Closers {
		if c != nil {
			_ = c()
		}
	}
}

// router returns the client the datasource router's call goes through: the
// ask_router layer's own client when the project configured one, else the
// answer client.
func (r *ProjectRuntime) router() *ai.Client {
	if r != nil && r.RouterClient != nil {
		return r.RouterClient
	}
	if r == nil {
		return nil
	}
	return r.AIClient
}

// routerThinks reports whether the model behind router() thinks before it
// answers.
func (r *ProjectRuntime) routerThinks() bool {
	if r == nil {
		return false
	}
	if r.RouterClient != nil {
		return r.RouterThinks
	}
	return r.Thinks
}

// stepOutputCap bounds ONE assistant message.
//
// The ask layer's resolved cap only ever LOWERS the step budget. The
// resolved cap is the model's whole output ceiling, and for a model with no
// catalogued ceiling that is the global fallback — 64K — which is not a
// sane reservation for one step of a multi-step loop: it replaces a 4,096
// request with an oversized one on every step and pushes turns that used to
// fit into overflow retries. What the layer's cap is good for is the
// opposite case, a model that accepts LESS than the default and would
// reject it.
//
// A model that thinks bills its thinking inside the same budget, so it gets
// llmlayer.ThinkingHeadroom on top of the default: on 4,096 alone, Gemini 4
// Neon (which cannot switch thinking off) was cut off on about a fifth of its
// Ask steps, and one turn spent all its steps retrying cut-off answers.
func (r *ProjectRuntime) stepOutputCap() int {
	step := defaultStepOutputTokens
	if r != nil && r.Thinks {
		step += llmlayer.ThinkingHeadroom
	}
	if r != nil && r.OutputCap > 0 && r.OutputCap < step {
		return r.OutputCap
	}
	return step
}
