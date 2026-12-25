//go:build integration

package discovery

import (
	"context"
	"testing"
	"time"

	"github.com/testcontainers/testcontainers-go"
	tcmongo "github.com/testcontainers/testcontainers-go/modules/mongodb"

	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai/schema_retrieve"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
)

// What this file covers, against a real MongoDB: the completeness check that
// decides whether an index run may keep what is already indexed.
//
// It is not reachable by a mock, because the failure it exists to prevent is a
// property of the STORE. MongoDB's TTL deletes documents one at a time, so a
// reap — or an interrupted touch that left some of a datasource's rows dated
// earlier than their siblings — can leave half a datasource behind, and a half
// cache reads as a complete one to every consumer. V1 shipped with that limit
// documented in its own CHANGELOG and could not close it; this check is what
// closes it, and what makes this version's skip safe to have at all.
//
// A fingerprint match over half a cache would finish `ready` having rebuilt
// nothing.

func skipTestMongo(t *testing.T) (*database.DB, func()) {
	t.Helper()
	ctx := context.Background()
	container, err := tcmongo.Run(ctx, "mongo:7.0")
	if err != nil {
		t.Fatalf("start mongo container: %v", err)
	}
	uri, err := container.ConnectionString(ctx)
	if err != nil {
		t.Fatalf("mongo connection string: %v", err)
	}
	cfg := gomongo.DefaultConfig()
	cfg.URI = uri
	cfg.Database = "schema_index_skip_test"
	client, err := gomongo.NewClient(ctx, cfg)
	if err != nil {
		t.Fatalf("connect mongo: %v", err)
	}
	return database.New(client), func() {
		_ = client.Disconnect(ctx)
		_ = testcontainers.TerminateContainer(container)
	}
}

// indexedProject seeds a datasource that has been indexed: its schemas cached,
// its structure recorded, and points in the vector store.
type indexedProject struct {
	db       *database.DB
	cache    *database.SchemaCacheRepository
	prints   *database.SchemaFingerprintRepository
	changes  *database.SchemaChangeRepository
	qdrant   *fakeQdrant
	schemas  map[string]models.TableSchema
	read     StructureRead
	indexer  *SchemaIndexer
	discover *stubSchemaSource
}

const (
	skipProject   = "proj-skip"
	skipWarehouse = "wh_a"
	skipHash      = "cfg-1"
	skipBlurb     = "anthropic/haiku"
	skipEmbed     = "openai/embed"
	// The identity the seeded index was built under. Both halves of every
	// reuse check have to be supplied here or the run declines for a reason
	// that has nothing to do with what the test is about — an identity that
	// cannot be established is not a match for another that cannot either.
	skipCred = "cred-1"
)

func seedIndexedProject(t *testing.T, db *database.DB) *indexedProject {
	t.Helper()
	ctx := context.Background()

	read := StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "FLOAT64")),
		tbl("sales.items", col("sku", "STRING")),
		tbl("sales.customers", col("id", "INT64"), col("email", "STRING")),
	}}
	schemas := map[string]models.TableSchema{}
	for _, tc := range read.Tables {
		cols := make([]models.ColumnInfo, 0, len(tc.Columns))
		for _, c := range tc.Columns {
			cols = append(cols, models.ColumnInfo{Name: c.Name, Type: c.Type})
		}
		schemas[tc.Key] = models.TableSchema{TableName: tc.Key, Columns: cols}
	}

	cache := database.NewSchemaCacheRepository(db)
	if err := cache.Save(ctx, skipProject, skipWarehouse, skipHash, schemas); err != nil {
		t.Fatalf("seed cache: %v", err)
	}

	prints := database.NewSchemaFingerprintRepository(db)
	fp := read.Fingerprint()
	if err := prints.Save(ctx, &models.SchemaFingerprintEntry{
		ProjectID: skipProject, WarehouseID: skipWarehouse, WarehouseHash: skipHash,
		OverallHash: fp.Overall, TableHashes: fp.Tables, Source: fp.Source,
		BlurbModel: skipBlurb, EmbeddingModel: skipEmbed, RunID: "run-1",
		CredentialFingerprint: skipCred,
	}); err != nil {
		t.Fatalf("seed fingerprint: %v", err)
	}

	changes := database.NewSchemaChangeRepository(db)
	q := &fakeQdrant{points: uint64(len(schemas)), existing: true}
	discover := &stubSchemaSource{result: schemas}

	return &indexedProject{
		db: db, cache: cache, prints: prints, changes: changes, qdrant: q,
		schemas: schemas, read: read, discover: discover,
		indexer: &SchemaIndexer{
			Discovery:     discover,
			Blurber:       workingBlurber(t),
			Embedder:      &stubEmbedder{dim: 3, model: skipEmbed},
			Retriever:     schema_retrieve.NewWithClient(q),
			Cache:         cache,
			Fingerprinter: &stubFingerprinter{read: read},
			Fingerprints:  prints,
			Changes:       changes,
			WarehouseHash: skipHash,
			WarehouseID:   skipWarehouse,
		},
	}
}

func (p *indexedProject) build(t *testing.T) *Stats {
	t.Helper()
	stats, err := p.indexer.BuildIndex(context.Background(), IndexOptions{
		ProjectID: skipProject, RunID: "run-2", BlurbModelLabel: skipBlurb,
		CredentialFingerprint: skipCred,
	})
	if err != nil {
		t.Fatalf("BuildIndex: %v", err)
	}
	return stats
}

// The baseline: everything consistent, so the run keeps the index.
func TestIntegration_SchemaIndex_ReusesAConsistentIndex(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p := seedIndexedProject(t, db)

	stats := p.build(t)
	if stats.Outcome != models.SchemaIndexOutcomeReused || stats.Reason != ReasonUnchanged {
		t.Fatalf("outcome = %q reason = %q, want a reused index", stats.Outcome, stats.Reason)
	}
	if p.discover.calls() != 0 {
		t.Error("a reused index must not re-read the warehouse")
	}
	if p.qdrant.upserts != 0 || p.qdrant.deletes != 0 {
		t.Error("a reused index must not touch the vector store")
	}
}

// THE TEST THIS FILE EXISTS FOR.
//
// Delete a subset of the datasource's cache rows — which is exactly what an
// interrupted TTL sweep leaves behind — keep the recorded structure, and run
// the index. It must perform the full rebuild rather than finish `ready` over
// half a cache.
func TestIntegration_SchemaIndex_NeverSkipsAPartialCache(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p := seedIndexedProject(t, db)
	ctx := context.Background()

	// One row goes, as the reaper takes them: individually.
	res, err := db.Collection(database.CollectionSchemaCache).DeleteOne(ctx, bson.M{
		"project_id": skipProject,
		"schema_key": "sales.items",
	})
	if err != nil || res.DeletedCount != 1 {
		t.Fatalf("delete one cache row: %v (deleted %d)", err, res.DeletedCount)
	}

	// Everything else still says this datasource is fine: the structure has not
	// moved, the models are the same, and the points are all there. Only the
	// cache is short, and only a comparison against the recorded structure can
	// see it.
	stats := p.build(t)

	if stats.Outcome != models.SchemaIndexOutcomeReused {
		// expected
	} else {
		t.Fatal("a partial cache was skipped: the run finished ready having rebuilt nothing, which is the failure V1 documented and could not close")
	}
	if stats.Reason != ReasonCacheIncomplete {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonCacheIncomplete)
	}
	if p.discover.calls() != 1 {
		t.Errorf("the rebuild must re-read the warehouse: %d discovery calls", p.discover.calls())
	}
	if p.qdrant.upserts == 0 {
		t.Error("the rebuild must rewrite the points")
	}

	// And the rebuild restored the cache, so the NEXT run can reuse it again:
	// the check is self-healing rather than a permanent refusal.
	keys, err := p.cache.CachedKeys(ctx, skipProject, skipWarehouse, skipHash)
	if err != nil {
		t.Fatalf("CachedKeys: %v", err)
	}
	if len(keys) != len(p.schemas) {
		t.Fatalf("after the rebuild the cache holds %d keys, want %d", len(keys), len(p.schemas))
	}
}

// An EMPTY cache rebuilds too, and is reported as the ordinary thing it is
// rather than as a datasource that went missing. Three routine actions produce
// it: an operator clearing the cache, a table-scope change, and the idle
// retention reclaiming an unused project.
func TestIntegration_SchemaIndex_AnEmptyCacheIsNotAPartialOne(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p := seedIndexedProject(t, db)
	ctx := context.Background()

	if _, err := db.Collection(database.CollectionSchemaCache).DeleteMany(ctx, bson.M{
		"project_id": skipProject,
	}); err != nil {
		t.Fatalf("clear the cache: %v", err)
	}

	stats := p.build(t)
	if stats.Reason != ReasonCacheEmpty {
		t.Fatalf("reason = %q, want %q — a cleared cache is not a split one", stats.Reason, ReasonCacheEmpty)
	}
	if p.discover.calls() != 1 {
		t.Error("the rebuild must re-read the warehouse")
	}
}

// The recorded structure deliberately OUTLIVES the cache it describes. Without
// that, a cleared cache and a changed warehouse would be the same observation,
// and the check above could not be made at all.
func TestIntegration_SchemaIndex_TheRecordOutlivesTheCache(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p := seedIndexedProject(t, db)
	ctx := context.Background()

	// Invalidate drops every cache row for the project, as the operator's
	// Clear schema cache does.
	if err := p.cache.Invalidate(ctx, skipProject); err != nil {
		t.Fatalf("Invalidate: %v", err)
	}
	stored, err := p.prints.Find(ctx, skipProject, skipWarehouse, skipHash)
	if err != nil || stored == nil {
		t.Fatalf("the recorded structure must survive a cleared cache: (%v, %v)", stored, err)
	}
	if stored.OverallHash != p.read.Fingerprint().Overall {
		t.Fatal("the recorded structure must be unchanged by a cache clear")
	}
}

// A changed structure records exactly one change, with the column-level detail
// read from the cache — which is where the previous columns actually live.
func TestIntegration_SchemaIndex_RecordsTheChangeWithItsColumns(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p := seedIndexedProject(t, db)
	ctx := context.Background()

	// The warehouse now reports a retyped column, a new table and one gone.
	moved := StructureRead{Source: FingerprintSourceBulk, Tables: []TableStructure{
		tbl("sales.orders", col("id", "INT64"), col("total", "STRING")),
		tbl("sales.customers", col("id", "INT64"), col("email", "STRING")),
		tbl("sales.refunds", col("id", "INT64")),
	}}
	p.indexer.Fingerprinter = &stubFingerprinter{read: moved}
	rebuilt := map[string]models.TableSchema{}
	for _, tc := range moved.Tables {
		rebuilt[tc.Key] = models.TableSchema{TableName: tc.Key}
	}
	p.discover.result = rebuilt

	stats := p.build(t)
	if stats.Reason != ReasonStructureChanged {
		t.Fatalf("reason = %q, want %q", stats.Reason, ReasonStructureChanged)
	}

	var recs []models.SchemaChangeRecord
	cur, err := db.Collection(database.CollectionSchemaChanges).Find(ctx, bson.M{"project_id": skipProject})
	if err != nil {
		t.Fatalf("read change records: %v", err)
	}
	if err := cur.All(ctx, &recs); err != nil {
		t.Fatalf("decode change records: %v", err)
	}
	if len(recs) != 1 {
		t.Fatalf("expected exactly one change record, got %d", len(recs))
	}
	rec := recs[0]
	if len(rec.AddedTables) != 1 || rec.AddedTables[0] != "sales.refunds" {
		t.Errorf("added = %v", rec.AddedTables)
	}
	if len(rec.RemovedTables) != 1 || rec.RemovedTables[0] != "sales.items" {
		t.Errorf("removed = %v", rec.RemovedTables)
	}
	if len(rec.RetypedTables) != 1 || rec.RetypedTables[0].Table != "sales.orders" {
		t.Fatalf("retyped = %+v", rec.RetypedTables)
	}
	cols := rec.RetypedTables[0]
	if cols.ColumnsUnknown {
		t.Fatal("the previous columns were in the cache, so they must not be reported as unknown")
	}
	if len(cols.RetypedColumns) != 1 {
		t.Fatalf("retyped columns = %+v", cols.RetypedColumns)
	}
	if c := cols.RetypedColumns[0]; c.Name != "total" || c.From != "FLOAT64" || c.To != "STRING" {
		t.Errorf("retyped column = %+v, want total FLOAT64 -> STRING", c)
	}
	if rec.PreviousComputedAt.IsZero() {
		t.Error("the record must say how long the change could have been waiting")
	}

	// The newly recorded structure is the one just read, so the next run
	// compares like for like and does not report the same change twice.
	stored, err := p.prints.Find(ctx, skipProject, skipWarehouse, skipHash)
	if err != nil || stored == nil {
		t.Fatalf("Find: (%v, %v)", stored, err)
	}
	if stored.OverallHash != moved.Fingerprint().Overall {
		t.Fatal("the recorded structure must be the one that was read")
	}
	if stored.ComputedAt.Before(time.Now().Add(-time.Hour)) {
		t.Error("computed_at must be stamped at the read")
	}
}
