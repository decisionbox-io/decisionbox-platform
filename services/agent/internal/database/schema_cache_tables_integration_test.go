//go:build integration

package database

import (
	"context"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
)

// UpsertTables and DeleteTables change the tables they name and nothing else:
// not the other tables, not another datasource, not a catalog row.
func TestIntegration_SchemaCache_UpsertAndDeleteTables(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaCacheRepository(db)
	table := func(name string, columns ...string) models.TableSchema {
		s := models.TableSchema{TableName: name}
		for _, c := range columns {
			s.Columns = append(s.Columns, models.ColumnInfo{Name: c, Type: "text"})
		}
		return s
	}
	seed := map[string]models.TableSchema{"s.a": table("s.a", "x"), "s.b": table("s.b", "x"), "s.c": table("s.c", "x")}
	for _, wh := range []string{"wh_a", "wh_b"} {
		if err := repo.Save(ctx, "p1", wh, "cfg1", seed); err != nil {
			t.Fatal(err)
		}
	}
	indexed := time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Millisecond)
	if _, err := repo.col().UpdateMany(ctx, bson.M{}, bson.M{"$set": bson.M{"cached_at": indexed, "last_used_at": indexed}}); err != nil {
		t.Fatal(err)
	}

	changed := table("s.a", "x", "y")
	changed.SampleData = make([]map[string]interface{}, 5)
	for i := range changed.SampleData {
		changed.SampleData[i] = map[string]interface{}{"x": i}
	}
	if err := repo.UpsertTables(ctx, "p1", "wh_a", "cfg1", map[string]models.TableSchema{"s.a": changed, "s.d": table("s.d", "x")}); err != nil {
		t.Fatalf("UpsertTables: %v", err)
	}
	if err := repo.DeleteTables(ctx, "p1", "wh_a", "cfg1", []string{"s.b", "never.cached"}); err != nil {
		t.Fatalf("DeleteTables: %v", err)
	}

	got, err := repo.Find(ctx, "p1", "wh_a", "cfg1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || len(got["s.a"].Columns) != 2 || len(got["s.a"].SampleData) != 3 || len(got["s.c"].Columns) != 1 || len(got["s.d"].Columns) != 1 {
		t.Errorf("wh_a = %+v, want s.a updated with 3 samples, s.b gone, s.c untouched, s.d added", got)
	}
	if other, _ := repo.Find(ctx, "p1", "wh_b", "cfg1"); len(other) != 3 || len(other["s.a"].Columns) != 1 {
		t.Errorf("wh_b = %+v, want it untouched", other)
	}

	// The schema editor counts edits newer than the newest cached_at as the
	// ones a re-index loses, so an upsert must not move it.
	cur, err := repo.col().Find(ctx, bson.M{"warehouse_id": "wh_a"})
	if err != nil {
		t.Fatal(err)
	}
	var rows []SchemaCacheEntry
	if err := cur.All(ctx, &rows); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if !r.CachedAt.Equal(indexed) {
			t.Errorf("%s cached_at = %v, want the index run's %v", r.SchemaKey, r.CachedAt, indexed)
		}
		if upserted := r.SchemaKey != "s.c"; upserted != r.LastUsedAt.After(indexed) {
			t.Errorf("%s last_used_at = %v", r.SchemaKey, r.LastUsedAt)
		}
	}
}

// A row written before warehouse_id existed is replaced, not joined by a second.
func TestIntegration_SchemaCache_UpsertTablesReplacesALegacyRow(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaCacheRepository(db)
	if _, err := repo.col().InsertOne(ctx, bson.M{
		"project_id": "p1", "warehouse_hash": "cfg1", "schema_key": "s.a", "cached_at": time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := repo.UpsertTables(ctx, "p1", "", "cfg1", map[string]models.TableSchema{"s.a": {TableName: "s.a"}}); err != nil {
		t.Fatal(err)
	}
	if n, _ := repo.col().CountDocuments(ctx, bson.M{"schema_key": "s.a"}); n != 1 {
		t.Errorf("%d rows for one table, want 1", n)
	}
}
