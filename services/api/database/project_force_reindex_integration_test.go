//go:build integration

package database

import (
	"context"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
)

// The forced-rebuild request has to survive exactly two transitions and be
// cleared by the third, and getting that wrong is silent in both directions: a
// request cleared too early is dropped before the run reads it, and one never
// cleared makes every later re-index forced.
//
// Pinned against real Mongo because the field only exists there — it is not on
// the API surface, and the mock mirrors this.
func TestInteg_ProjectRepo_ForcedReindexMarkerLifecycle(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)

	p := &models.Project{Name: "forced", Domain: "gaming", Category: "match3"}
	if err := repo.Create(ctx, p); err != nil {
		t.Fatalf("create: %v", err)
	}
	t.Cleanup(func() { _ = repo.Delete(ctx, p.ID) })

	forced := func() bool {
		t.Helper()
		got, err := repo.GetByID(ctx, p.ID)
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		return got.SchemaIndexForce
	}

	if forced() {
		t.Fatal("a fresh project must not be marked forced")
	}
	if err := repo.RequestForcedReindex(ctx, p.ID); err != nil {
		t.Fatalf("RequestForcedReindex: %v", err)
	}
	if !forced() {
		t.Fatal("the request must be recorded")
	}

	// Survives the hand-off to the worker...
	if err := repo.SetSchemaIndexStatus(ctx, p.ID, models.SchemaIndexStatusPendingIndexing, ""); err != nil {
		t.Fatalf("set pending: %v", err)
	}
	if !forced() {
		t.Fatal("the request must survive the hand-off; the worker has not read it yet")
	}

	// ...and the claim into the run, which is the read that consumes it.
	claimed, err := repo.ClaimNextPendingIndex(ctx)
	if err != nil {
		t.Fatalf("claim: %v", err)
	}
	if claimed == nil || claimed.ID != p.ID {
		t.Fatalf("claim returned %+v, want the pending project", claimed)
	}
	if !claimed.SchemaIndexForce {
		t.Fatal("the claim must RETURN the request: this is where the worker reads it")
	}
	if !forced() {
		t.Fatal("the claim must not clear the request")
	}

	// Settled: cleared.
	if err := repo.SetSchemaIndexStatus(ctx, p.ID, models.SchemaIndexStatusReady, ""); err != nil {
		t.Fatalf("set ready: %v", err)
	}
	if forced() {
		t.Fatal("a settled run must clear the request, or every later re-index would be forced")
	}
}

// Every terminal state clears it, not just success: a forced run that failed or
// was cancelled has been attempted, and the operator presses the button again
// if they still want it.
func TestInteg_ProjectRepo_ForcedReindexClearedByEveryTerminalState(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)

	for _, status := range []string{
		models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusCancelled,
		models.SchemaIndexStatusNeedsReindex,
	} {
		p := &models.Project{Name: "forced-" + status, Domain: "gaming", Category: "match3"}
		if err := repo.Create(ctx, p); err != nil {
			t.Fatalf("create: %v", err)
		}
		if err := repo.RequestForcedReindex(ctx, p.ID); err != nil {
			t.Fatalf("RequestForcedReindex: %v", err)
		}
		if err := repo.SetSchemaIndexStatus(ctx, p.ID, status, "err"); err != nil {
			t.Fatalf("set %s: %v", status, err)
		}
		got, err := repo.GetByID(ctx, p.ID)
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.SchemaIndexForce {
			t.Errorf("%s must clear the forced-rebuild request", status)
		}
		_ = repo.Delete(ctx, p.ID)
	}
}

// A crashed forced run that is requeued is STILL forced: the request has not
// been honoured yet, and the operator should not have to notice the crash and
// ask again.
func TestInteg_ProjectRepo_ForcedReindexSurvivesAStaleRequeue(t *testing.T) {
	ctx := context.Background()
	repo := NewProjectRepository(testDB)

	p := &models.Project{Name: "forced-crash", Domain: "gaming", Category: "match3"}
	if err := repo.Create(ctx, p); err != nil {
		t.Fatalf("create: %v", err)
	}
	t.Cleanup(func() { _ = repo.Delete(ctx, p.ID) })

	if err := repo.RequestForcedReindex(ctx, p.ID); err != nil {
		t.Fatalf("RequestForcedReindex: %v", err)
	}
	// A run that was claimed and then died: indexing, with no cleanup marker,
	// and an updated_at old enough for the boot sweep to requeue it.
	oid, _ := primitive.ObjectIDFromHex(p.ID)
	if _, err := testDB.Collection("projects").UpdateOne(ctx, bson.M{"_id": oid}, bson.M{
		"$set": bson.M{
			"schema_index_status": models.SchemaIndexStatusIndexing,
			"updated_at":          time.Now().UTC().Add(-2 * time.Hour),
		},
	}); err != nil {
		t.Fatalf("simulate crashed run: %v", err)
	}

	if _, err := repo.ResetStaleIndexingProjects(ctx, time.Hour); err != nil {
		t.Fatalf("ResetStaleIndexingProjects: %v", err)
	}
	got, err := repo.GetByID(ctx, p.ID)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.SchemaIndexStatus != models.SchemaIndexStatusPendingIndexing {
		t.Fatalf("status = %q, want the run requeued", got.SchemaIndexStatus)
	}
	if !got.SchemaIndexForce {
		t.Fatal("a requeued forced run must still be forced: the request has not been honoured")
	}
}
