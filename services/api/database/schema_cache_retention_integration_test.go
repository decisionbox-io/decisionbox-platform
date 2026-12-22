//go:build integration

package database

import (
	"context"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// Integration tests for the schema cache's retention, against a live Mongo.
//
// Two things here can only be checked against a real server: what Mongo does
// when a release wants an index whose name is already taken by a TTL, and
// whether a boot leaves the collection in the state the next boot expects.
// Both are upgrade behaviour — they are correct or not on somebody's live
// deployment, and nowhere else.

const retentionTestCollection = "project_schema_cache"

// schemaIndexesFor returns the declared indexes for one collection, so a test
// can create exactly what a boot creates without restating them.
func schemaIndexesFor(t *testing.T, name string) []mongo.IndexModel {
	t.Helper()
	for _, col := range schema {
		if col.Name == name {
			return col.Indexes
		}
	}
	t.Fatalf("no schema entry for collection %q", name)
	return nil
}

func indexSpec(t *testing.T, col *mongo.Collection, name string) *mongo.IndexSpecification {
	t.Helper()
	specs, err := col.Indexes().ListSpecifications(context.Background())
	if err != nil {
		t.Fatalf("list index specifications: %v", err)
	}
	for _, s := range specs {
		if s != nil && s.Name == name {
			return s
		}
	}
	return nil
}

// dropCachedAtIndexes removes whatever index currently sits on cached_at, so
// a test can put the pre-upgrade one back.
func dropCachedAtIndexes(t *testing.T, col *mongo.Collection) {
	t.Helper()
	ctx := context.Background()
	specs, err := col.Indexes().ListSpecifications(ctx)
	if err != nil {
		t.Fatalf("list index specifications: %v", err)
	}
	for _, s := range specs {
		if s == nil || !indexKeyEquals(s.KeysDocument, bson.D{{Key: "cached_at", Value: 1}}) {
			continue
		}
		if _, err := col.Indexes().DropOne(ctx, s.Name); err != nil {
			t.Fatalf("drop %s: %v", s.Name, err)
		}
	}
}

// The upgrade. A deployment that has already booted carries the 7-day reaper
// on cached_at; the next start has to retire it, and the start after that has
// to leave the ordinary index alone.
func TestInteg_InitDatabase_RetiresTheLegacyCachedAtTTL(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection(retentionTestCollection)

	// --- the pre-upgrade world ---
	dropCachedAtIndexes(t, col)
	if _, err := col.Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys:    bson.D{{Key: "cached_at", Value: 1}},
		Options: options.Index().SetExpireAfterSeconds(7 * 24 * 60 * 60),
	}); err != nil {
		t.Fatalf("recreate the legacy TTL: %v", err)
	}
	legacy := indexSpec(t, col, "cached_at_1")
	if legacy == nil || legacy.ExpireAfterSeconds == nil {
		t.Fatal("the legacy TTL is not in place — the test is not reproducing the old world")
	}

	// The drop is load-bearing, not tidiness: while the TTL holds the name,
	// this release's ordinary index on the same key cannot be created at all.
	// Asserted so a future change that drops the drop fails here rather than
	// on a deployment's next restart.
	if _, err := col.Indexes().CreateMany(ctx, schemaIndexesFor(t, retentionTestCollection)); err == nil {
		t.Error("creating this release's indexes over the legacy TTL succeeded; the retirement step would be dead code")
	} else if !isIndexOptionsConflict(err) {
		t.Errorf("expected IndexOptionsConflict (85) over the legacy TTL, got %v", err)
	}

	// --- the upgrade boot ---
	if err := InitDatabase(ctx, testDB); err != nil {
		t.Fatalf("InitDatabase over the legacy TTL: %v", err)
	}
	after := indexSpec(t, col, "cached_at_1")
	if after == nil {
		t.Fatal("cached_at is no longer indexed; /cache-info and the schema editor cutoff both sort on it")
	}
	if after.ExpireAfterSeconds != nil {
		t.Fatalf("the reaper is still armed: cached_at_1 expireAfterSeconds = %d", *after.ExpireAfterSeconds)
	}
	idle := indexSpec(t, col, schemaCacheIdleTTLIndexName)
	if idle == nil || idle.ExpireAfterSeconds == nil {
		t.Fatal("the idle retention TTL on last_used_at was not created")
	}

	// --- and the boot after it ---
	if err := InitDatabase(ctx, testDB); err != nil {
		t.Fatalf("second InitDatabase: %v", err)
	}
	second := indexSpec(t, col, "cached_at_1")
	if second == nil {
		t.Fatal("the second boot dropped cached_at_1 and did not put it back")
	}
	if second.ExpireAfterSeconds != nil {
		t.Fatalf("the second boot armed a reaper on cached_at: %d", *second.ExpireAfterSeconds)
	}
}

// Changing the setting has to change the index. Mongo refuses to edit an
// index's options in place, so without the drop-and-recreate an edited
// SCHEMA_CACHE_IDLE_RETENTION would fail every boot instead of taking effect.
func TestInteg_SchemaCache_EnsureIndexes_RetentionChangeRecreatesTheTTL(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection(retentionTestCollection)

	t.Setenv(schemaCacheIdleRetentionEnv, "48h")
	first := NewSchemaCacheRepository(testDB)
	if got := first.IdleRetention(); got != 48*time.Hour {
		t.Fatalf("configured retention = %s, want 48h", got)
	}
	if err := first.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes at 48h: %v", err)
	}
	spec := indexSpec(t, col, schemaCacheIdleTTLIndexName)
	if spec == nil || spec.ExpireAfterSeconds == nil || *spec.ExpireAfterSeconds != 48*60*60 {
		t.Fatalf("TTL after the first run = %+v, want expireAfterSeconds 172800", spec)
	}

	// Idempotent at the same value — the common boot, and not a drop.
	if err := first.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes again at 48h: %v", err)
	}

	t.Setenv(schemaCacheIdleRetentionEnv, "72h")
	changed := NewSchemaCacheRepository(testDB)
	if err := changed.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes after the retention changed: %v", err)
	}
	spec = indexSpec(t, col, schemaCacheIdleTTLIndexName)
	if spec == nil || spec.ExpireAfterSeconds == nil || *spec.ExpireAfterSeconds != 72*60*60 {
		t.Fatalf("TTL after the change = %+v, want expireAfterSeconds 259200", spec)
	}

	// Leave the collection as a normal boot would.
	t.Setenv(schemaCacheIdleRetentionEnv, "")
	if err := NewSchemaCacheRepository(testDB).EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes back at the default: %v", err)
	}
}

// A row written before last_used_at existed is dated from its index time. A
// TTL index ignores a document whose field is missing, so without this such a
// cache would be exempt from the reaper for good.
func TestInteg_SchemaCache_EnsureIndexes_DatesPreExistingRows(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection(retentionTestCollection)

	indexedAt := time.Date(2026, 11, 2, 9, 30, 0, 0, time.UTC)
	usedAt := time.Date(2026, 12, 20, 9, 30, 0, 0, time.UTC)
	const project = "proj-backfill-integ"
	t.Cleanup(func() {
		if _, err := col.DeleteMany(ctx, bson.M{"project_id": project}); err != nil {
			t.Logf("cleanup: %v", err)
		}
	})

	if _, err := col.InsertMany(ctx, []interface{}{
		// A pre-upgrade table row and its datasource's catalog row.
		bson.M{"project_id": project, "warehouse_id": "default", "warehouse_hash": "h1", "schema_key": "dbo.orders", "cached_at": indexedAt},
		bson.M{"project_id": project, "warehouse_id": "default", "warehouse_hash": "h1", "entry_kind": "catalog", "refs": bson.A{"sessions"}, "cached_at": indexedAt},
		// A row written by this release, which must not be re-dated.
		bson.M{"project_id": project, "warehouse_id": "ga", "warehouse_hash": "h2", "schema_key": "dbo.items", "cached_at": indexedAt, "last_used_at": usedAt},
	}); err != nil {
		t.Fatalf("seed pre-upgrade rows: %v", err)
	}

	if err := NewSchemaCacheRepository(testDB).EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes: %v", err)
	}

	cur, err := col.Find(ctx, bson.M{"project_id": project})
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	defer func() { _ = cur.Close(ctx) }()
	var rows []struct {
		WarehouseID string    `bson:"warehouse_id"`
		SchemaKey   string    `bson:"schema_key"`
		EntryKind   string    `bson:"entry_kind"`
		CachedAt    time.Time `bson:"cached_at"`
		LastUsedAt  time.Time `bson:"last_used_at"`
	}
	if err := cur.All(ctx, &rows); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("got %d rows, want 3", len(rows))
	}
	for _, r := range rows {
		switch {
		case r.WarehouseID == "ga":
			if !r.LastUsedAt.Equal(usedAt) {
				t.Errorf("an already-stamped row was re-dated: last_used_at = %s, want %s", r.LastUsedAt, usedAt)
			}
		default:
			if !r.LastUsedAt.Equal(indexedAt) {
				t.Errorf("row %q/%q: last_used_at = %s, want its index time %s", r.SchemaKey, r.EntryKind, r.LastUsedAt, indexedAt)
			}
		}
	}

	// Self-retiring: a second run has nothing left to match.
	if n, err := col.CountDocuments(ctx, bson.M{"project_id": project, "last_used_at": bson.M{"$exists": false}}); err != nil {
		t.Fatalf("count unstamped: %v", err)
	} else if n != 0 {
		t.Fatalf("%d rows are still unstamped and so exempt from the reaper", n)
	}
}
