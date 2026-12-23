//go:build integration

package database

import (
	"context"
	"errors"
	"sync"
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
func TestInteg_SchemaCache_BackfillDatesPreExistingRows(t *testing.T) {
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

	repo := NewSchemaCacheRepository(testDB)
	if err := repo.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes: %v", err)
	}
	if err := repo.BackfillLastUsedAt(ctx); err != nil {
		t.Fatalf("BackfillLastUsedAt: %v", err)
	}

	// Keyed by datasource + what the row is, because a catalog row carries no
	// schema_key at all and the two kinds have to be told apart.
	stamps := func() map[string]time.Time {
		t.Helper()
		cur, err := col.Find(ctx, bson.M{"project_id": project})
		if err != nil {
			t.Fatalf("read back: %v", err)
		}
		defer func() { _ = cur.Close(ctx) }()
		var rows []struct {
			WarehouseID string    `bson:"warehouse_id"`
			SchemaKey   string    `bson:"schema_key"`
			EntryKind   string    `bson:"entry_kind"`
			LastUsedAt  time.Time `bson:"last_used_at"`
		}
		if err := cur.All(ctx, &rows); err != nil {
			t.Fatalf("decode: %v", err)
		}
		out := make(map[string]time.Time, len(rows))
		for _, r := range rows {
			what := r.SchemaKey
			if r.EntryKind != "" {
				what = r.EntryKind
			}
			out[r.WarehouseID+"/"+what] = r.LastUsedAt
		}
		return out
	}

	got := stamps()
	want := map[string]time.Time{
		// Dated from when they were indexed: idle ever since.
		"default/dbo.orders": indexedAt,
		"default/catalog":    indexedAt,
		// Already stamped by this release, so not re-dated.
		"ga/dbo.items": usedAt,
	}
	if len(got) != len(want) {
		t.Fatalf("read back %d rows (%v), want %d", len(got), got, len(want))
	}
	for key, at := range want {
		if !got[key].Equal(at) {
			t.Errorf("row %q: last_used_at = %s, want %s", key, got[key], at)
		}
	}

	// Self-retiring: nothing of this project is left unstamped, and a second
	// run changes nothing — which is what makes every boot after the migration
	// a lookup that finds nothing rather than a write over every cached row.
	// Scoped to this project on purpose: other tests in this package seed raw
	// rows with no last_used_at, which no write path in the product does.
	if n, err := col.CountDocuments(ctx, bson.M{"project_id": project, "last_used_at": bson.M{"$exists": false}}); err != nil {
		t.Fatalf("count unstamped: %v", err)
	} else if n != 0 {
		t.Fatalf("%d rows are still unstamped and so exempt from the reaper", n)
	}
	if err := repo.BackfillLastUsedAt(ctx); err != nil {
		t.Fatalf("BackfillLastUsedAt a second time: %v", err)
	}
	for key, at := range stamps() {
		if !at.Equal(got[key]) {
			t.Errorf("a second run re-dated %q: %s → %s", key, got[key], at)
		}
	}
}

// Replicas of the same release boot together after a retention change. Each
// one sees IndexOptionsConflict before any of them has dropped the index, so
// all but one find it already gone when they get there — which must be the
// normal outcome it is, not a failed boot that crash-restarts the replica
// until it wins a race.
func TestInteg_SchemaCache_EnsureIndexes_ConcurrentReplicasAgree(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection(retentionTestCollection)

	t.Setenv(schemaCacheIdleRetentionEnv, "96h")
	// Two, which is the shape a rolling restart after a retention change
	// actually has. A larger herd is not a property this boot path promises
	// anywhere — the legacy index drops above it have the same exposure, and
	// the deployment guide says to keep one API replica through an upgrade.
	const replicas = 2
	errs := make(chan error, replicas)
	var start sync.WaitGroup
	start.Add(1)
	for i := 0; i < replicas; i++ {
		repo := NewSchemaCacheRepository(testDB)
		go func() {
			start.Wait()
			errs <- repo.EnsureIndexes(ctx)
		}()
	}
	start.Done()
	for i := 0; i < replicas; i++ {
		if err := <-errs; err != nil {
			t.Errorf("replica %d failed its boot: %v", i, err)
		}
	}

	spec := indexSpec(t, col, schemaCacheIdleTTLIndexName)
	if spec == nil || spec.ExpireAfterSeconds == nil || *spec.ExpireAfterSeconds != 96*60*60 {
		t.Fatalf("TTL after the concurrent boots = %+v, want expireAfterSeconds 345600", spec)
	}

	t.Setenv(schemaCacheIdleRetentionEnv, "")
	if err := NewSchemaCacheRepository(testDB).EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes back at the default: %v", err)
	}
}

// The decision the concurrent case rests on, exercised directly rather than
// by winning a race: a failed reconciliation is a success when the index
// already carries the retention this process wanted, and the failure it looks
// like when it does not.
func TestInteg_SchemaCache_IdleTTLSettledBy(t *testing.T) {
	ctx := context.Background()

	t.Setenv(schemaCacheIdleRetentionEnv, "120h")
	repo := NewSchemaCacheRepository(testDB)
	if err := repo.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes at 120h: %v", err)
	}

	cause := errors.New("recreate schema cache idle TTL index: index build aborted")
	if err := repo.idleTTLSettledBy(ctx, cause); err != nil {
		t.Errorf("settled = %v, want nil — the index already carries 120h", err)
	}

	// A different retention is not this process's answer, however it got there.
	t.Setenv(schemaCacheIdleRetentionEnv, "240h")
	other := NewSchemaCacheRepository(testDB)
	if err := other.idleTTLSettledBy(ctx, cause); !errors.Is(err, cause) {
		t.Errorf("settled = %v, want the cause returned — the index carries 120h, not 240h", err)
	}

	t.Setenv(schemaCacheIdleRetentionEnv, "")
	if err := NewSchemaCacheRepository(testDB).EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes back at the default: %v", err)
	}
}

// The acceptance criterion itself, observed rather than inferred: MongoDB
// deletes the cache of a datasource nothing has used, and spares the one a run
// touched. Everything else in this file checks the index DEFINITION and the
// stamping; this is the only test that waits for the reaper to run and looks
// at what it did.
//
// The TTL monitor wakes once a minute by default, which is most of a minute of
// nothing. ttlMonitorSleepSecs cuts that to a second where the server lets us
// set it, and the poll below tolerates either.
func TestInteg_SchemaCache_ReaperTakesTheIdleDatasourceAndSparesTheUsedOne(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection(retentionTestCollection)
	const project = "proj-reaper-integ"

	admin := col.Database().Client().Database("admin")
	if err := admin.RunCommand(ctx, bson.D{
		{Key: "setParameter", Value: 1}, {Key: "ttlMonitorSleepSecs", Value: 1},
	}).Err(); err != nil {
		t.Logf("could not speed up the TTL monitor (%v); falling back to its default minute", err)
	} else {
		t.Cleanup(func() {
			_ = admin.RunCommand(ctx, bson.D{
				{Key: "setParameter", Value: 1}, {Key: "ttlMonitorSleepSecs", Value: 60},
			}).Err()
		})
	}

	t.Cleanup(func() {
		if _, err := col.DeleteMany(ctx, bson.M{"project_id": project}); err != nil {
			t.Logf("cleanup: %v", err)
		}
	})

	// An hour's retention, and both datasources last used two hours ago: as
	// things stand the reaper is entitled to take all of it.
	t.Setenv(schemaCacheIdleRetentionEnv, "1h")
	repo := NewSchemaCacheRepository(testDB)
	if err := repo.EnsureIndexes(ctx); err != nil {
		t.Fatalf("EnsureIndexes at 1h: %v", err)
	}
	t.Cleanup(func() {
		t.Setenv(schemaCacheIdleRetentionEnv, "")
		if err := NewSchemaCacheRepository(testDB).EnsureIndexes(ctx); err != nil {
			t.Logf("restore the default retention: %v", err)
		}
	})

	idle := time.Now().UTC().Add(-2 * time.Hour)
	if _, err := col.InsertMany(ctx, []interface{}{
		bson.M{"project_id": project, "warehouse_id": "used", "warehouse_hash": "h", "schema_key": "dbo.orders", "cached_at": idle, "last_used_at": idle},
		bson.M{"project_id": project, "warehouse_id": "used", "warehouse_hash": "h", "entry_kind": "catalog", "refs": bson.A{"sessions"}, "cached_at": idle, "last_used_at": idle},
		bson.M{"project_id": project, "warehouse_id": "idle", "warehouse_hash": "h", "schema_key": "dbo.events", "cached_at": idle, "last_used_at": idle},
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	// A run needs the first datasource. This is the whole mechanism: the API
	// owns the index, the agent owns the write, and the only thing standing
	// between this datasource and the reaper is that stamp moving.
	if _, err := col.UpdateMany(ctx,
		bson.M{"project_id": project, "warehouse_id": "used", "warehouse_hash": "h"},
		bson.M{"$set": bson.M{"last_used_at": time.Now().UTC()}},
	); err != nil {
		t.Fatalf("touch the used datasource: %v", err)
	}

	count := func(datasource string) int64 {
		t.Helper()
		n, err := col.CountDocuments(ctx, bson.M{"project_id": project, "warehouse_id": datasource})
		if err != nil {
			t.Fatalf("count %s: %v", datasource, err)
		}
		return n
	}

	deadline := time.Now().Add(90 * time.Second)
	for count("idle") > 0 && time.Now().Before(deadline) {
		time.Sleep(time.Second)
	}

	if n := count("idle"); n != 0 {
		t.Errorf("the untouched datasource still has %d rows — nothing was reaped", n)
	}
	// Both of them: the tables AND the catalog row, which is the half a
	// filtered touch would have left behind for the reaper.
	if n := count("used"); n != 2 {
		t.Errorf("the touched datasource has %d rows, want 2 — its cache was reaped under a run that was using it", n)
	}
}
