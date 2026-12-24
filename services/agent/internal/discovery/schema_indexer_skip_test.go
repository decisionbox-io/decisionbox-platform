package discovery

import (
	"context"
	"errors"
	"testing"

	pb "github.com/qdrant/go-client/qdrant"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery/blurb"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

// fakeQdrant implements schema_retrieve.Client. Only the point count matters
// here; everything else records that it was reached, so a test can assert that
// a reused index did not touch the vector store at all.
type fakeQdrant struct {
	points   uint64
	upserts  int
	deletes  int
	creates  int
	existing bool
}

func (f *fakeQdrant) CollectionExists(context.Context, string) (bool, error) { return f.existing, nil }
func (f *fakeQdrant) GetCollectionInfo(context.Context, string) (*pb.CollectionInfo, error) {
	return &pb.CollectionInfo{Config: &pb.CollectionConfig{Params: &pb.CollectionParams{
		VectorsConfig: pb.NewVectorsConfig(&pb.VectorParams{Size: 3, Distance: pb.Distance_Cosine}),
	}}}, nil
}
func (f *fakeQdrant) CreateCollection(_ context.Context, req *pb.CreateCollection) error {
	f.creates++
	f.existing = true
	return nil
}
func (f *fakeQdrant) DeleteCollection(context.Context, string) error { return nil }
func (f *fakeQdrant) Upsert(context.Context, *pb.UpsertPoints) (*pb.UpdateResult, error) {
	f.upserts++
	return &pb.UpdateResult{}, nil
}
func (f *fakeQdrant) Delete(context.Context, *pb.DeletePoints) (*pb.UpdateResult, error) {
	f.deletes++
	return &pb.UpdateResult{}, nil
}
func (f *fakeQdrant) Count(context.Context, *pb.CountPoints) (uint64, error) { return f.points, nil }
func (f *fakeQdrant) Query(context.Context, *pb.QueryPoints) ([]*pb.ScoredPoint, error) {
	return nil, nil
}
func (f *fakeQdrant) HealthCheck(context.Context) (*pb.HealthCheckReply, error) {
	return &pb.HealthCheckReply{}, nil
}
func (f *fakeQdrant) Close() error { return nil }

// refusingLLM fails the test if it is asked for anything.
//
// The blurb generator itself is a REAL one, built over this: a run that reuses
// its index still has to satisfy the same collaborator contract as any other,
// because whether it will reuse anything is not known when the contract is
// checked. So the refusal belongs one layer down, at the model call — which is
// also where the money is, and the thing "this run made no LLM call" actually
// means.
type refusingLLM struct{ t *testing.T }

func (l *refusingLLM) Chat(context.Context, gollm.ChatRequest) (*gollm.ChatResponse, error) {
	l.t.Error("a reused index must not call the description model")
	return &gollm.ChatResponse{Content: "unreachable"}, nil
}
func (l *refusingLLM) Validate(context.Context) error { return nil }

// refusingBlurber builds a real generator over a model that must not be called.
func refusingBlurber(t *testing.T) *blurb.Generator {
	t.Helper()
	gen, err := blurb.New(blurb.Config{LLM: &refusingLLM{t: t}, Model: "test/refusing"})
	if err != nil {
		t.Fatalf("blurb.New: %v", err)
	}
	return gen
}

// refusingSource fails the test if it is asked to re-read the warehouse. The
// descriptions are the expensive part of a rebuild, so "this run made no LLM
// call" is asserted by making the call impossible rather than by counting.
type refusingSource struct {
	t      *testing.T
	called bool
}

func (s *refusingSource) DiscoverSchemas(context.Context) (map[string]models.TableSchema, error) {
	s.called = true
	s.t.Error("a reused index must not re-read the warehouse")
	return nil, nil
}

// refusingEmbedder fails the test if it is asked to embed anything.
type refusingEmbedder struct {
	t     *testing.T
	model string
}

func (e *refusingEmbedder) Embed(_ context.Context, texts []string) ([][]float64, error) {
	e.t.Errorf("a reused index must not embed anything; asked for %d texts", len(texts))
	return nil, nil
}
func (e *refusingEmbedder) Dimensions() int   { return 3 }
func (e *refusingEmbedder) ModelName() string { return e.model }

// stubFingerprinter returns a fixed structure.
type stubFingerprinter struct {
	read  StructureRead
	err   error
	calls int
}

func (f *stubFingerprinter) ReadStructure(context.Context) (StructureRead, error) {
	f.calls++
	return f.read, f.err
}

// stubFingerprints is an in-memory FingerprintStore.
type stubFingerprints struct {
	entry     *models.SchemaFingerprintEntry
	findErr   error
	saved     []*models.SchemaFingerprintEntry
	validated int
}

func (s *stubFingerprints) Find(context.Context, string, string, string) (*models.SchemaFingerprintEntry, error) {
	if s.findErr != nil {
		return nil, s.findErr
	}
	return s.entry, nil
}
func (s *stubFingerprints) Save(_ context.Context, e *models.SchemaFingerprintEntry) error {
	s.saved = append(s.saved, e)
	return nil
}
func (s *stubFingerprints) Validate(context.Context, string, string, string, string) error {
	s.validated++
	return nil
}

// stubChanges records appended change records.
type stubChanges struct{ records []*models.SchemaChangeRecord }

func (s *stubChanges) Record(_ context.Context, r *models.SchemaChangeRecord) error {
	s.records = append(s.records, r)
	return nil
}

// indexedStructure is the structure both the stored record and the live read
// describe when nothing has changed.
func indexedStructure() StructureRead {
	return StructureRead{
		Source: FingerprintSourceBulk,
		Tables: []TableStructure{
			tbl("sales.orders", col("id", "INT64"), col("total", "FLOAT64")),
			tbl("sales.items", col("sku", "STRING")),
		},
	}
}

// storedFor records a structure as a completed index would have.
func storedFor(read StructureRead, blurbModel, embedModel string) *models.SchemaFingerprintEntry {
	fp := read.Fingerprint()
	return &models.SchemaFingerprintEntry{
		ProjectID: "p1", WarehouseID: "wh_a", WarehouseHash: "cfg1",
		OverallHash: fp.Overall, TableHashes: fp.Tables, Source: fp.Source,
		BlurbModel: blurbModel, EmbeddingModel: embedModel,
	}
}

// skipHarness builds an indexer whose datasource is indexed, cached and
// unchanged. Each test breaks one thing.
type skipHarness struct {
	indexer       *SchemaIndexer
	qdrant        *fakeQdrant
	cache         *stubCache
	fingerprints  *stubFingerprints
	changes       *stubChanges
	fingerprinter *stubFingerprinter
	source        *refusingSource
}

func newSkipHarness(t *testing.T) *skipHarness {
	t.Helper()
	read := indexedStructure()
	q := &fakeQdrant{points: 2, existing: true}
	cache := &stubCache{hit: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
	}}
	fp := &stubFingerprints{entry: storedFor(read, "anthropic/haiku", "openai/embed")}
	ch := &stubChanges{}
	src := &refusingSource{t: t}
	fpr := &stubFingerprinter{read: read}

	return &skipHarness{
		qdrant: q, cache: cache, fingerprints: fp, changes: ch,
		fingerprinter: fpr, source: src,
		indexer: &SchemaIndexer{
			Discovery:     src,
			Blurber:       refusingBlurber(t),
			Embedder:      &refusingEmbedder{t: t, model: "openai/embed"},
			Retriever:     schema_retrieve.NewWithClient(q),
			Cache:         cache,
			Fingerprinter: fpr,
			Fingerprints:  fp,
			Changes:       ch,
			WarehouseHash: "cfg1",
			WarehouseID:   "wh_a",
		},
	}
}

func (h *skipHarness) build(t *testing.T) (*Stats, error) {
	t.Helper()
	return h.indexer.BuildIndex(context.Background(), IndexOptions{
		ProjectID: "p1", RunID: "run-2", BlurbModelLabel: "anthropic/haiku",
	})
}

// ---------------------------------------------------------------------------
// The skip
// ---------------------------------------------------------------------------

// Re-index with nothing changed makes no LLM call and no embedding call, keeps
// the existing points, and finishes reporting what it did. Asserted by making
// the description and embedding calls FAIL the test rather than by counting
// them, so a future change that quietly reintroduces either cannot pass.
func TestBuildIndex_ReusesAnUnchangedIndex(t *testing.T) {
	h := newSkipHarness(t)

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Outcome != models.SchemaIndexOutcomeReused {
		t.Fatalf("outcome = %q, want %q", stats.Outcome, models.SchemaIndexOutcomeReused)
	}
	if stats.Reason != ReasonUnchanged {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonUnchanged)
	}
	if stats.Blurbs != 0 || stats.BlurbTokensIn != 0 || stats.BlurbTokensOut != 0 {
		t.Errorf("a reused index must have generated nothing: %+v", stats)
	}
	// The kept points are reported as the objects indexed: they ARE indexed,
	// this run simply did not put them there.
	if stats.Tables != 2 {
		t.Errorf("objects indexed = %d, want the 2 points it kept", stats.Tables)
	}
	// Nothing in the vector store was touched. This is the "keeps the existing
	// points" assertion: not that they survived a delete, but that no delete
	// was issued.
	if h.qdrant.deletes != 0 || h.qdrant.upserts != 0 || h.qdrant.creates != 0 {
		t.Errorf("a reused index must not touch the vector store: %d deletes, %d upserts, %d creates",
			h.qdrant.deletes, h.qdrant.upserts, h.qdrant.creates)
	}
	// The run used the cached schemas, so its retention runs from now.
	if len(h.cache.touches()) != 1 {
		t.Errorf("a reused index is a USE of the cache, so it must slide the retention: %d touches", len(h.cache.touches()))
	}
	// And the structure is recorded as confirmed, not re-recorded.
	if h.fingerprints.validated != 1 {
		t.Errorf("validated %d times, want 1", h.fingerprints.validated)
	}
	if len(h.fingerprints.saved) != 0 {
		t.Error("a reused index must not rewrite the recorded structure: nothing was re-read")
	}
	if len(h.changes.records) != 0 {
		t.Error("nothing changed, so nothing to record")
	}
	if stats.PhaseDurations[models.SchemaIndexPhaseStructureFingerprint] == 0 {
		t.Error("the structural read's cost must be reported, so it can be weighed against the rebuild it avoided")
	}
}

// ---------------------------------------------------------------------------
// The four ways the index can be wrong while the structure is right
// ---------------------------------------------------------------------------

// Each of these must perform the FULL rebuild even though the fingerprint
// matches. One test each, as the acceptance asks.
func TestBuildIndex_RebuildsDespiteAMatchingFingerprint(t *testing.T) {
	cases := []struct {
		name   string
		break_ func(*skipHarness)
		reason string
	}{
		{"the description model changed", func(h *skipHarness) {
			h.fingerprints.entry.BlurbModel = "anthropic/opus"
		}, ReasonBlurbModelChanged},
		{"the embedding model changed", func(h *skipHarness) {
			h.fingerprints.entry.EmbeddingModel = "voyage/voyage-3"
		}, ReasonEmbeddingModelChanged},
		{"the datasource has no points", func(h *skipHarness) {
			h.qdrant.points = 0
		}, ReasonNoPoints},
		{"the cache is missing a row", func(h *skipHarness) {
			h.cache.cachedKeysSet = true
			h.cache.cachedKeys = map[string]struct{}{"sales.orders": {}}
		}, ReasonCacheIncomplete},
		{"force", func(h *skipHarness) {
			h.indexer.Force = true
		}, ReasonForced},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newSkipHarness(t)
			// The rebuild path WILL re-read the warehouse and embed, so swap
			// the refusing collaborators for working ones.
			src := &stubSchemaSource{result: map[string]models.TableSchema{
				"sales.orders": {TableName: "sales.orders", Columns: []models.ColumnInfo{{Name: "id", Type: "INT64"}}},
			}}
			h.indexer.Discovery = src
			h.indexer.Blurber = workingBlurber(t)
			h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}
			c.break_(h)

			stats, err := h.build(t)
			if err != nil {
				t.Fatalf("BuildIndex: %v", err)
			}
			if src.calls() == 0 {
				t.Fatalf("%s must re-read the warehouse; it did not", c.name)
			}
			if stats.Outcome != models.SchemaIndexOutcomeRebuilt {
				t.Fatalf("outcome = %q, want %q", stats.Outcome, models.SchemaIndexOutcomeRebuilt)
			}
			if stats.Reason != c.reason {
				t.Fatalf("reason = %q, want %q", stats.Reason, c.reason)
			}
			if h.qdrant.upserts == 0 {
				t.Error("the rebuild must write the points")
			}
		})
	}
}

// force must not even read the structure: the operator has said to rebuild
// regardless, so the read could only produce a comparison nobody asked for —
// and on a source without the bulk capability that read is a walk over every
// table.
func TestBuildIndex_ForceSkipsTheStructuralRead(t *testing.T) {
	h := newSkipHarness(t)
	h.indexer.Force = true
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if h.fingerprinter.calls != 0 {
		t.Fatalf("force read the structure %d times, want 0", h.fingerprinter.calls)
	}
}

// A datasource with no recorded structure neither skips nor fails the cache
// check — the two need the same record, so a datasource indexed before any of
// this existed cannot fall into a rebuild loop over a comparison that was never
// possible.
func TestBuildIndex_NoRecordedStructureRebuildsWithoutComplaining(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.entry = nil
	h.cache.cachedKeysSet = true
	h.cache.cachedKeys = nil // and no cache either
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Reason != ReasonNoBaseline {
		t.Fatalf("reason = %q, want %q — not a cache complaint", stats.Reason, ReasonNoBaseline)
	}
	if len(h.changes.records) != 0 {
		t.Error("there was nothing to compare against, so there is no change to record")
	}
	if len(h.fingerprints.saved) != 1 {
		t.Fatalf("a successful rebuild must record what it built from: %d saves", len(h.fingerprints.saved))
	}
}

// The rebuild path must NOT answer from the schema cache. The cache may only
// stand in for a fresh read when something has established the structure has
// not moved — and when something has, the run skips instead.
func TestBuildIndex_RebuildDoesNotAnswerFromTheCache(t *testing.T) {
	h := newSkipHarness(t)
	// A structure that moved, so the run rebuilds...
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "STRING")),
	}}
	// ...while the cache still holds a populated hit that the old behaviour
	// would have answered from.
	src := &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Discovery = src
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if src.calls() != 1 {
		t.Fatalf("the rebuild must re-read the warehouse rather than answer from the cache: %d discovery calls", src.calls())
	}
}

// A catalog-shaped source reuses its index the same way, and its structural
// comparison costs no traffic at all — the catalog it compares IS the read the
// run was going to make.
func TestBuildIndex_ReusesAnUnchangedCatalog(t *testing.T) {
	items := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users"},
		{Ref: "country", Kind: gowarehouse.ItemKindDimension, Text: "Country"},
	}
	fp := FingerprintCatalog(items)
	cat := &stubCatalog{items: items}
	q := &fakeQdrant{points: 2, existing: true}
	cache := &catalogPresentCache{}
	fps := &stubFingerprints{entry: &models.SchemaFingerprintEntry{
		ProjectID: "p1", WarehouseID: "wh_cat", WarehouseHash: "cfg1",
		OverallHash: fp.Overall, TableHashes: fp.Tables, Source: fp.Source,
		BlurbModel: "anthropic/haiku", EmbeddingModel: "openai/embed",
	}}

	si := &SchemaIndexer{
		Catalog:       cat,
		Embedder:      &refusingEmbedder{t: t, model: "openai/embed"},
		Retriever:     schema_retrieve.NewWithClient(q),
		Cache:         cache,
		Fingerprints:  fps,
		WarehouseHash: "cfg1",
		WarehouseID:   "wh_cat",
	}
	stats, err := si.BuildIndex(context.Background(), IndexOptions{
		ProjectID: "p1", RunID: "run-2", BlurbModelLabel: "anthropic/haiku",
	})
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Outcome != models.SchemaIndexOutcomeReused || stats.Reason != ReasonUnchanged {
		t.Fatalf("outcome = %q reason = %q", stats.Outcome, stats.Reason)
	}
	if q.upserts != 0 {
		t.Error("a reused catalog index must not re-upsert its points")
	}
	if cat.calls != 1 {
		t.Errorf("the catalog was read %d times; the comparison must reuse the read the run already makes", cat.calls)
	}
	if fps.validated != 1 {
		t.Errorf("validated %d times, want 1", fps.validated)
	}
}

// A catalog row that has gone missing rebuilds, even though the items match:
// the row is the authority for what this datasource currently offers, and
// without it every consumer treats the datasource as unindexed.
func TestBuildIndex_RebuildsACatalogWhoseRowIsGone(t *testing.T) {
	items := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users"},
	}
	fp := FingerprintCatalog(items)
	q := &fakeQdrant{points: 1, existing: true}
	fps := &stubFingerprints{entry: &models.SchemaFingerprintEntry{
		ProjectID: "p1", WarehouseID: "wh_cat", WarehouseHash: "cfg1",
		OverallHash: fp.Overall, TableHashes: fp.Tables, Source: fp.Source,
		BlurbModel: "anthropic/haiku", EmbeddingModel: "openai/embed",
	}}
	si := &SchemaIndexer{
		Catalog:       &stubCatalog{items: items},
		Embedder:      &stubEmbedder{dim: 3, model: "openai/embed"},
		Retriever:     schema_retrieve.NewWithClient(q),
		Cache:         &retractingCache{}, // FindCatalog returns nil
		Fingerprints:  fps,
		WarehouseHash: "cfg1",
		WarehouseID:   "wh_cat",
	}
	stats, err := si.BuildIndex(context.Background(), IndexOptions{
		ProjectID: "p1", RunID: "run-2", BlurbModelLabel: "anthropic/haiku",
	})
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Outcome != models.SchemaIndexOutcomeRebuilt || stats.Reason != ReasonCacheEmpty {
		t.Fatalf("outcome = %q reason = %q, want a rebuild for a missing catalog row", stats.Outcome, stats.Reason)
	}
	if q.upserts == 0 {
		t.Error("the rebuild must write the points")
	}
}

// catalogPresentCache is a cache whose catalog row is there.
type catalogPresentCache struct{ stubCache }

func (c *catalogPresentCache) FindCatalog(context.Context, string, string, string) ([]string, error) {
	return []string{"activeUsers", "country"}, nil
}
func (c *catalogPresentCache) SaveCatalog(context.Context, string, string, string, []string, []string) error {
	return nil
}

// workingBlurber is a real generator over a model that answers, for the paths
// that are supposed to describe tables.
func workingBlurber(t *testing.T) *blurb.Generator {
	t.Helper()
	gen, err := blurb.New(blurb.Config{LLM: &stubLLM{text: "A table."}, Model: "test/working"})
	if err != nil {
		t.Fatalf("blurb.New: %v", err)
	}
	return gen
}

// A changed structure records exactly ONE change record, with the right three
// lists and the column-level detail for each table whose columns moved.
func TestBuildIndex_ChangedStructureRecordsOneChange(t *testing.T) {
	h := newSkipHarness(t)
	// What the warehouse looks like now: a column retyped, a column added, a
	// table gone, a table new.
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "STRING"), col("discount", "FLOAT64")),
		tbl("sales.shipments", col("id", "INT64")),
	}}
	// What the cache says the columns used to be.
	h.cache.columns = map[string][]models.ColumnInfo{
		"sales.orders": {{Name: "id", Type: "INT64"}, {Name: "total", Type: "FLOAT64"}},
	}
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders":    {TableName: "sales.orders"},
		"sales.shipments": {TableName: "sales.shipments"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Reason != ReasonStructureChanged {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonStructureChanged)
	}
	if len(h.changes.records) != 1 {
		t.Fatalf("expected exactly one change record, got %d", len(h.changes.records))
	}
	rec := h.changes.records[0]
	if len(rec.AddedTables) != 1 || rec.AddedTables[0] != "sales.shipments" {
		t.Errorf("added = %v, want [sales.shipments]", rec.AddedTables)
	}
	if len(rec.RemovedTables) != 1 || rec.RemovedTables[0] != "sales.items" {
		t.Errorf("removed = %v, want [sales.items]", rec.RemovedTables)
	}
	if len(rec.RetypedTables) != 1 || rec.RetypedTables[0].Table != "sales.orders" {
		t.Fatalf("retyped = %+v, want sales.orders", rec.RetypedTables)
	}
	changed := rec.RetypedTables[0]
	if changed.ColumnsUnknown {
		t.Error("the previous columns were cached, so they must not be reported as unknown")
	}
	if len(changed.AddedColumns) != 1 || changed.AddedColumns[0] != "discount" {
		t.Errorf("added columns = %v, want [discount]", changed.AddedColumns)
	}
	if len(changed.RetypedColumns) != 1 {
		t.Fatalf("retyped columns = %+v", changed.RetypedColumns)
	}
	if c := changed.RetypedColumns[0]; c.Name != "total" || c.From != "FLOAT64" || c.To != "STRING" {
		t.Errorf("retyped column = %+v, want total FLOAT64 -> STRING", c)
	}
	if rec.PreviousHash == "" || rec.CurrentHash == "" || rec.PreviousHash == rec.CurrentHash {
		t.Errorf("both hashes must be recorded and differ: %q -> %q", rec.PreviousHash, rec.CurrentHash)
	}
	if rec.DetectedByRunID != "run-2" {
		t.Errorf("detected_by_run_id = %q", rec.DetectedByRunID)
	}

	// And the newly recorded structure is the one just read, so the next run
	// compares like for like.
	if len(h.fingerprints.saved) != 1 {
		t.Fatalf("expected one save, got %d", len(h.fingerprints.saved))
	}
	if h.fingerprints.saved[0].OverallHash != h.fingerprinter.read.Fingerprint().Overall {
		t.Error("the recorded structure must be the one that was read")
	}
}

// When the previous columns are gone — the cache was reaped, or cleared — the
// table is still named and its columns are reported as UNKNOWN. Empty lists
// would say "nothing about its columns changed", which is the opposite answer.
func TestBuildIndex_ChangeRecordSaysWhenTheColumnsAreUnknown(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "STRING")),
		tbl("sales.items", col("sku", "STRING")),
	}}
	h.cache.columns = nil // nothing cached
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(h.changes.records) != 1 {
		t.Fatalf("expected one change record, got %d", len(h.changes.records))
	}
	retyped := h.changes.records[0].RetypedTables
	if len(retyped) != 1 || !retyped[0].ColumnsUnknown {
		t.Fatalf("a changed table with no cached columns must say so: %+v", retyped)
	}
}

// A table the source lists and the rebuild could not describe is recorded as
// undescribed, so the NEXT run's cache check does not read it as a missing
// cache row — which would make this datasource rebuild forever.
func TestBuildIndex_RecordsTablesItCouldNotDescribe(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.entry = nil // first index
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64")),
		tbl("sales.locked", col("id", "INT64")),
	}}
	// Discovery returns only one of them, as it does when a table's metadata
	// read fails: it warns and carries on.
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(h.fingerprints.saved) != 1 {
		t.Fatalf("expected one save, got %d", len(h.fingerprints.saved))
	}
	saved := h.fingerprints.saved[0]
	if len(saved.UndescribedTables) != 1 || saved.UndescribedTables[0] != "sales.locked" {
		t.Fatalf("undescribed = %v, want [sales.locked]", saved.UndescribedTables)
	}
	// The structure itself still names BOTH: it is what the source has, and
	// the next read will see both too.
	if len(saved.TableHashes) != 2 {
		t.Fatalf("the recorded structure must name every table the source lists: %+v", saved.TableHashes)
	}
}

// A structural read that FAILS rebuilds rather than failing the run: the
// rebuild then produces the curated message an operator can act on.
func TestBuildIndex_AFailedStructuralReadRebuilds(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.err = errors.New("pq: SSL is not enabled on the server")
	src := &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Discovery = src
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("a failed structural read must not fail the run: %v", err)
	}
	if stats.Reason != ReasonNoStructure {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonNoStructure)
	}
	if src.calls() != 1 {
		t.Error("the run must go on to rebuild")
	}
	if len(h.changes.records) != 0 {
		t.Error("a failed read is not a structural change")
	}
	// Nothing was read, so nothing is recorded: the previous structure stays,
	// and the next run compares against it.
	if len(h.fingerprints.saved) != 0 {
		t.Error("a run that could not read the structure must not record one")
	}
}

// With no store wired the mechanism is off entirely and the behaviour that
// preceded it is restored exactly — which is what a caller that has not wired
// it gets, and what every test written before this existed exercises.
//
// Two halves, because "off" means both: no structural read, AND the schema
// cache may answer for discovery again. That second half is the one worth
// pinning — it is the behaviour the structural comparison TAKES AWAY on the
// rebuild path, so a change that took it away unconditionally would break
// every existing caller silently.
func TestBuildIndex_WithoutAStoreTheOldBehaviourIsRestored(t *testing.T) {
	t.Run("the structure is not read, and a cold cache rebuilds", func(t *testing.T) {
		h := newSkipHarness(t)
		h.indexer.Fingerprints = nil
		h.indexer.Changes = nil
		h.cache.hit = nil // cold
		src := &stubSchemaSource{result: map[string]models.TableSchema{
			"sales.orders": {TableName: "sales.orders"},
		}}
		h.indexer.Discovery = src
		h.indexer.Blurber = workingBlurber(t)
		h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

		stats, err := h.build(t)
		if err != nil {
			t.Fatalf("BuildIndex: %v", err)
		}
		if h.fingerprinter.calls != 0 {
			t.Error("with no store there is nothing to compare against, so the structure must not be read")
		}
		if src.calls() != 1 {
			t.Error("a cold cache must be rediscovered")
		}
		if stats.Outcome != models.SchemaIndexOutcomeRebuilt {
			t.Errorf("outcome = %q, want %q", stats.Outcome, models.SchemaIndexOutcomeRebuilt)
		}
	})

	t.Run("a warm cache still answers for discovery", func(t *testing.T) {
		h := newSkipHarness(t)
		h.indexer.Fingerprints = nil
		h.indexer.Changes = nil
		src := &stubSchemaSource{result: map[string]models.TableSchema{
			"sales.orders": {TableName: "sales.orders"},
		}}
		h.indexer.Discovery = src
		h.indexer.Blurber = workingBlurber(t)
		h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

		if _, err := h.build(t); err != nil {
			t.Fatalf("BuildIndex: %v", err)
		}
		if src.calls() != 0 {
			t.Error("with the mechanism off, a cache hit answers for discovery as it did before — this is the behaviour the comparison replaces, not one it removes outright")
		}
	})
}
