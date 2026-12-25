package schema_retrieve

import (
	"context"
	"errors"
	"testing"

	pb "github.com/qdrant/go-client/qdrant"
)

// --- fakeClient: a minimal Client stub to exercise all non-network paths ---

type fakeClient struct {
	// inputs recorded per call
	createRequests []*pb.CreateCollection
	upsertRequests []*pb.UpsertPoints
	deleteRequests []*pb.DeletePoints
	queryRequests  []*pb.QueryPoints
	deletedNames   []string

	// state
	existing       map[string]bool   // collection name -> exists
	collectionDims map[string]uint64 // collection name -> vector size (for GetCollectionInfo)

	// stubbed behaviour
	existsErr     error
	createErr     error
	deleteErr     error
	deletePtsErr  error
	upsertErr     error
	queryErr      error
	countErr      error
	countResult   uint64
	countRequests []*pb.CountPoints
	queryHits     []*pb.ScoredPoint
	healthErr     error
	closeErr      error
}

func newFakeClient() *fakeClient {
	return &fakeClient{existing: map[string]bool{}}
}

func (f *fakeClient) CollectionExists(ctx context.Context, name string) (bool, error) {
	if f.existsErr != nil {
		return false, f.existsErr
	}
	return f.existing[name], nil
}
func (f *fakeClient) CreateCollection(ctx context.Context, req *pb.CreateCollection) error {
	if f.createErr != nil {
		return f.createErr
	}
	f.createRequests = append(f.createRequests, req)
	f.existing[req.CollectionName] = true
	if f.collectionDims == nil {
		f.collectionDims = map[string]uint64{}
	}
	f.collectionDims[req.CollectionName] = req.GetVectorsConfig().GetParams().GetSize()
	return nil
}
func (f *fakeClient) GetCollectionInfo(ctx context.Context, name string) (*pb.CollectionInfo, error) {
	dim := f.collectionDims[name]
	return &pb.CollectionInfo{
		Config: &pb.CollectionConfig{
			Params: &pb.CollectionParams{
				VectorsConfig: pb.NewVectorsConfig(&pb.VectorParams{Size: dim, Distance: pb.Distance_Cosine}),
			},
		},
	}, nil
}
func (f *fakeClient) Count(ctx context.Context, req *pb.CountPoints) (uint64, error) {
	if f.countErr != nil {
		return 0, f.countErr
	}
	f.countRequests = append(f.countRequests, req)
	return f.countResult, nil
}
func (f *fakeClient) DeleteCollection(ctx context.Context, name string) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	f.deletedNames = append(f.deletedNames, name)
	delete(f.existing, name)
	return nil
}
func (f *fakeClient) Upsert(ctx context.Context, req *pb.UpsertPoints) (*pb.UpdateResult, error) {
	if f.upsertErr != nil {
		return nil, f.upsertErr
	}
	f.upsertRequests = append(f.upsertRequests, req)
	return &pb.UpdateResult{}, nil
}
func (f *fakeClient) Delete(ctx context.Context, req *pb.DeletePoints) (*pb.UpdateResult, error) {
	if f.deletePtsErr != nil {
		return nil, f.deletePtsErr
	}
	f.deleteRequests = append(f.deleteRequests, req)
	return &pb.UpdateResult{}, nil
}
func (f *fakeClient) Query(ctx context.Context, req *pb.QueryPoints) ([]*pb.ScoredPoint, error) {
	if f.queryErr != nil {
		return nil, f.queryErr
	}
	f.queryRequests = append(f.queryRequests, req)
	return f.queryHits, nil
}
func (f *fakeClient) HealthCheck(ctx context.Context) (*pb.HealthCheckReply, error) {
	if f.healthErr != nil {
		return nil, f.healthErr
	}
	return &pb.HealthCheckReply{}, nil
}
func (f *fakeClient) Close() error { return f.closeErr }

// --- tests ---

func TestCollectionName_Format(t *testing.T) {
	if got := CollectionName("abc"); got != "decisionbox_schema_abc" {
		t.Errorf("got %q", got)
	}
}

func TestNew_RequiresHost(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("empty host should error")
	}
}

func TestHealthCheck_HappyAndError(t *testing.T) {
	c := newFakeClient()
	r := NewWithClient(c)
	if err := r.HealthCheck(context.Background()); err != nil {
		t.Fatalf("healthy path: %v", err)
	}
	c.healthErr = errors.New("boom")
	if err := r.HealthCheck(context.Background()); err == nil {
		t.Fatal("error path: expected error")
	}
}

func TestEnsureCollection_CreatesWhenMissing(t *testing.T) {
	c := newFakeClient()
	r := NewWithClient(c)

	if err := r.EnsureCollection(context.Background(), "p1", 1536); err != nil {
		t.Fatalf("EnsureCollection: %v", err)
	}
	if len(c.createRequests) != 1 {
		t.Fatalf("create calls = %d, want 1", len(c.createRequests))
	}
	if c.createRequests[0].CollectionName != "decisionbox_schema_p1" {
		t.Errorf("collection name = %q", c.createRequests[0].CollectionName)
	}
}

func TestEnsureCollection_Idempotent(t *testing.T) {
	c := newFakeClient()
	c.existing["decisionbox_schema_p1"] = true
	c.collectionDims = map[string]uint64{"decisionbox_schema_p1": 768}
	r := NewWithClient(c)

	if err := r.EnsureCollection(context.Background(), "p1", 768); err != nil {
		t.Fatalf("EnsureCollection: %v", err)
	}
	if len(c.createRequests) != 0 {
		t.Error("should skip create when collection exists with matching dimensions")
	}
	if len(c.deletedNames) != 0 {
		t.Error("must NOT drop a shared collection when dimensions already match")
	}
}

func TestEnsureCollection_RecreatesOnDimensionChange(t *testing.T) {
	c := newFakeClient()
	c.existing["decisionbox_schema_p1"] = true
	c.collectionDims = map[string]uint64{"decisionbox_schema_p1": 1536}
	r := NewWithClient(c)
	// Embedding model changed 1536 → 768: the collection must be dropped
	// and recreated (every warehouse's points are stale).
	if err := r.EnsureCollection(context.Background(), "p1", 768); err != nil {
		t.Fatalf("EnsureCollection: %v", err)
	}
	if len(c.deletedNames) != 1 {
		t.Errorf("expected 1 drop on dimension change, got %d", len(c.deletedNames))
	}
	if len(c.createRequests) != 1 || c.createRequests[0].GetVectorsConfig().GetParams().GetSize() != 768 {
		t.Errorf("expected recreate at 768 dims, got %+v", c.createRequests)
	}
}

func TestEnsureCollection_Validation(t *testing.T) {
	r := NewWithClient(newFakeClient())
	if err := r.EnsureCollection(context.Background(), "", 1536); err == nil {
		t.Error("empty projectID should error")
	}
	if err := r.EnsureCollection(context.Background(), "p", 0); err == nil {
		t.Error("zero dimensions should error")
	}
	if err := r.EnsureCollection(context.Background(), "p", -1); err == nil {
		t.Error("negative dimensions should error")
	}
}

func TestEnsureCollection_ExistsErrorPropagated(t *testing.T) {
	c := newFakeClient()
	c.existsErr = errors.New("qdrant down")
	if err := NewWithClient(c).EnsureCollection(context.Background(), "p", 128); err == nil {
		t.Error("expected error from exists check")
	}
}

func TestEnsureCollection_CreateErrorPropagated(t *testing.T) {
	c := newFakeClient()
	c.createErr = errors.New("create failed")
	if err := NewWithClient(c).EnsureCollection(context.Background(), "p", 128); err == nil {
		t.Error("expected error from create")
	}
}

func TestDropCollection_DeletesWhenExists(t *testing.T) {
	c := newFakeClient()
	c.existing["decisionbox_schema_p"] = true
	r := NewWithClient(c)
	if err := r.DropCollection(context.Background(), "p"); err != nil {
		t.Fatalf("DropCollection: %v", err)
	}
	if len(c.deletedNames) != 1 || c.deletedNames[0] != "decisionbox_schema_p" {
		t.Errorf("deleted = %v", c.deletedNames)
	}
}

func TestDropCollection_MissingIsNoop(t *testing.T) {
	c := newFakeClient()
	// no existing entry
	if err := NewWithClient(c).DropCollection(context.Background(), "p"); err != nil {
		t.Fatalf("DropCollection noop: %v", err)
	}
	if len(c.deletedNames) != 0 {
		t.Error("should not call Delete when collection missing")
	}
}

func TestDropCollection_EmptyProjectID(t *testing.T) {
	if err := NewWithClient(newFakeClient()).DropCollection(context.Background(), ""); err == nil {
		t.Error("empty projectID should error")
	}
}

func TestUpsert_EmptyBatchIsNoop(t *testing.T) {
	c := newFakeClient()
	if err := NewWithClient(c).Upsert(context.Background(), "p", "", nil); err != nil {
		t.Fatalf("empty batch: %v", err)
	}
	if len(c.upsertRequests) != 0 {
		t.Error("should skip Qdrant call for empty batch")
	}
}

func TestUpsert_RequiresVector(t *testing.T) {
	c := newFakeClient()
	err := NewWithClient(c).Upsert(context.Background(), "p", "", []UpsertItem{
		{Blurb: TableBlurb{Table: "t"}, Vector: nil},
	})
	if err == nil {
		t.Error("empty vector should error")
	}
}

func TestUpsert_RequiresTableName(t *testing.T) {
	c := newFakeClient()
	err := NewWithClient(c).Upsert(context.Background(), "p", "", []UpsertItem{
		{Blurb: TableBlurb{}, Vector: []float64{0.1, 0.2}},
	})
	if err == nil {
		t.Error("empty table should error")
	}
}

func TestUpsert_RejectsMixedDimensions(t *testing.T) {
	c := newFakeClient()
	err := NewWithClient(c).Upsert(context.Background(), "p", "", []UpsertItem{
		{Blurb: TableBlurb{Table: "a"}, Vector: []float64{0.1, 0.2}},
		{Blurb: TableBlurb{Table: "b"}, Vector: []float64{0.3, 0.4, 0.5}},
	})
	if err == nil {
		t.Error("mixed dims should error")
	}
}

func TestUpsert_SendsCorrectCollectionAndPoints(t *testing.T) {
	c := newFakeClient()
	err := NewWithClient(c).Upsert(context.Background(), "myproj", "", []UpsertItem{
		{
			Blurb: TableBlurb{
				Table: "sales.orders", Dataset: "sales", Blurb: "orders",
				Keywords: []string{"sales", "orders"}, RowCount: 100_000,
				ColumnCount: 10, BlurbModel: "bedrock/qwen", EmbeddingModel: "openai/t3l",
			},
			Vector: []float64{0.1, 0.2, 0.3},
		},
		{
			Blurb:  TableBlurb{Table: "sales.users", Dataset: "sales", Blurb: "users"},
			Vector: []float64{0.4, 0.5, 0.6},
		},
	})
	if err != nil {
		t.Fatalf("Upsert: %v", err)
	}
	if len(c.upsertRequests) != 1 {
		t.Fatalf("upsert calls = %d", len(c.upsertRequests))
	}
	req := c.upsertRequests[0]
	if req.CollectionName != "decisionbox_schema_myproj" {
		t.Errorf("collection = %q", req.CollectionName)
	}
	if len(req.Points) != 2 {
		t.Fatalf("points = %d", len(req.Points))
	}
	// Payload shape: bare table + dataset (see payloadFromBlurb — we
	// deliberately split the qualified name so operator tooling that
	// renders {dataset}.{table} doesn't show "sales.sales.orders").
	p0 := req.Points[0].Payload
	if s, ok := p0["table"].Kind.(*pb.Value_StringValue); !ok || s.StringValue != "orders" {
		t.Errorf("payload[table] wrong: %+v", p0["table"])
	}
	if s, ok := p0["dataset"].Kind.(*pb.Value_StringValue); !ok || s.StringValue != "sales" {
		t.Errorf("payload[dataset] wrong: %+v", p0["dataset"])
	}
	if _, ok := p0["keywords"].Kind.(*pb.Value_ListValue); !ok {
		t.Errorf("payload[keywords] should be list, got %+v", p0["keywords"])
	}
	if i, ok := p0["row_count"].Kind.(*pb.Value_IntegerValue); !ok || i.IntegerValue != 100_000 {
		t.Errorf("payload[row_count] wrong: %+v", p0["row_count"])
	}
}

func TestUpsert_PropagatesError(t *testing.T) {
	c := newFakeClient()
	c.upsertErr = errors.New("qdrant timeout")
	err := NewWithClient(c).Upsert(context.Background(), "p", "", []UpsertItem{
		{Blurb: TableBlurb{Table: "t"}, Vector: []float64{0.1}},
	})
	if err == nil {
		t.Error("expected error from upsert")
	}
}

func TestSearch_Validation(t *testing.T) {
	r := NewWithClient(newFakeClient())
	if _, err := r.Search(context.Background(), "", []float64{0.1}, SearchOpts{}); err == nil {
		t.Error("empty projectID should error")
	}
	if _, err := r.Search(context.Background(), "p", nil, SearchOpts{}); err == nil {
		t.Error("empty vector should error")
	}
}

func TestSearch_DefaultTopK(t *testing.T) {
	c := newFakeClient()
	// Return 100 fake points so we can see TopK=40 trim.
	for i := 0; i < 100; i++ {
		c.queryHits = append(c.queryHits, fakeScored(uniqueTable(i), float64(100-i)/100))
	}
	r := NewWithClient(c)
	hits, err := r.Search(context.Background(), "p", []float64{0.1, 0.2, 0.3}, SearchOpts{})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(hits) != DefaultTopK {
		t.Errorf("len(hits) = %d, want %d", len(hits), DefaultTopK)
	}
}

func TestSearch_TopKOverride(t *testing.T) {
	c := newFakeClient()
	for i := 0; i < 30; i++ {
		c.queryHits = append(c.queryHits, fakeScored(uniqueTable(i), float64(30-i)/30))
	}
	hits, _ := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{TopK: 5})
	if len(hits) != 5 {
		t.Errorf("got %d, want 5", len(hits))
	}
}

func TestSearch_DedupsDuplicateTables(t *testing.T) {
	c := newFakeClient()
	c.queryHits = []*pb.ScoredPoint{
		fakeScored("same_table", 0.9),
		fakeScored("same_table", 0.8),
		fakeScored("other", 0.7),
	}
	hits, _ := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{})
	if len(hits) != 2 {
		t.Errorf("expected 2 deduped hits, got %d", len(hits))
	}
}

func TestSearch_KeywordBoostMovesSmallerCosineUp(t *testing.T) {
	c := newFakeClient()
	c.queryHits = []*pb.ScoredPoint{
		fakeScoredWithKW("irrelevant", 0.85, []string{"weather"}, "a boring table about weather"),
		fakeScoredWithKW("sales_orders", 0.82, []string{"sales", "orders"}, "table of sales orders"),
	}
	hits, _ := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{
		KeywordBoost: []string{"sales", "orders"},
	})
	// 0.82 + 2*0.02 = 0.86 > 0.85 → sales_orders wins.
	if hits[0].Blurb.Table != "sales_orders" {
		t.Errorf("expected sales_orders to top rank, got %q", hits[0].Blurb.Table)
	}
}

func TestSearch_KeywordBoostCappedAt10Pct(t *testing.T) {
	c := newFakeClient()
	c.queryHits = []*pb.ScoredPoint{
		fakeScoredWithKW("a", 0.5, []string{"k1", "k2", "k3", "k4", "k5", "k6"}, ""),
	}
	// Supplying 6 matching keywords: 6 * 0.02 = 0.12, capped at 0.10.
	hits, _ := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{
		KeywordBoost: []string{"k1", "k2", "k3", "k4", "k5", "k6"},
	})
	if got := hits[0].Score; got < 0.599 || got > 0.601 {
		t.Errorf("score = %f, expected 0.6 (cap at 0.10 boost)", got)
	}
}

func TestSearch_RowCountPriorNudgesLargeTables(t *testing.T) {
	c := newFakeClient()
	c.queryHits = []*pb.ScoredPoint{
		fakeScoredWithRows("small", 0.86, 10),
		fakeScoredWithRows("huge", 0.80, 10_000_000),
	}
	// Prior of 0.05 × log10(10M+1) ≈ 0.05 × 7 = 0.35 → huge wins.
	hits, _ := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{
		RowCountPrior: 0.05,
	})
	if hits[0].Blurb.Table != "huge" {
		t.Errorf("large-table prior not applied, got %q", hits[0].Blurb.Table)
	}
}

func TestSearch_DatasetFilterAttached(t *testing.T) {
	c := newFakeClient()
	_, _ = NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{DatasetFilter: "sales"})
	if len(c.queryRequests) != 1 {
		t.Fatalf("queryRequests = %d", len(c.queryRequests))
	}
	f := c.queryRequests[0].Filter
	if f == nil {
		t.Fatal("dataset filter dropped")
	}
	if len(f.Must) != 1 {
		t.Errorf("must conditions = %d", len(f.Must))
	}
}

func TestSearch_MinRowCountFilterAttached(t *testing.T) {
	c := newFakeClient()
	_, _ = NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{MinRowCount: 1000})
	f := c.queryRequests[0].Filter
	if f == nil || len(f.Must) != 1 {
		t.Fatalf("min row-count filter missing")
	}
}

func TestSearch_NoFilterWhenOptsEmpty(t *testing.T) {
	c := newFakeClient()
	_, _ = NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{})
	if c.queryRequests[0].Filter != nil {
		t.Error("no filter should be attached")
	}
}

func TestSearch_PropagatesQueryError(t *testing.T) {
	c := newFakeClient()
	c.queryErr = errors.New("qdrant timeout")
	if _, err := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{}); err == nil {
		t.Error("expected error")
	}
}

func TestSearch_SkipsPointsWithEmptyTablePayload(t *testing.T) {
	c := newFakeClient()
	c.queryHits = []*pb.ScoredPoint{
		fakeScored("", 0.95), // corrupt point, no table
		fakeScored("good", 0.80),
	}
	hits, err := NewWithClient(c).Search(context.Background(), "p", []float64{1}, SearchOpts{})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(hits) != 1 || hits[0].Blurb.Table != "good" {
		t.Errorf("expected 1 good hit, got %+v", hits)
	}
}

// --- payload (de)serialisation ---

func TestPayloadRoundTrip(t *testing.T) {
	in := TableBlurb{
		Table:          "dataset.orders",
		Dataset:        "dataset",
		Blurb:          "orders table",
		Keywords:       []string{"sales", "orders"},
		RowCount:       1_234_567,
		ColumnCount:    14,
		BlurbModel:     "bedrock/qwen.qwen3-32b-v1:0",
		EmbeddingModel: "openai/text-embedding-3-large",
	}
	pv, err := pb.TryValueMap(payloadFromBlurb(in, "p", "default"))
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	out := blurbFromPayload(pv)
	if out.Table != in.Table || out.Dataset != in.Dataset || out.Blurb != in.Blurb {
		t.Errorf("core fields lost: %+v", out)
	}
	if out.RowCount != in.RowCount || out.ColumnCount != in.ColumnCount {
		t.Errorf("counts lost: got %d/%d", out.RowCount, out.ColumnCount)
	}
	if len(out.Keywords) != 2 || out.Keywords[0] != "sales" {
		t.Errorf("keywords lost: %v", out.Keywords)
	}
}

// Payload stores the bare table name so operator tooling that renders
// {dataset}.{table} doesn't see a doubled prefix. blurbFromPayload
// rehydrates the qualified form the rest of the agent expects.
func TestPayloadStoresBareTableNotQualified(t *testing.T) {
	in := TableBlurb{
		Table:   "dbo.FINP_PERSONEL",
		Dataset: "dbo",
	}
	raw := payloadFromBlurb(in, "p", "default")
	if got := raw["table"]; got != "FINP_PERSONEL" {
		t.Errorf("payload.table = %q, want bare %q", got, "FINP_PERSONEL")
	}
	if got := raw["dataset"]; got != "dbo" {
		t.Errorf("payload.dataset = %q, want %q", got, "dbo")
	}
}

// TestPayloadRoundTrip_CrossProjectThreePart locks the cross-project
// BigQuery case: the canonical key is three-part dataproject.dataset.table,
// with the dataset in the MIDDLE. The payload's bare-table strip is a no-op
// (the key doesn't start with "dataset."), so the full name is stored, and
// decode must return it UNCHANGED — re-prepending the dataset would produce
// "census.bigquery-public-data.census.Variable" and the search hit would be
// dropped as not-in-schemas.
func TestPayloadRoundTrip_CrossProjectThreePart(t *testing.T) {
	in := TableBlurb{
		Table:   "bigquery-public-data.census.Variable",
		Dataset: "census",
	}
	pv, err := pb.TryValueMap(payloadFromBlurb(in, "p", "default"))
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	out := blurbFromPayload(pv)
	if out.Table != "bigquery-public-data.census.Variable" {
		t.Errorf("Table = %q, want unchanged three-part %q", out.Table, "bigquery-public-data.census.Variable")
	}
	if out.Dataset != "census" {
		t.Errorf("Dataset = %q, want %q", out.Dataset, "census")
	}
}

func TestPayloadRoundTrip_EmptyDataset(t *testing.T) {
	// Providers that don't use a multi-dataset namespace (e.g. BigQuery
	// single-project mode) write Dataset="" and Table=bare. The payload
	// should faithfully round-trip that shape without inventing a dot.
	in := TableBlurb{Table: "events", Dataset: ""}
	pv, err := pb.TryValueMap(payloadFromBlurb(in, "p", "default"))
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	out := blurbFromPayload(pv)
	if out.Table != "events" {
		t.Errorf("empty-dataset Table = %q, want %q", out.Table, "events")
	}
	if out.Dataset != "" {
		t.Errorf("empty-dataset Dataset = %q, want empty", out.Dataset)
	}
}

func TestPayloadRoundTrip_UnqualifiedTableWithDataset(t *testing.T) {
	// Defensive: if a caller writes TableBlurb{Table: "orders",
	// Dataset: "dbo"} instead of the documented qualified form, the
	// payload still rehydrates sensibly — Table comes back as
	// "dbo.orders" so downstream Schemas[table] lookups hit.
	in := TableBlurb{Table: "orders", Dataset: "dbo"}
	pv, err := pb.TryValueMap(payloadFromBlurb(in, "p", "default"))
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	out := blurbFromPayload(pv)
	if out.Table != "dbo.orders" {
		t.Errorf("rehydrated Table = %q, want %q", out.Table, "dbo.orders")
	}
}

func TestBlurbFromPayload_LegacyQualifiedStillWorks(t *testing.T) {
	// Forward-compat with points written by pre-fix agents: payload
	// already contains "dbo.orders" in the "table" field. The prefix
	// guard in blurbFromPayload must NOT double it to "dbo.dbo.orders".
	legacy := map[string]interface{}{
		"table":   "dbo.orders",
		"dataset": "dbo",
	}
	pv, err := pb.TryValueMap(legacy)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	out := blurbFromPayload(pv)
	if out.Table != "dbo.orders" {
		t.Errorf("legacy-qualified Table = %q, want %q (no double prefix)", out.Table, "dbo.orders")
	}
}

// --- log10Plus1 ---

func TestLog10Plus1(t *testing.T) {
	cases := []struct {
		n                 int64
		wantLow, wantHigh float64
	}{
		{0, 0, 0},
		{1, 0, 0},
		{10, 1, 1},
		{100, 2, 2},
		{1000, 3, 3},
		{1_000_000, 6, 6.01},
		{5_000_000, 6.4, 6.5},
	}
	for _, c := range cases {
		got := log10Plus1(c.n)
		if got < c.wantLow || got > c.wantHigh {
			t.Errorf("log10Plus1(%d) = %f, want [%f, %f]", c.n, got, c.wantLow, c.wantHigh)
		}
	}
}

// --- helpers ---

func uniqueTable(i int) string {
	return "table_" + itoa(i)
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	s := ""
	n := i
	if n < 0 {
		n = -n
	}
	for n > 0 {
		s = string(rune('0'+n%10)) + s
		n /= 10
	}
	if i < 0 {
		return "-" + s
	}
	return s
}

func fakeScored(table string, score float64) *pb.ScoredPoint {
	return fakeScoredWithKW(table, score, nil, "")
}

func fakeScoredWithKW(table string, score float64, kws []string, blurb string) *pb.ScoredPoint {
	kwIfs := make([]interface{}, len(kws))
	for i, k := range kws {
		kwIfs[i] = k
	}
	payload := map[string]interface{}{
		"table":    table,
		"keywords": kwIfs,
		"blurb":    blurb,
	}
	pv, _ := pb.TryValueMap(payload)
	return &pb.ScoredPoint{
		Score:   float32(score),
		Payload: pv,
	}
}

func fakeScoredWithRows(table string, score float64, rows int64) *pb.ScoredPoint {
	payload := map[string]interface{}{
		"table":     table,
		"row_count": rows,
	}
	pv, _ := pb.TryValueMap(payload)
	return &pb.ScoredPoint{Score: float32(score), Payload: pv}
}

// --- multi-warehouse behaviour ---

func TestPointID_DiffersByWarehouse(t *testing.T) {
	a := pointID("p", "wh_a", "sales.orders")
	b := pointID("p", "wh_b", "sales.orders")
	def := pointID("p", "default", "sales.orders")
	if a == b || a == def || b == def {
		t.Fatalf("point ids must differ per warehouse: a=%s b=%s default=%s", a, b, def)
	}
	// Stable/idempotent for the same inputs.
	if a != pointID("p", "wh_a", "sales.orders") {
		t.Error("point id not stable")
	}
}

func TestPayload_CarriesWarehouseID_AndLegacyFallback(t *testing.T) {
	in := TableBlurb{Table: "sales.orders", Dataset: "sales", Blurb: "b"}
	pv, err := pb.TryValueMap(payloadFromBlurb(in, "p", "wh_a"))
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if got := blurbFromPayload(pv); got.WarehouseID != "wh_a" {
		t.Errorf("warehouse_id round-trip = %q, want wh_a", got.WarehouseID)
	}
	// Legacy point without a warehouse_id resolves to the default warehouse.
	legacy, _ := pb.TryValueMap(map[string]interface{}{"table": "orders", "dataset": "sales"})
	if got := blurbFromPayload(legacy); got.WarehouseID != DefaultWarehouseID {
		t.Errorf("legacy payload warehouse_id = %q, want %q", got.WarehouseID, DefaultWarehouseID)
	}
}

func TestSearch_WarehouseFilter_BuildsCondition(t *testing.T) {
	c := newFakeClient()
	c.existing["decisionbox_schema_p"] = true
	r := NewWithClient(c)
	// Non-default warehouse → a strict must condition on warehouse_id.
	if _, err := r.Search(context.Background(), "p", []float64{1, 0}, SearchOpts{WarehouseFilter: "wh_a"}); err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(c.queryRequests) == 0 || c.queryRequests[0].Filter == nil {
		t.Fatal("expected a query filter for a warehouse-scoped search")
	}
	if len(c.queryRequests[0].Filter.Must) == 0 {
		t.Error("non-default warehouse filter should use a Must condition")
	}
	// Default warehouse → a Should (match "default" OR legacy is-empty).
	if _, err := r.Search(context.Background(), "p", []float64{1, 0}, SearchOpts{WarehouseFilter: DefaultWarehouseID}); err != nil {
		t.Fatalf("search default: %v", err)
	}
	last := c.queryRequests[len(c.queryRequests)-1]
	if last.Filter == nil || len(last.Filter.Should) != 2 {
		t.Errorf("default warehouse filter should have 2 Should conditions, got %+v", last.Filter)
	}
}

func TestDeleteWarehousePoints_FiltersByWarehouse(t *testing.T) {
	c := newFakeClient()
	c.existing["decisionbox_schema_p"] = true
	r := NewWithClient(c)
	if err := r.DeleteWarehousePoints(context.Background(), "p", "wh_a"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if len(c.deleteRequests) != 1 {
		t.Fatalf("expected 1 delete request, got %d", len(c.deleteRequests))
	}
	sel := c.deleteRequests[0].Points
	if sel == nil || sel.GetFilter() == nil {
		t.Fatal("delete must use a filter selector, not drop everything")
	}
	if len(sel.GetFilter().Must) == 0 {
		t.Error("non-default warehouse delete should use a Must condition")
	}
	// Missing collection → no-op, no delete issued.
	c2 := newFakeClient()
	if err := NewWithClient(c2).DeleteWarehousePoints(context.Background(), "p", "wh_a"); err != nil {
		t.Fatalf("delete on missing collection: %v", err)
	}
	if len(c2.deleteRequests) != 0 {
		t.Error("no delete should be issued when the collection is absent")
	}
}

func TestCountWarehousePoints(t *testing.T) {
	ctx := context.Background()

	t.Run("a missing collection is zero, not an error", func(t *testing.T) {
		c := newFakeClient()
		r := NewWithClient(c)
		got, err := r.CountWarehousePoints(ctx, "p1", "wh_a")
		if err != nil || got != 0 {
			t.Fatalf("got (%d, %v), want (0, nil) — a dropped collection is the state this reports", got, err)
		}
		if len(c.countRequests) != 0 {
			t.Fatal("must not count against a collection that does not exist")
		}
	})

	t.Run("counts with the same filter the delete uses", func(t *testing.T) {
		c := newFakeClient()
		c.existing[CollectionName("p1")] = true
		c.countResult = 1416
		r := NewWithClient(c)

		got, err := r.CountWarehousePoints(ctx, "p1", "wh_a")
		if err != nil {
			t.Fatalf("CountWarehousePoints: %v", err)
		}
		if got != 1416 {
			t.Fatalf("count = %d, want 1416", got)
		}
		if len(c.countRequests) != 1 {
			t.Fatalf("expected one count request, got %d", len(c.countRequests))
		}
		req := c.countRequests[0]
		if req.CollectionName != CollectionName("p1") {
			t.Errorf("collection = %q", req.CollectionName)
		}
		if !req.GetExact() {
			t.Error("the count must be exact: this decides whether a datasource has an index at all, and an estimate near zero is the one place it could answer wrongly")
		}
		if req.GetFilter() == nil || len(req.GetFilter().GetMust()) == 0 {
			t.Error("the count must be scoped to this datasource, or one warehouse's points would vouch for another's")
		}
	})

	// The primary's points include those written before warehouse ids existed.
	// A count that missed them would report an indexed datasource as empty and
	// rebuild it on every run.
	t.Run("the primary matches legacy points", func(t *testing.T) {
		c := newFakeClient()
		c.existing[CollectionName("p1")] = true
		c.countResult = 7
		r := NewWithClient(c)

		if _, err := r.CountWarehousePoints(ctx, "p1", ""); err != nil {
			t.Fatalf("CountWarehousePoints: %v", err)
		}
		if len(c.countRequests[0].GetFilter().GetShould()) == 0 {
			t.Error("the default datasource must also match points with no warehouse id, as DeleteWarehousePoints does")
		}
	})

	t.Run("requires a project", func(t *testing.T) {
		r := NewWithClient(newFakeClient())
		if _, err := r.CountWarehousePoints(ctx, "", "wh"); err == nil {
			t.Fatal("expected an error")
		}
	})
}

// The orphan sweep deletes the points of datasources a project no longer has,
// and protects every id it was told to keep.
//
// The filter is what this test is about: it is a must-not over the kept ids, so
// a point is removed only when it matches none of them. Asserted on the request
// rather than on a result, because a fake cannot tell you which points a
// filter would have matched.
func TestDeleteUnknownWarehousePoints(t *testing.T) {
	kept := func(req *pb.DeletePoints) map[string]bool {
		out := map[string]bool{}
		for _, c := range req.GetPoints().GetFilter().GetMustNot() {
			if m := c.GetField(); m != nil {
				out[m.GetMatch().GetKeyword()] = true
			}
			if c.GetIsEmpty() != nil {
				out["<empty>"] = true
			}
		}
		return out
	}

	t.Run("keeps what it is told to and removes the rest", func(t *testing.T) {
		f := newFakeClient()
		f.existing[CollectionName("p1")] = true
		f.countResult = 7
		r := NewWithClient(f)

		removed, err := r.DeleteUnknownWarehousePoints(context.Background(), "p1", []string{"wh_a", "wh_b"})
		if err != nil {
			t.Fatalf("DeleteUnknownWarehousePoints: %v", err)
		}
		if removed != 7 {
			t.Errorf("removed = %d, want 7", removed)
		}
		if len(f.deleteRequests) != 1 {
			t.Fatalf("expected one delete, got %d", len(f.deleteRequests))
		}
		got := kept(f.deleteRequests[0])
		if !got["wh_a"] || !got["wh_b"] {
			t.Errorf("both configured datasources must be protected: %v", got)
		}
		if got["<empty>"] {
			t.Error("legacy points belong to the default id, which is not among these — they are as orphaned as any other")
		}
	})

	t.Run("the default id also protects points written before ids existed", func(t *testing.T) {
		f := newFakeClient()
		f.existing[CollectionName("p1")] = true
		f.countResult = 1
		r := NewWithClient(f)

		if _, err := r.DeleteUnknownWarehousePoints(context.Background(), "p1", []string{"", "wh_b"}); err != nil {
			t.Fatalf("DeleteUnknownWarehousePoints: %v", err)
		}
		got := kept(f.deleteRequests[0])
		if !got[DefaultWarehouseID] {
			t.Errorf("an empty id normalises to the default one: %v", got)
		}
		if !got["<empty>"] {
			t.Error("a project that still has its original datasource must keep the points written before ids existed")
		}
	})

	t.Run("nothing to remove writes nothing", func(t *testing.T) {
		f := newFakeClient()
		f.existing[CollectionName("p1")] = true
		f.countResult = 0
		r := NewWithClient(f)

		removed, err := r.DeleteUnknownWarehousePoints(context.Background(), "p1", []string{"wh_a"})
		if err != nil || removed != 0 {
			t.Fatalf("removed = %d, err = %v", removed, err)
		}
		if len(f.deleteRequests) != 0 {
			t.Error("an ordinary run with no orphans must not write to the store at all")
		}
	})

	t.Run("an empty keep set is refused", func(t *testing.T) {
		f := newFakeClient()
		f.existing[CollectionName("p1")] = true
		f.countResult = 99
		r := NewWithClient(f)

		if _, err := r.DeleteUnknownWarehousePoints(context.Background(), "p1", nil); err == nil {
			t.Fatal("an empty keep set must be refused, not read as 'keep nothing'")
		}
		if len(f.deleteRequests) != 0 {
			t.Fatal("a project always has a primary, so an empty set is a caller that failed to read it — nothing may be deleted")
		}
	})

	t.Run("a missing collection is not an error", func(t *testing.T) {
		f := newFakeClient()
		r := NewWithClient(f)
		removed, err := r.DeleteUnknownWarehousePoints(context.Background(), "p1", []string{"wh_a"})
		if err != nil || removed != 0 {
			t.Fatalf("removed = %d, err = %v", removed, err)
		}
	})
}
