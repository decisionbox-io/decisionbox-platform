//go:build integration

package database

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

func fpEntry(projectID, whID, hash string) *models.SchemaFingerprintEntry {
	return &models.SchemaFingerprintEntry{
		ProjectID:     projectID,
		WarehouseID:   whID,
		WarehouseHash: hash,
		OverallHash:   "overall-" + hash,
		TableHashes: []models.TableHash{
			{Key: "sales.orders", Hash: "h1"},
			{Key: "sales.items", Hash: "h2"},
		},
		Source:         "bulk",
		BlurbModel:     "anthropic/claude-haiku-5-5",
		EmbeddingModel: "openai/text-embedding-3-large",
		RunID:          "run-1",
	}
}

func TestIntegration_SchemaFingerprint_SaveAndFind(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	if got, err := repo.Find(ctx, "p1", "wh_a", "cfg1"); err != nil || got != nil {
		t.Fatalf("a cold lookup must be (nil, nil), got (%v, %v)", got, err)
	}

	in := fpEntry("p1", "wh_a", "cfg1")
	if err := repo.Save(ctx, in); err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := repo.Find(ctx, "p1", "wh_a", "cfg1")
	if err != nil || got == nil {
		t.Fatalf("Find after Save: (%v, %v)", got, err)
	}
	if got.OverallHash != "overall-cfg1" || !reflect.DeepEqual(got.TableHashes, in.TableHashes) {
		t.Fatalf("round trip lost data: %+v", got)
	}
	// A key with a dot in it is the normal case here, and a BSON map keyed by
	// schema_key could not hold one — which is why the per-table hashes are a
	// list.
	if got.TableHashes[0].Key != "sales.items" && got.TableHashes[1].Key != "sales.items" {
		t.Fatalf("a dotted key did not survive the round trip: %+v", got.TableHashes)
	}
	if got.ComputedAt.IsZero() || got.ValidatedAt.IsZero() {
		t.Fatal("Save must stamp computed_at and validated_at")
	}
}

// One CURRENT document per datasource per configuration: a second save for the
// same triple replaces rather than accumulates, or the next run would have two
// structures to choose between.
func TestIntegration_SchemaFingerprint_SaveReplaces(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	first := fpEntry("p1", "wh_a", "cfg1")
	if err := repo.Save(ctx, first); err != nil {
		t.Fatalf("Save: %v", err)
	}
	second := fpEntry("p1", "wh_a", "cfg1")
	second.OverallHash = "moved"
	second.TableHashes = []models.TableHash{{Key: "sales.orders", Hash: "h9"}}
	if err := repo.Save(ctx, second); err != nil {
		t.Fatalf("Save again: %v", err)
	}

	n, err := db.Collection(CollectionSchemaFingerprints).CountDocuments(ctx, bson.M{"project_id": "p1"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Fatalf("expected exactly one current document, got %d", n)
	}
	got, _ := repo.Find(ctx, "p1", "wh_a", "cfg1")
	if got.OverallHash != "moved" || len(got.TableHashes) != 1 {
		t.Fatalf("the later save must win: %+v", got)
	}
}

// Scoped by the CONFIG HASH. A lookup that ignored it would answer from a
// configuration the datasource no longer has — confidently, with nothing to
// notice.
func TestIntegration_SchemaFingerprint_ScopedByConfigAndDatasource(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	if err := repo.Save(ctx, fpEntry("p1", "wh_a", "cfg1")); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if err := repo.Save(ctx, fpEntry("p1", "wh_b", "cfg1")); err != nil {
		t.Fatalf("Save sibling datasource: %v", err)
	}

	// A different configuration of the same datasource is invisible.
	if got, err := repo.Find(ctx, "p1", "wh_a", "cfg2"); err != nil || got != nil {
		t.Fatalf("a moved config hash must read as nothing known, got (%v, %v)", got, err)
	}
	// A different project is invisible.
	if got, err := repo.Find(ctx, "p2", "wh_a", "cfg1"); err != nil || got != nil {
		t.Fatalf("another project's structure must be invisible, got (%v, %v)", got, err)
	}
	// Each datasource keeps its own.
	for _, wh := range []string{"wh_a", "wh_b"} {
		got, err := repo.Find(ctx, "p1", wh, "cfg1")
		if err != nil || got == nil {
			t.Fatalf("Find(%s): (%v, %v)", wh, got, err)
		}
	}
}

// The primary matches legacy rows written before warehouse_id existed, exactly
// as the schema cache does — the two are compared against each other.
func TestIntegration_SchemaFingerprint_DefaultDatasourceMatchesLegacyRows(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	// A row with no warehouse_id at all, as an older writer would have left.
	if _, err := db.Collection(CollectionSchemaFingerprints).InsertOne(ctx, bson.M{
		"project_id":     "p1",
		"warehouse_hash": "cfg1",
		"overall_hash":   "legacy",
		"computed_at":    time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed legacy row: %v", err)
	}
	for _, whID := range []string{"", models.DefaultWarehouseID} {
		got, err := repo.Find(ctx, "p1", whID, "cfg1")
		if err != nil || got == nil {
			t.Fatalf("Find(%q) must match a legacy row: (%v, %v)", whID, got, err)
		}
		if got.OverallHash != "legacy" {
			t.Fatalf("Find(%q) = %q", whID, got.OverallHash)
		}
	}
}

// Validate refreshes validated_at WITHOUT moving computed_at. The two mean
// different things and a reader has to be able to tell a structure read a year
// ago and confirmed today from one just discovered.
func TestIntegration_SchemaFingerprint_ValidateDoesNotMoveComputedAt(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	in := fpEntry("p1", "wh_a", "cfg1")
	in.ComputedAt = time.Now().UTC().Add(-90 * 24 * time.Hour)
	in.ValidatedAt = in.ComputedAt
	if err := repo.Save(ctx, in); err != nil {
		t.Fatalf("Save: %v", err)
	}

	if err := repo.Validate(ctx, "p1", "wh_a", "cfg1", "run-2"); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	got, _ := repo.Find(ctx, "p1", "wh_a", "cfg1")
	if !got.ComputedAt.Equal(in.ComputedAt.Truncate(time.Millisecond)) &&
		got.ComputedAt.Sub(in.ComputedAt).Abs() > time.Second {
		t.Fatalf("Validate moved computed_at: %v -> %v", in.ComputedAt, got.ComputedAt)
	}
	if !got.ValidatedAt.After(got.ComputedAt) {
		t.Fatalf("Validate must move validated_at forward: computed %v validated %v", got.ComputedAt, got.ValidatedAt)
	}
	if got.RunID != "run-2" {
		t.Fatalf("Validate must record the run that confirmed it, got %q", got.RunID)
	}
	// And it must not have invented a document for a datasource that has none.
	if err := repo.Validate(ctx, "p1", "wh_missing", "cfg1", "run-2"); err != nil {
		t.Fatalf("Validate on an absent datasource must be a no-op, not an error: %v", err)
	}
	if got, _ := repo.Find(ctx, "p1", "wh_missing", "cfg1"); got != nil {
		t.Fatal("Validate must not upsert")
	}
}

func TestIntegration_SchemaFingerprint_Rejects(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)

	if err := repo.Save(ctx, nil); err == nil {
		t.Error("Save(nil) must error")
	}
	if err := repo.Save(ctx, &models.SchemaFingerprintEntry{WarehouseHash: "h"}); err == nil {
		t.Error("Save without a project must error")
	}
	if err := repo.Save(ctx, &models.SchemaFingerprintEntry{ProjectID: "p"}); err == nil {
		t.Error("Save without a config hash must error — an unscoped structure describes nothing")
	}
	if _, err := repo.Find(ctx, "", "wh", "h"); err == nil {
		t.Error("Find without a project must error")
	}
	if _, err := repo.Find(ctx, "p", "wh", ""); err == nil {
		t.Error("Find without a config hash must error")
	}
}

// ---------------------------------------------------------------------------
// Change records
// ---------------------------------------------------------------------------

func TestIntegration_SchemaChange_RecordIsAppendOnly(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaChangeRepository(db)

	for i := range 3 {
		rec := &models.SchemaChangeRecord{
			ProjectID:     "p1",
			WarehouseID:   "wh_a",
			WarehouseHash: "cfg1",
			AddedTables:   []string{"sales.new"},
			CurrentHash:   "h",
			RetypedTables: []models.TableColumnChange{{
				Table:          "sales.orders",
				RetypedColumns: []models.ColumnRetyped{{Name: "amount", From: "INT64", To: "FLOAT64"}},
			}},
			DetectedByRunID: "run-" + string(rune('1'+i)),
		}
		if err := repo.Record(ctx, rec); err != nil {
			t.Fatalf("Record: %v", err)
		}
	}

	n, err := db.Collection(CollectionSchemaChanges).CountDocuments(ctx, bson.M{"project_id": "p1"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 3 {
		t.Fatalf("three changes must be three records, got %d — a change must never be lost to a later one", n)
	}

	var got models.SchemaChangeRecord
	if err := db.Collection(CollectionSchemaChanges).FindOne(ctx, bson.M{"project_id": "p1"}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.DetectedAt.IsZero() {
		t.Error("Record must stamp detected_at")
	}
	if len(got.RetypedTables) != 1 || len(got.RetypedTables[0].RetypedColumns) != 1 {
		t.Fatalf("the column-level detail must survive the round trip: %+v", got.RetypedTables)
	}
	if c := got.RetypedTables[0].RetypedColumns[0]; c.From != "INT64" || c.To != "FLOAT64" {
		t.Fatalf("retyped column = %+v", c)
	}
}

// A configuration change can move thousands of tables at once. The lists are
// capped against the document limit, and the true counts are kept so a record
// at the cap reports its real size instead of looking like the cap.
func TestIntegration_SchemaChange_CapsListsAndKeepsTheCounts(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaChangeRepository(db)

	added := make([]string, 0, 500)
	retyped := make([]models.TableColumnChange, 0, 500)
	for i := range 500 {
		added = append(added, "sales.t"+string(rune('a'+i%26))+string(rune('a'+i/26)))
		retyped = append(retyped, models.TableColumnChange{Table: added[i]})
	}
	rec := &models.SchemaChangeRecord{
		ProjectID: "p1", WarehouseID: "wh_a", WarehouseHash: "cfg1",
		AddedTables: added, RetypedTables: retyped, CurrentHash: "h",
	}
	if err := repo.Record(ctx, rec); err != nil {
		t.Fatalf("Record: %v", err)
	}

	var got models.SchemaChangeRecord
	if err := db.Collection(CollectionSchemaChanges).FindOne(ctx, bson.M{"project_id": "p1"}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.AddedTables) != maxRecordedChangeEntries || got.AddedDropped != 500-maxRecordedChangeEntries {
		t.Fatalf("added: kept %d dropped %d, want %d and %d", len(got.AddedTables), got.AddedDropped, maxRecordedChangeEntries, 500-maxRecordedChangeEntries)
	}
	if len(got.RetypedTables) != maxRecordedChangeEntries || got.RetypedDropped != 500-maxRecordedChangeEntries {
		t.Fatalf("retyped: kept %d dropped %d", len(got.RetypedTables), got.RetypedDropped)
	}
}

func TestIntegration_SchemaChange_Rejects(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaChangeRepository(db)

	if err := repo.Record(ctx, nil); err == nil {
		t.Error("Record(nil) must error")
	}
	if err := repo.Record(ctx, &models.SchemaChangeRecord{}); err == nil {
		t.Error("Record without a project must error")
	}
}

// ---------------------------------------------------------------------------
// The cached-key projection
// ---------------------------------------------------------------------------

func TestIntegration_SchemaCache_CachedKeys(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaCacheRepository(db)

	if got, err := repo.CachedKeys(ctx, "p1", "wh_a", "cfg1"); err != nil || len(got) != 0 {
		t.Fatalf("a cold cache must answer an empty set, got (%v, %v)", got, err)
	}

	schemas := map[string]models.TableSchema{
		"sales.orders": {TableName: "sales.orders", Columns: []models.ColumnInfo{{Name: "id", Type: "INT64"}},
			SampleData: []map[string]interface{}{{"id": 1}}},
		"sales.items": {TableName: "sales.items", Columns: []models.ColumnInfo{{Name: "sku", Type: "STRING"}}},
	}
	if err := repo.Save(ctx, "p1", "wh_a", "cfg1", schemas); err != nil {
		t.Fatalf("Save: %v", err)
	}

	got, err := repo.CachedKeys(ctx, "p1", "wh_a", "cfg1")
	if err != nil {
		t.Fatalf("CachedKeys: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("CachedKeys = %v, want both keys", got)
	}
	for _, k := range []string{"sales.orders", "sales.items"} {
		if _, ok := got[k]; !ok {
			t.Errorf("missing %q", k)
		}
	}

	// Scoped by the config hash, like every other read of this collection.
	if other, err := repo.CachedKeys(ctx, "p1", "wh_a", "cfg2"); err != nil || len(other) != 0 {
		t.Fatalf("a moved config hash must answer empty, got (%v, %v)", other, err)
	}

	// A catalog row is not a table key. Decoded as one it would appear under
	// the empty key and make a catalog-shaped datasource look like it had one
	// blank table.
	if err := repo.SaveCatalog(ctx, "p1", "wh_cat", "cfg1", []string{"activeUsers"}, nil); err != nil {
		t.Fatalf("SaveCatalog: %v", err)
	}
	catKeys, err := repo.CachedKeys(ctx, "p1", "wh_cat", "cfg1")
	if err != nil {
		t.Fatalf("CachedKeys on a catalog datasource: %v", err)
	}
	if len(catKeys) != 0 {
		t.Fatalf("a catalog row must not appear as a table key, got %v", catKeys)
	}
}

// Deleting one row — which the schema editor's table delete does — leaves the
// cache diverging from the recorded structure, which is exactly the state the
// skip must refuse.
func TestIntegration_SchemaCache_CachedKeys_SeesAPartialCache(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaCacheRepository(db)

	schemas := map[string]models.TableSchema{
		"s.a": {TableName: "s.a"}, "s.b": {TableName: "s.b"}, "s.c": {TableName: "s.c"},
	}
	if err := repo.Save(ctx, "p1", "wh_a", "cfg1", schemas); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if _, err := db.Collection(CollectionSchemaCache).DeleteOne(ctx, bson.M{
		"project_id": "p1", "schema_key": "s.b",
	}); err != nil {
		t.Fatalf("delete one row: %v", err)
	}

	got, err := repo.CachedKeys(ctx, "p1", "wh_a", "cfg1")
	if err != nil {
		t.Fatalf("CachedKeys: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("CachedKeys = %v, want the two surviving keys", got)
	}
	if _, ok := got["s.b"]; ok {
		t.Fatal("the deleted row must not be reported")
	}
}

// Retire takes the fingerprint away and keeps the last check, but only while the
// fingerprint is still the one the repair started from.
func TestIntegration_SchemaFingerprint_Retire(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)
	in := fpEntry("p1", "wh_a", "cfg1")
	last := models.SchemaCheck{
		At: time.Now().UTC().Add(-time.Hour).Truncate(time.Millisecond), OverallHash: in.OverallHash, TableHashes: in.TableHashes,
	}

	if ok, err := repo.Retire(ctx, "p1", "wh_a", "cfg1", "", last); err != nil || !ok {
		t.Fatalf("nothing recorded: (%v, %v), want nothing in the way", ok, err)
	}
	if err := repo.Save(ctx, in); err != nil {
		t.Fatal(err)
	}
	for _, stale := range []string{"", "another"} {
		if ok, err := repo.Retire(ctx, "p1", "wh_a", "cfg1", stale, last); err != nil || ok {
			t.Errorf("expecting %q: (%v, %v), want a newer index left alone", stale, ok, err)
		}
	}
	if ok, err := repo.Retire(ctx, "p1", "wh_a", "cfg1", in.OverallHash, last); err != nil || !ok {
		t.Fatalf("Retire: (%v, %v)", ok, err)
	}
	got, err := repo.Find(ctx, "p1", "wh_a", "cfg1")
	if err != nil || got == nil {
		t.Fatalf("Find: (%v, %v)", got, err)
	}
	if got.OverallHash != "" || len(got.TableHashes) != 0 || got.EmbeddingModel != "" || !got.ValidatedAt.IsZero() {
		t.Errorf("entry = %+v, want nothing left that certifies an index", got)
	}
	if got.LastCheck == nil || !got.LastCheck.At.Equal(last.At) || !reflect.DeepEqual(got.LastCheck.TableHashes, last.TableHashes) {
		t.Errorf("last check = %+v, want %+v", got.LastCheck, last)
	}
}

// SaveCheck writes for a datasource without a fingerprint and never over one,
// with the unique index the API creates in place.
func TestIntegration_SchemaFingerprint_SaveCheck(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewSchemaFingerprintRepository(db)
	if _, err := repo.col().Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys:    bson.D{{Key: "project_id", Value: 1}, {Key: "warehouse_id", Value: 1}, {Key: "warehouse_hash", Value: 1}},
		Options: options.Index().SetUnique(true),
	}); err != nil {
		t.Fatal(err)
	}

	// The default datasource: an id given as "" is stored under its name.
	for _, hash := range []string{"first", "second"} {
		if err := repo.SaveCheck(ctx, "p1", "", "cfg1", models.SchemaCheck{At: time.Now(), OverallHash: hash}); err != nil {
			t.Fatal(err)
		}
	}
	got, err := repo.Find(ctx, "p1", models.DefaultWarehouseID, "cfg1")
	if err != nil || got == nil || got.LastCheck == nil || got.LastCheck.OverallHash != "second" || got.WarehouseID != models.DefaultWarehouseID {
		t.Fatalf("entry = %+v (%v)", got, err)
	}

	if err := repo.Save(ctx, fpEntry("p1", "wh_a", "cfg1")); err != nil {
		t.Fatal(err)
	}
	if err := repo.SaveCheck(ctx, "p1", "wh_a", "cfg1", models.SchemaCheck{At: time.Now(), OverallHash: "older"}); err != nil {
		t.Fatalf("a certified index must win quietly: %v", err)
	}
	got, err = repo.Find(ctx, "p1", "wh_a", "cfg1")
	if err != nil || got.OverallHash != "overall-cfg1" || got.LastCheck != nil {
		t.Errorf("entry = %+v (%v), want the fingerprint untouched", got, err)
	}
	if n, _ := repo.col().CountDocuments(ctx, bson.M{}); n != 2 {
		t.Errorf("%d documents, want one per datasource", n)
	}
}
