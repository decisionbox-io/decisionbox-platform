//go:build integration

package database

import (
	"context"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
)

// Integration tests for Touch — the write that makes the cache's retention run
// from the last USE rather than the last index.
//
// Against a live Mongo because what has to be right is the filter: which rows
// a touch moves and, just as much, which it leaves. A touch that misses some
// of a datasource's rows is the worst outcome available here — the reaper
// takes whatever was left behind, and a cache missing some of its rows still
// reads as a complete one to every consumer.

const touchTestProject = "proj-touch-integ"

// lastUsedAtOf reads back the stamp on every row of a project, keyed by a
// label the test can recognise: the schema_key for a table row, "catalog:<ds>"
// for a catalog row.
func lastUsedAtOf(t *testing.T, db *DB, projectID string) map[string]time.Time {
	t.Helper()
	ctx := context.Background()
	cur, err := db.Collection(CollectionSchemaCache).Find(ctx, bson.M{"project_id": projectID})
	if err != nil {
		t.Fatalf("read back rows: %v", err)
	}
	defer func() { _ = cur.Close(ctx) }()

	out := map[string]time.Time{}
	for cur.Next(ctx) {
		var row struct {
			WarehouseID   string    `bson:"warehouse_id"`
			WarehouseHash string    `bson:"warehouse_hash"`
			SchemaKey     string    `bson:"schema_key"`
			EntryKind     string    `bson:"entry_kind"`
			LastUsedAt    time.Time `bson:"last_used_at"`
		}
		if err := cur.Decode(&row); err != nil {
			t.Fatalf("decode row: %v", err)
		}
		label := row.WarehouseID + "@" + row.WarehouseHash + "/" + row.SchemaKey
		if row.EntryKind == catalogEntryKind {
			label = row.WarehouseID + "@" + row.WarehouseHash + "/catalog"
		}
		out[label] = row.LastUsedAt
	}
	if err := cur.Err(); err != nil {
		t.Fatalf("cursor: %v", err)
	}
	return out
}

// A datasource's rows move together — its tables and, for a catalog-shaped
// one, its catalog row — and nothing else in the collection moves with them.
func TestAgentInteg_SchemaCache_Touch_MovesEveryRowOfOneDatasourceOnly(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	r := NewSchemaCacheRepository(db)
	col := db.Collection(CollectionSchemaCache)

	stale := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	// Written directly rather than through Save: a save clears the whole
	// datasource first, so the states that matter here — a datasource whose
	// config hash has since moved, and two datasources of one project — can
	// only be assembled by hand.
	rows := []interface{}{
		// The datasource about to be used: two tables at the current hash.
		SchemaCacheEntry{ProjectID: touchTestProject, WarehouseID: "default", WarehouseHash: "h-now", SchemaKey: "dbo.orders", CachedAt: stale, LastUsedAt: stale},
		SchemaCacheEntry{ProjectID: touchTestProject, WarehouseID: "default", WarehouseHash: "h-now", SchemaKey: "dbo.customers", CachedAt: stale, LastUsedAt: stale},
		// Its own rows from a previous configuration. Nothing reads these —
		// the hash is how a cache is invalidated — so a use must not renew
		// their lease.
		SchemaCacheEntry{ProjectID: touchTestProject, WarehouseID: "default", WarehouseHash: "h-old", SchemaKey: "dbo.legacy", CachedAt: stale, LastUsedAt: stale},
		// A sibling datasource of the same project, untouched by this run.
		SchemaCacheEntry{ProjectID: touchTestProject, WarehouseID: "ds-b", WarehouseHash: "h-now", SchemaKey: "dbo.events", CachedAt: stale, LastUsedAt: stale},
		// Another project entirely.
		SchemaCacheEntry{ProjectID: "proj-touch-other", WarehouseID: "default", WarehouseHash: "h-now", SchemaKey: "dbo.orders", CachedAt: stale, LastUsedAt: stale},
	}
	if _, err := col.InsertMany(ctx, rows); err != nil {
		t.Fatalf("seed table rows: %v", err)
	}
	// And a catalog-shaped datasource, whose single row is the whole of its
	// cache: if a touch filtered on entry_kind this row would never move and
	// the datasource would lapse while in daily use.
	if _, err := col.InsertOne(ctx, CatalogCacheEntry{
		ProjectID: touchTestProject, WarehouseID: "ds-catalog", WarehouseHash: "h-now",
		EntryKind: catalogEntryKind, Refs: []string{"sessions", "country"},
		CachedAt: stale, LastUsedAt: stale,
	}); err != nil {
		t.Fatalf("seed catalog row: %v", err)
	}

	// Truncated to milliseconds: BSON stores a date to that precision, so a
	// nanosecond-precision "before" is always a hair later than the stamp the
	// server wrote and every comparison fails by a rounding error.
	before := time.Now().UTC().Truncate(time.Millisecond)
	if err := r.Touch(ctx, touchTestProject, "default", "h-now"); err != nil {
		t.Fatalf("Touch the table-shaped datasource: %v", err)
	}
	if err := r.Touch(ctx, touchTestProject, "ds-catalog", "h-now"); err != nil {
		t.Fatalf("Touch the catalog-shaped datasource: %v", err)
	}

	moved := map[string]bool{
		"default@h-now/dbo.orders":    true,
		"default@h-now/dbo.customers": true,
		"ds-catalog@h-now/catalog":    true,
		"default@h-old/dbo.legacy":    false,
		"ds-b@h-now/dbo.events":       false,
	}
	got := lastUsedAtOf(t, db, touchTestProject)
	if len(got) != len(moved) {
		t.Fatalf("read back %d rows (%v), want %d", len(got), got, len(moved))
	}
	for label, shouldMove := range moved {
		at, ok := got[label]
		if !ok {
			t.Errorf("row %q is missing", label)
			continue
		}
		switch {
		case shouldMove && at.Before(before):
			t.Errorf("row %q did not slide: last_used_at = %s, want >= %s", label, at, before)
		case !shouldMove && !at.Equal(stale):
			t.Errorf("row %q slid and should not have: last_used_at = %s, want %s", label, at, stale)
		}
	}

	// The other project is a separate read — lastUsedAtOf scopes by project,
	// which is the point.
	other := lastUsedAtOf(t, db, "proj-touch-other")
	if at := other["default@h-now/dbo.orders"]; !at.Equal(stale) {
		t.Errorf("another project's row slid: last_used_at = %s, want %s", at, stale)
	}
}

// Touching a datasource with nothing cached is not an error. A caller only
// reaches it after a cache hit, but a concurrent clear is possible and the
// right answer to it is "nothing to do", not a failed run.
func TestAgentInteg_SchemaCache_Touch_ColdCacheIsNotAnError(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	r := NewSchemaCacheRepository(db)
	if err := r.Touch(context.Background(), touchTestProject, "default", "h-now"); err != nil {
		t.Fatalf("Touch on a cold cache: %v", err)
	}
}

// The two arguments a touch cannot be done without. An empty hash would match
// no rows and silently do nothing, which is the failure this feature is about.
func TestAgentInteg_SchemaCache_Touch_RejectsAnIncompleteKey(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	r := NewSchemaCacheRepository(db)

	if err := r.Touch(ctx, "", "default", "h-now"); err == nil {
		t.Error("Touch with no project id should be refused")
	}
	if err := r.Touch(ctx, touchTestProject, "default", ""); err == nil {
		t.Error("Touch with no config hash should be refused")
	}
}

// A legacy row — written before warehouse_id existed — belongs to the primary
// datasource, and the primary's touch has to reach it. Mirrors the matching
// rule Find and Save already use.
func TestAgentInteg_SchemaCache_Touch_ReachesLegacyRowsOfThePrimary(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	r := NewSchemaCacheRepository(db)
	col := db.Collection(CollectionSchemaCache)

	stale := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	if _, err := col.InsertOne(ctx, bson.M{
		"project_id": touchTestProject, "warehouse_hash": "h-now",
		"schema_key": "dbo.orders", "cached_at": stale, "last_used_at": stale,
	}); err != nil {
		t.Fatalf("seed a row with no warehouse_id: %v", err)
	}

	before := time.Now().UTC().Truncate(time.Millisecond)
	// "" and "default" both mean the primary, and both must reach it.
	if err := r.Touch(ctx, touchTestProject, "", "h-now"); err != nil {
		t.Fatalf("Touch: %v", err)
	}
	var row struct {
		LastUsedAt time.Time `bson:"last_used_at"`
	}
	if err := col.FindOne(ctx, bson.M{"project_id": touchTestProject}).Decode(&row); err != nil {
		t.Fatalf("read back: %v", err)
	}
	if row.LastUsedAt.Before(before) {
		t.Fatalf("a legacy primary row did not slide: last_used_at = %s, want >= %s", row.LastUsedAt, before)
	}
}

// Writing a cache counts as using it: an index run that has just rebuilt a
// datasource must not leave rows the reaper could take before the first run
// that reads them.
func TestAgentInteg_SchemaCache_SaveStampsLastUsedAt(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	r := NewSchemaCacheRepository(db)

	before := time.Now().UTC().Truncate(time.Millisecond)
	if err := r.Save(ctx, touchTestProject, "default", "h-now", map[string]models.TableSchema{
		"dbo.orders": {TableName: "dbo.orders", RowCount: 7},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if err := r.SaveCatalog(ctx, touchTestProject, "ds-catalog", "h-now", []string{"sessions"}, []string{"country"}); err != nil {
		t.Fatalf("SaveCatalog: %v", err)
	}

	got := lastUsedAtOf(t, db, touchTestProject)
	for _, label := range []string{"default@h-now/dbo.orders", "ds-catalog@h-now/catalog"} {
		at, ok := got[label]
		if !ok {
			t.Errorf("row %q is missing", label)
			continue
		}
		if at.Before(before) {
			t.Errorf("row %q was written unstamped: last_used_at = %s, want >= %s", label, at, before)
		}
	}
}
