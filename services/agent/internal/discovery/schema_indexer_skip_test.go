package discovery

import (
	"context"
	"errors"
	"strings"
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
	cleared   int
	clearErr  error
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

func (s *stubFingerprints) Clear(context.Context, string, string, string) error {
	s.cleared++
	if s.clearErr != nil {
		return s.clearErr
	}
	s.entry = nil
	return nil
}

func (s *stubFingerprints) Retire(context.Context, string, string, string, string, models.SchemaCheck) (bool, error) {
	return true, nil
}

func (s *stubFingerprints) SaveCheck(context.Context, string, string, string, models.SchemaCheck) error {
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
const (
	skipCredential = "cred-1"
	skipEmbedID    = "openai/text-embedding-3-large#aaaaaaaaaaaa/3072"
)

func storedFor(read StructureRead, blurbModel, embedModel string) *models.SchemaFingerprintEntry {
	fp := read.Fingerprint()
	return &models.SchemaFingerprintEntry{
		ProjectID: "p1", WarehouseID: "wh_a", WarehouseHash: "cfg1",
		OverallHash: fp.Overall, TableHashes: fp.Tables, Source: fp.Source,
		BlurbModel: blurbModel, EmbeddingModel: embedModel,
		CredentialFingerprint: skipCredential,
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
	fp := &stubFingerprints{entry: storedFor(read, "anthropic/haiku", skipEmbedID)}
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
		EmbeddingIdentity: skipEmbedID, EmbeddingIdentityKnown: true,
		CredentialFingerprint: skipCredential,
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
	// The kept objects are reported as indexed — they ARE indexed, this run
	// simply did not put them there — and the count is the cached TABLE count,
	// not every point. A rebuilt run counts its tables and its business
	// definitions separately while the point count includes both, so reporting
	// points here would make the same index read 100 tables after a rebuild and
	// 120 after reusing it.
	if stats.Tables != 2 {
		t.Errorf("objects indexed = %d, want the 2 cached tables", stats.Tables)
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
		{"the embedding deployment changed", func(h *skipHarness) {
			h.fingerprints.entry.EmbeddingModel = "voyage/voyage-3#bbbbbbbbbbbb/1024"
		}, ReasonEmbeddingModelChanged},
		{"the credential changed", func(h *skipHarness) {
			h.fingerprints.entry.CredentialFingerprint = "cred-2"
		}, ReasonCredentialChanged},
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

// force READS the structure and does not compare it.
//
// It used to skip the read as well, which left the previous record standing
// over an index the forced run had just replaced — so a warehouse that moved,
// was force-rebuilt and later returned to its earlier shape would match that
// stale record and skip over an index built from something else. The read is a
// rounding error against the full discovery a forced run is about to pay for.
func TestBuildIndex_ForceReadsTheStructureToRecordIt(t *testing.T) {
	h := newSkipHarness(t)
	h.indexer.Force = true
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}
	before := h.fingerprints.entry.OverallHash

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if stats.Reason != ReasonForced {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonForced)
	}
	if h.fingerprinter.calls != 1 {
		t.Fatalf("force read the structure %d times, want 1 — it has to record what it built from", h.fingerprinter.calls)
	}
	if len(h.fingerprints.saved) != 1 {
		t.Fatalf("a forced rebuild must record a structure: %d saves", len(h.fingerprints.saved))
	}
	if h.fingerprints.saved[0].OverallHash == "" || h.fingerprints.saved[0].OverallHash != h.fingerprinter.read.Fingerprint().Overall {
		t.Error("the recorded structure must be the one just read")
	}
	_ = before
}

// A run that could not describe every table it discovered leaves NO record.
//
// The generator has a failure budget, so such a build succeeds with those
// tables cached but absent from the vector store — unsearchable. The
// completeness check cannot see them, because they ARE cached, so a record over
// them would let every later run skip while they stayed missing. Clearing means
// the next re-index retries them, which is what happened before any of this
// existed.
func TestBuildIndex_AnIncompleteIndexRecordsNoBaseline(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.entry = nil
	// Discovery finds two tables; the description of one fails, so only one
	// reaches the index.
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
	}}
	h.indexer.Blurber = partiallyFailingBlurber(t, "sales.items")
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(h.fingerprints.saved) != 0 {
		t.Fatalf("an index missing a described table must not be recorded as reusable: %+v", h.fingerprints.saved)
	}
	if h.fingerprints.cleared != 1 {
		t.Fatalf("the previous record must be cleared, not left standing: %d clears", h.fingerprints.cleared)
	}
}

// Likewise a rebuild whose structural read failed: it cannot say what it built
// from, so the previous record — which describes an index this run replaced —
// must go rather than stay.
func TestBuildIndex_AFailedReadClearsTheStaleRecord(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.err = errors.New("pq: SSL is not enabled on the server")
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if h.fingerprints.cleared != 1 {
		t.Fatalf("a rebuild that cannot say what it built from must clear the stale record: %d clears", h.fingerprints.cleared)
	}
	if len(h.fingerprints.saved) != 0 {
		t.Error("nothing was read, so nothing can be recorded")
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
	// Discovery covers the whole structure: this test is about having no
	// baseline to compare against, not about an incomplete index.
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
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
		BlurbModel: "anthropic/haiku", EmbeddingModel: skipEmbedID,
		CredentialFingerprint: skipCredential,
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
		EmbeddingIdentity: skipEmbedID, EmbeddingIdentityKnown: true,
		CredentialFingerprint: skipCredential,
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
		BlurbModel: "anthropic/haiku", EmbeddingModel: skipEmbedID,
		CredentialFingerprint: skipCredential,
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
		EmbeddingIdentity: skipEmbedID, EmbeddingIdentityKnown: true,
		CredentialFingerprint: skipCredential,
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
		"sales.items":  {TableName: "sales.items"},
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

// A table the source lists that discovery could not read leaves NO baseline.
//
// The first design recorded it as an allowance the cache check would excuse,
// so the datasource could still reuse its index. Review found the cost: one run
// later, a table missed because a read TIMED OUT is indistinguishable from one
// that is permanently unreadable, so the allowance made a transient failure
// permanent — every later run reported "unchanged" while that table stayed
// unsearchable, even after the warehouse recovered.
func TestBuildIndex_ATableDiscoveryCouldNotReadLeavesNoBaseline(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.entry = nil // first index
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64")),
		tbl("sales.locked", col("id", "INT64")),
	}}
	// Discovery returns only one of them, as it does when a table's metadata
	// read times out: it warns and carries on.
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(h.fingerprints.saved) != 0 {
		t.Fatalf("an index missing a table the source lists must not be recorded as reusable: %+v", h.fingerprints.saved)
	}
	if h.fingerprints.cleared != 1 {
		t.Fatalf("the previous record must be cleared rather than left standing: %d clears", h.fingerprints.cleared)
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

// partiallyFailingBlurber is a real generator whose model answers for every
// table except the named one, where it returns an empty description — which is
// how a description failure reaches the build: the table is cached but gets no
// point.
func partiallyFailingBlurber(t *testing.T, failFor string) *blurb.Generator {
	t.Helper()
	gen, err := blurb.New(blurb.Config{LLM: &selectiveLLM{failFor: failFor}, Model: "test/partial"})
	if err != nil {
		t.Fatalf("blurb.New: %v", err)
	}
	return gen
}

type selectiveLLM struct{ failFor string }

func (l *selectiveLLM) Chat(_ context.Context, req gollm.ChatRequest) (*gollm.ChatResponse, error) {
	for _, m := range req.Messages {
		if strings.Contains(m.Content, l.failFor) {
			return &gollm.ChatResponse{Content: ""}, nil
		}
	}
	return &gollm.ChatResponse{Content: "A table.", Usage: gollm.Usage{InputTokens: 1, OutputTokens: 1}}, nil
}
func (l *selectiveLLM) Validate(context.Context) error { return nil }

// A cached column list is only the PREVIOUS structure if it hashes to the one
// recorded for that table.
//
// A rebuild saves the newly discovered columns before the descriptions and
// embeddings that can fail after them, so a run that died in embedding leaves
// the cache holding the NEW columns while the record still describes the old
// structure. A later successful run would otherwise compare those columns
// against themselves and record a changed table with no column changes — a
// false statement rather than an incomplete one.
func TestBuildIndex_ChangeRecordRefusesColumnsThatAreNotThePreviousStructure(t *testing.T) {
	h := newSkipHarness(t)
	moved := StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "STRING")),
		tbl("sales.items", col("sku", "STRING")),
	}}
	h.fingerprinter.read = moved
	// The cache already holds the NEW columns — what a run that died in
	// embedding leaves behind.
	h.cache.columns = map[string][]models.ColumnInfo{
		"sales.orders": {{Name: "id", Type: "INT64"}, {Name: "total", Type: "STRING"}},
	}
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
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
	if len(retyped) != 1 {
		t.Fatalf("retyped = %+v", retyped)
	}
	if !retyped[0].ColumnsUnknown {
		t.Fatalf("columns that do not hash to the recorded structure must be reported as unknown, not diffed against themselves: %+v", retyped[0])
	}
	if len(retyped[0].RetypedColumns) != 0 {
		t.Errorf("no column diff may be claimed: %+v", retyped[0].RetypedColumns)
	}
}

// A run that keeps its index must not run the pre-rebuild hook.
//
// The hook is the embedding pre-flight — one billable ping that fails the run
// when the embedding service is down or out of quota. Run up front, as it was,
// it made a project with a perfectly good index unable even to CONFIRM that,
// and pay for the attempt, on a service outage it did not depend on.
func TestBuildIndex_AReusedIndexDoesNotRunThePreflight(t *testing.T) {
	h := newSkipHarness(t)
	called := 0
	h.indexer.BeforeRebuild = func(context.Context) error {
		called++
		return errors.New("embedding provider pre-flight failed: quota exhausted")
	}

	stats, err := h.build(t)
	if err != nil {
		t.Fatalf("a reused index must not depend on the embedding service: %v", err)
	}
	if stats.Outcome != models.SchemaIndexOutcomeReused {
		t.Fatalf("outcome = %q", stats.Outcome)
	}
	if called != 0 {
		t.Fatalf("the pre-rebuild hook ran %d times on a reused index, want 0", called)
	}
}

// A run that IS going to rebuild runs it, before anything destructive, and its
// failure fails the run — which is what the pre-flight was always for.
func TestBuildIndex_ARebuildRunsThePreflightFirst(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.entry = nil // no baseline, so this run rebuilds
	src := &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
		"sales.items":  {TableName: "sales.items"},
	}}
	h.indexer.Discovery = src
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}
	called := 0
	h.indexer.BeforeRebuild = func(context.Context) error {
		called++
		return errors.New("embedding provider pre-flight failed: quota exhausted")
	}

	_, err := h.build(t)
	if err == nil {
		t.Fatal("a failing pre-flight must fail the run")
	}
	if !strings.Contains(err.Error(), "pre-flight failed") {
		t.Fatalf("the run must fail on the pre-flight's own message: %v", err)
	}
	if called != 1 {
		t.Fatalf("the hook ran %d times, want 1", called)
	}
	// Before anything destructive: the warehouse was not re-read, and nothing
	// was written to the vector store.
	if src.calls() != 0 {
		t.Error("the pre-flight must run before discovery")
	}
	if h.qdrant.deletes != 0 || h.qdrant.upserts != 0 {
		t.Error("the pre-flight must run before anything is cleared or written")
	}
}

// ---------------------------------------------------------------------------
// The order a rebuild does things in
// ---------------------------------------------------------------------------

// The previous record is retired BEFORE the cache it describes is replaced.
//
// The replacement is not atomic — discovery rewrites the cached schemas and the
// descriptions and vectors follow minutes later — so a run interrupted in that
// window must not leave a record vouching for an index that is gone over a
// cache that has been replaced. That combination reads as healthy to every
// check: the structure matches, the previous points are all still there, and
// the cache is complete. The next run would then reuse, over sample rows the
// interrupted run read as whatever identity it was running as.
func TestBuildIndex_TheBaselineIsRetiredBeforeTheCacheIsReplaced(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64")),
	}}
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	var recordStoodAtSave bool
	h.cache.onSave = func() { recordStoodAtSave = h.fingerprints.entry != nil }

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if h.cache.saves == 0 {
		t.Fatal("the test proves nothing unless the rebuild replaced the cache")
	}
	if recordStoodAtSave {
		t.Error("the previous record was still standing while the cache was replaced; a run killed there leaves it vouching for an index that is gone")
	}
}

// A record that cannot be retired fails the run, and fails it before anything
// has been touched.
//
// Rebuilding with the stale record standing is the state the retirement exists
// to prevent, so carrying on would be the bug with an extra step. Nothing has
// been mutated at that point, which is what makes failing the cheap answer: the
// next re-index starts from exactly where this one found things.
func TestBuildIndex_ARecordThatCannotBeRetiredFailsTheRun(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprints.clearErr = errors.New("connection reset by peer")
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64")),
	}}
	discovery := &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders"},
	}}
	h.indexer.Discovery = discovery
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	_, err := h.build(t)
	if err == nil {
		t.Fatal("a rebuild that cannot retire the previous record must fail")
	}
	if !strings.Contains(err.Error(), "retire") {
		t.Errorf("the error must say what could not be done: %v", err)
	}
	if discovery.calls() != 0 {
		t.Error("the run must fail before it reads the source")
	}
	if h.cache.saves != 0 {
		t.Error("the run must fail before it replaces the cache")
	}
	if h.qdrant.upserts != 0 || h.qdrant.deletes != 0 {
		t.Error("the run must fail before it touches the index")
	}
}

// A change that was DETECTED is recorded even when the rebuild it triggered
// comes out incomplete.
//
// The two answers are independent: the index cannot be vouched for, so no
// baseline is written — but the warehouse did change, and that is the only
// record of it. Writing it at the end, after the no-baseline branch returns,
// lost it for good: with no baseline the next run compares nothing, so the
// history was permanently missing the entry explaining why the warehouse looks
// different.
func TestBuildIndex_ADetectedChangeIsRecordedEvenWhenTheRebuildIsIncomplete(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "STRING")),
		tbl("sales.shipments", col("id", "INT64")),
	}}
	h.cache.columns = map[string][]models.ColumnInfo{
		"sales.orders": {{Name: "id", Type: "INT64"}, {Name: "total", Type: "FLOAT64"}},
	}
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders":    {TableName: "sales.orders"},
		"sales.shipments": {TableName: "sales.shipments"},
	}}
	// One of the two tables will not describe, so the index this run leaves is
	// missing it.
	h.indexer.Blurber = partiallyFailingBlurber(t, "sales.shipments")
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(h.fingerprints.saved) != 0 {
		t.Fatalf("an index missing a described table must not be recorded as reusable: %+v", h.fingerprints.saved)
	}
	if len(h.changes.records) != 1 {
		t.Fatalf("the detected change must be recorded whatever the index came out like, got %d records", len(h.changes.records))
	}
	rec := h.changes.records[0]
	if len(rec.AddedTables) != 1 || rec.AddedTables[0] != "sales.shipments" {
		t.Errorf("added = %v, want [sales.shipments]", rec.AddedTables)
	}
	if len(rec.RetypedTables) != 1 || rec.RetypedTables[0].Table != "sales.orders" {
		t.Fatalf("retyped = %+v, want sales.orders", rec.RetypedTables)
	}
	if c := rec.RetypedTables[0].RetypedColumns; len(c) != 1 || c[0].From != "FLOAT64" || c[0].To != "STRING" {
		t.Errorf("retyped columns = %+v, want total FLOAT64 -> STRING", c)
	}
}

// catalogSaveFailsCache is a cache whose catalog row is there and cannot be
// replaced.
type catalogSaveFailsCache struct{ catalogPresentCache }

func (c *catalogSaveFailsCache) SaveCatalog(context.Context, string, string, string, []string, []string) error {
	return errors.New("connection reset by peer")
}

// A catalog rebuild that cannot replace the cached catalog FAILS, as the table
// path does for the same reason.
//
// The save clears the previous entry before writing the new one, so a failure
// in the clear leaves the PREVIOUS catalog's refs standing under the same
// configuration hash, beside points that have just been replaced — a consumer
// then reads an item this source no longer offers as current, or rejects one it
// does. Declining to record the structure only stops a later run reusing it.
func TestBuildIndex_ACatalogCacheThatCannotBeReplacedFailsTheRun(t *testing.T) {
	items := []gowarehouse.CatalogItem{
		{Ref: "activeUsers", Kind: gowarehouse.ItemKindMetric, Text: "Active users"},
	}
	q := &fakeQdrant{points: 1, existing: true}
	fps := &stubFingerprints{}
	si := &SchemaIndexer{
		Catalog:       &stubCatalog{items: items},
		Embedder:      &stubEmbedder{dim: 3, model: "openai/embed"},
		Retriever:     schema_retrieve.NewWithClient(q),
		Cache:         &catalogSaveFailsCache{},
		Fingerprints:  fps,
		WarehouseHash: "cfg1",
		WarehouseID:   "wh_cat",
	}
	_, err := si.BuildIndex(context.Background(), IndexOptions{
		ProjectID: "p1", RunID: "run-2", BlurbModelLabel: "anthropic/haiku",
		EmbeddingIdentity: skipEmbedID, EmbeddingIdentityKnown: true,
		CredentialFingerprint: skipCredential,
	})
	if err == nil {
		t.Fatal("a catalog rebuild that cannot replace the cached catalog must fail")
	}
	if !strings.Contains(err.Error(), "cached catalog") {
		t.Errorf("the error must say what could not be replaced: %v", err)
	}
	if len(fps.saved) != 0 {
		t.Error("nothing may be recorded as reusable over a catalog that could not be replaced")
	}
}

// A detected change is recorded even when the rebuild it triggered FAILS.
//
// The change is a fact about the warehouse, not about the rebuild, and the
// rebuild can fail for reasons that have nothing to do with it — a dataset that
// will not list, a model that will not answer. Recorded at the end of a
// successful run, the fact was lost whenever the run did not reach the end: the
// baseline has already been retired, so the retry compares nothing and records
// nothing either.
func TestBuildIndex_ADetectedChangeIsRecordedEvenWhenTheRebuildFails(t *testing.T) {
	h := newSkipHarness(t)
	h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "STRING")),
		tbl("sales.shipments", col("id", "INT64")),
	}}
	h.cache.columns = map[string][]models.ColumnInfo{
		"sales.orders": {{Name: "id", Type: "INT64"}, {Name: "total", Type: "FLOAT64"}},
	}
	// The rebuild never gets past discovery.
	h.indexer.Discovery = &stubSchemaSource{err: errors.New("pq: canceling statement due to statement timeout")}
	h.indexer.Blurber = workingBlurber(t)
	h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}

	if _, err := h.build(t); err == nil {
		t.Fatal("the rebuild must fail; the test proves nothing otherwise")
	}
	if len(h.changes.records) != 1 {
		t.Fatalf("the detected change must survive a failed rebuild, got %d records", len(h.changes.records))
	}
	rec := h.changes.records[0]
	if len(rec.AddedTables) != 1 || len(rec.RemovedTables) != 1 || len(rec.RetypedTables) != 1 {
		t.Errorf("the record must carry the whole delta: %+v", rec)
	}
	// And the retry records no second copy of the same change, because the
	// baseline it would compare against is gone.
	h.changes.records = nil
	h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
		"sales.orders":    {TableName: "sales.orders"},
		"sales.shipments": {TableName: "sales.shipments"},
	}}
	if _, err := h.build(t); err != nil {
		t.Fatalf("the retry: %v", err)
	}
	if len(h.changes.records) != 0 {
		t.Errorf("the retry has no baseline to compare, so it must record no second change: %+v", h.changes.records)
	}
}

// failingDefinitions is a source whose business definitions cannot be read.
type failingDefinitions struct{ calls int }

func (f *failingDefinitions) BusinessDefinitions(context.Context) ([]gowarehouse.BusinessDefinition, error) {
	f.calls++
	return nil, errors.New("definitions endpoint returned 503")
}

// A rebuild whose business definitions could not be read records NO baseline,
// so the next ordinary re-index asks for them again.
//
// This is the transient-failure-made-permanent case, reached by the one door the
// table guard does not cover. A definitions failure is invisible to every
// comparison the next run makes: the tables, the columns, the credential and the
// models all match, the cache holds what it was built from, and the point count
// is read back from an index that does not hold the definitions either — so it
// matches too. Certify that and every later run answers "no change" while search
// has none of the source's measures and dimensions, until somebody forces a
// rebuild. Withholding the baseline costs one extra rebuild and is the only
// thing here that makes the failure transient again.
func TestBuildIndex_DefinitionsThatCouldNotBeReadAreNotCertified(t *testing.T) {
	newRebuild := func(t *testing.T) *skipHarness {
		t.Helper()
		h := newSkipHarness(t)
		// Anything but the recorded structure, so the run rebuilds.
		h.fingerprinter.read = StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
			tbl("sales.orders", col("id", "INT64")),
		}}
		h.indexer.Discovery = &stubSchemaSource{result: map[string]models.TableSchema{
			"sales.orders": {TableName: "sales.orders"},
		}}
		h.indexer.Blurber = workingBlurber(t)
		h.indexer.Embedder = &stubEmbedder{dim: 3, model: "openai/embed"}
		return h
	}

	// A source that has definitions and could not be read.
	h := newRebuild(t)
	defs := &failingDefinitions{}
	h.indexer.Definitions = defs
	if _, err := h.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if defs.calls == 0 {
		t.Fatal("the test proves nothing unless the run actually asked for the definitions")
	}
	if len(h.fingerprints.saved) != 0 {
		t.Errorf("a baseline was recorded over an index missing the source's definitions, so every later re-index will answer \"no change\" and never ask for them again: %+v", h.fingerprints.saved)
	}

	// The control: a source with no definitions at all is complete, not failed,
	// and must still be certified — otherwise this guard would stop every
	// ordinary datasource reusing its index.
	none := newRebuild(t)
	if _, err := none.build(t); err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	if len(none.fingerprints.saved) != 1 {
		t.Errorf("a datasource with no business definitions has nothing missing from its index and must be certified, got %d records", len(none.fingerprints.saved))
	}
}
