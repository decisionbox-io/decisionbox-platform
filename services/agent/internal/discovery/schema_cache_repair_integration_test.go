//go:build integration

package discovery

import (
	"context"
	"reflect"
	"testing"
	"time"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
)

// A discovery run's repair and the index run after it, over the real
// repositories. What only this can show is how the two fit together: a repair
// that left a fingerprint, or a record the next run finds again, looks right
// from either side alone.

func discoveryRun(t *testing.T, p *indexedProject, src gowarehouse.Provider) map[string]models.TableSchema {
	t.Helper()
	o := &Orchestrator{
		projectID: skipProject, runID: "run-d", warehouseID: skipWarehouse, warehouseHash: skipHash,
		warehouse: src, datasets: []string{"sales"}, statusReporter: &StatusReporter{},
		schemaCache: p.cache, fingerprints: p.prints, schemaChanges: p.changes,
	}
	got, err := o.discoverSchemas(context.Background())
	if err != nil {
		t.Fatalf("discoverSchemas: %v", err)
	}
	return got
}

// ageStructure makes whatever was last known about the structure due.
func ageStructure(t *testing.T, p *indexedProject, field string) {
	t.Helper()
	res, err := p.db.Collection(database.CollectionSchemaFingerprints).UpdateOne(context.Background(),
		bson.M{"project_id": skipProject, field: bson.M{"$exists": true}},
		bson.M{"$set": bson.M{field: time.Now().Add(-schemaRecheckAfter - time.Hour)}})
	if err != nil || res.MatchedCount != 1 {
		t.Fatalf("age %s: %v (matched %d)", field, err, res.MatchedCount)
	}
}

func changeCount(t *testing.T, p *indexedProject) int64 {
	t.Helper()
	n, err := p.db.Collection(database.CollectionSchemaChanges).CountDocuments(context.Background(), bson.M{"project_id": skipProject})
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// reindex runs a real index build over what the source now holds.
func (p *indexedProject) reindex(t *testing.T, src gowarehouse.Provider) *Stats {
	t.Helper()
	p.indexer.Fingerprinter = NewSchemaFingerprinter(SchemaFingerprinterOptions{
		Warehouse: src, ProjectID: skipProject, Datasets: []string{"sales"},
	})
	p.indexer.Discovery = (&Orchestrator{projectID: skipProject}).tableReader(datasourceTarget{provider: src, datasets: []string{"sales"}})
	return p.build(t)
}

func TestIntegration_Repair_AColdCacheIsRebuiltAndTheNextIndexRebuilds(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p, src, ctx := seedIndexedProject(t, db), newRepairSource(), context.Background()

	if err := p.cache.Invalidate(ctx, skipProject); err != nil {
		t.Fatal(err)
	}
	if got := discoveryRun(t, p, src); len(got) != 3 {
		t.Fatalf("run has %d tables, want 3", len(got))
	}
	if cached, err := p.cache.Find(ctx, skipProject, skipWarehouse, skipHash); err != nil || len(cached) != 3 {
		t.Fatalf("cache has %d tables (%v), want 3", len(cached), err)
	}
	src.reset()
	discoveryRun(t, p, src)
	if src.bulkCalls != 0 || len(src.tableReads) != 0 {
		t.Error("the run after a rebuild read the source again")
	}
	// The structure is what the old index was built from, so with the
	// fingerprint left in place this would report `unchanged`.
	if stats := p.reindex(t, src); stats.Reason != ReasonNoBaseline || stats.Outcome == models.SchemaIndexOutcomeReused {
		t.Errorf("index run after a repair: %s/%s, want a rebuild for %s", stats.Outcome, stats.Reason, ReasonNoBaseline)
	}
	if n := changeCount(t, p); n != 0 {
		t.Errorf("%d change records, want 0", n)
	}
}

func TestIntegration_Repair_APartialRebuildIsCompletedByTheNextRun(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p, src, ctx := seedIndexedProject(t, db), newRepairSource(), context.Background()
	if err := p.cache.Invalidate(ctx, skipProject); err != nil {
		t.Fatal(err)
	}
	src.noTable = map[string]bool{"sales.orders": true}
	if got := discoveryRun(t, p, src); len(got) != 2 {
		t.Fatalf("run has %d tables, want the 2 that could be read", len(got))
	}

	src.noTable = nil
	src.reset()
	if got := discoveryRun(t, p, src); len(got) != 3 || !reflect.DeepEqual(src.tableReads, []string{"sales.orders"}) {
		t.Errorf("next run has %d tables and read %v, want all 3 after reading only the missing one", len(got), src.tableReads)
	}
	if n := changeCount(t, p); n != 0 {
		t.Errorf("%d change records, but the source never changed", n)
	}
}

func TestIntegration_Repair_AChangeIsRepairedAndRecordedOnce(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p, src, ctx := seedIndexedProject(t, db), newRepairSource(), context.Background()
	src.tables["sales"]["orders"] = cols("id", "INT64")
	ageStructure(t, p, "validated_at")

	discoveryRun(t, p, src)
	if !reflect.DeepEqual(src.tableReads, []string{"sales.orders"}) {
		t.Errorf("read %v, want exactly the changed table", src.tableReads)
	}
	var rec models.SchemaChangeRecord
	if err := db.Collection(database.CollectionSchemaChanges).FindOne(ctx, bson.M{"project_id": skipProject}).Decode(&rec); err != nil {
		t.Fatal(err)
	}
	if len(rec.RetypedTables) != 1 || !reflect.DeepEqual(rec.RetypedTables[0].RemovedColumns, []string{"total"}) {
		t.Errorf("record = %+v, want it to name the dropped column", rec)
	}

	// Again at once, and again once the check is due.
	src.reset()
	discoveryRun(t, p, src)
	if src.bulkCalls != 0 {
		t.Error("the next run checked again inside the window")
	}
	ageStructure(t, p, "last_check.at")
	discoveryRun(t, p, src)
	if src.bulkCalls != 1 || len(src.tableReads) != 0 {
		t.Errorf("due check: %d calls, read %v; want one and none", src.bulkCalls, src.tableReads)
	}

	if stats := p.reindex(t, src); stats.Reason != ReasonNoBaseline {
		t.Errorf("reason = %q, want %q", stats.Reason, ReasonNoBaseline)
	}
	if n := changeCount(t, p); n != 1 {
		t.Errorf("%d change records after three runs and a re-index, want 1", n)
	}
	// The rebuilt index is certified again, and the check's record is gone.
	entry, err := p.prints.Find(ctx, skipProject, skipWarehouse, skipHash)
	if err != nil || entry == nil || entry.OverallHash == "" || entry.LastCheck != nil {
		t.Errorf("entry = %+v (%v), want a fingerprint and no last check", entry, err)
	}
}

func TestIntegration_Repair_AChangeRepairedAndRevertedStillRebuildsTheIndex(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p, src := seedIndexedProject(t, db), newRepairSource()
	original := src.tables["sales"]["orders"]
	src.tables["sales"]["orders"] = cols("id", "INT64")
	ageStructure(t, p, "validated_at")
	discoveryRun(t, p, src)
	src.tables["sales"]["orders"] = original

	if stats := p.reindex(t, src); stats.Outcome == models.SchemaIndexOutcomeReused {
		t.Error("the index was kept over cache rows that describe the reverted structure")
	}
}

func TestIntegration_Recheck_AnUnchangedStructureIsConfirmedNotRewritten(t *testing.T) {
	db, cleanup := skipTestMongo(t)
	defer cleanup()
	p, src, ctx := seedIndexedProject(t, db), newRepairSource(), context.Background()
	ageStructure(t, p, "validated_at")
	before, _ := p.prints.Find(ctx, skipProject, skipWarehouse, skipHash)

	discoveryRun(t, p, src)

	after, err := p.prints.Find(ctx, skipProject, skipWarehouse, skipHash)
	if err != nil || after == nil {
		t.Fatal(err)
	}
	if !after.ValidatedAt.After(before.ValidatedAt) || !after.ComputedAt.Equal(before.ComputedAt) || after.RunID != before.RunID {
		t.Errorf("before %+v after %+v, want only validated_at to move", before, after)
	}
	if src.bulkCalls != 1 || len(src.tableReads) != 0 {
		t.Errorf("%d metadata calls and %v read, want one and none", src.bulkCalls, src.tableReads)
	}
}
