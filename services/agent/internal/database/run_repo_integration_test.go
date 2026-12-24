//go:build integration

package database

import (
	"context"
	"strings"
	"testing"
	"time"

	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
)

// TestRunRepository_Complete_StampsDiscoveryID is the round-trip
// guard for the discovery_id back-reference. The agent calls
// Complete(runID, discoveryID, insightsFound) immediately after
// saving the discovery document; the test confirms the field lands
// in Mongo and is readable on subsequent fetches — without the
// stamp, run-completion hook consumers can't query insights /
// recommendations (both keyed on discovery_id).
func TestRunRepository_Complete_StampsDiscoveryID(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	const discoveryID = "69f64ae5494f0c382c059adf"
	if _, err := repo.Complete(ctx, runID, discoveryID, 7, 0); err != nil {
		t.Fatalf("Complete: %v", err)
	}

	oid, _ := primitive.ObjectIDFromHex(runID)
	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.DiscoveryID != discoveryID {
		t.Errorf("DiscoveryID = %q, want %q", got.DiscoveryID, discoveryID)
	}
	if got.Status != models.RunStatusCompleted {
		t.Errorf("Status = %q, want %q", got.Status, models.RunStatusCompleted)
	}
	if got.InsightsFound != 7 {
		t.Errorf("InsightsFound = %d, want 7", got.InsightsFound)
	}
}

// TestRunRepository_Complete_RejectsEmptyDiscoveryID encodes the
// "discovery_id is required" contract: a caller that forgets to
// pass it gets a clear error instead of a silently half-completed
// run that hook consumers later trip over.
func TestRunRepository_Complete_RejectsEmptyDiscoveryID(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	_, err = repo.Complete(ctx, runID, "", 0, 0)
	if err == nil {
		t.Fatal("Complete accepted empty discovery_id")
	}
	if !strings.Contains(err.Error(), "discovery_id") {
		t.Errorf("err = %v, want it to mention the missing discovery_id", err)
	}
}

// TestRunRepository_Complete_InvalidRunIDErrors confirms the
// existing invalid-hex guard still surfaces — even with the new
// signature, callers passing a malformed run id should fail loudly
// rather than write to an unknown document.
func TestRunRepository_Complete_InvalidRunIDErrors(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	if _, err := repo.Complete(ctx, "not-a-hex", "disc-1", 1, 0); err == nil {
		t.Fatal("Complete accepted malformed run id")
	}
}

// TestRunRepository_Fail_DoesNotOverwriteCompleted is the codex r11
// [P2] regression guard. The K8s watcher's exhaustion fallback (and
// any other defense-in-depth Fail path) MUST NOT flip a run from a
// terminal status back to failed — that would obliterate a
// successful discovery hours after the agent stamped completed.
func TestRunRepository_Fail_DoesNotOverwriteCompleted(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	const discoveryID = "69f64ae5494f0c382c059adf"
	if _, err := repo.Complete(ctx, runID, discoveryID, 7, 0); err != nil {
		t.Fatalf("Complete: %v", err)
	}

	// Simulate the watcher exhaustion path firing AFTER Complete.
	if _, err := repo.Fail(ctx, runID, "", "watcher exhausted", 0); err != nil {
		t.Fatalf("Fail returned error: %v", err)
	}

	oid, _ := primitive.ObjectIDFromHex(runID)
	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != models.RunStatusCompleted {
		t.Errorf("Status = %q after late Fail, want %q (terminal-status guard missing)", got.Status, models.RunStatusCompleted)
	}
	if got.DiscoveryID != discoveryID {
		t.Errorf("DiscoveryID = %q after late Fail, want %q", got.DiscoveryID, discoveryID)
	}
}

// TestRunRepository_Fail_DoesNotOverwriteCancelled is the other half
// of the terminal-status guard — a user cancellation must not be
// flipped to failed by an in-flight watcher's exhaustion fallback.
func TestRunRepository_Fail_DoesNotOverwriteCancelled(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Stamp the cancelled status directly — the agent-side repo
	// doesn't expose Cancel, but the cancel-handler path writes
	// "cancelled" to the same collection.
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": "cancelled"}}); err != nil {
		t.Fatalf("seed cancelled: %v", err)
	}

	if _, err := repo.Fail(ctx, runID, "", "watcher exhausted", 0); err != nil {
		t.Fatalf("Fail returned error: %v", err)
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != "cancelled" {
		t.Errorf("Status = %q after late Fail, want cancelled", got.Status)
	}
}

// TestRunRepository_Fail_UpdatesRunningRuns is the positive case for
// the new guard: a run still in RunStatusRunning must transition to
// failed normally. Without this counter-test the guard could be
// silently too restrictive.
func TestRunRepository_Fail_UpdatesRunningRuns(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Force running status.
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": models.RunStatusRunning}}); err != nil {
		t.Fatalf("seed running: %v", err)
	}

	if _, err := repo.Fail(ctx, runID, "disc-99", "compute error", 0); err != nil {
		t.Fatalf("Fail returned error: %v", err)
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != models.RunStatusFailed {
		t.Errorf("Status = %q, want %q — guard must allow running → failed", got.Status, models.RunStatusFailed)
	}
	if got.DiscoveryID != "disc-99" {
		t.Errorf("DiscoveryID = %q, want disc-99", got.DiscoveryID)
	}
}

// TestRunRepository_TerminalWritesAreFencedByAttempt is the other half of the
// two-agents-on-one-run fence, and the more damaging half: the agent's
// terminal status is the authoritative one.
//
// Reachable because the API's startup sweep marks in-flight runs `failed`
// after a restart WITHOUT reaping their workloads. An operator resuming such
// a run has the orphaned previous agent still alive; when it eventually
// finishes it would stamp `completed` (or `failed`) over the live attempt,
// reporting an outcome the live attempt never reached.
func TestRunRepository_TerminalWritesAreFencedByAttempt(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	newRunOnAttempt := func(t *testing.T, attempt int) string {
		t.Helper()
		id, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.UpdateStatus(ctx, id, models.RunStatusRunning, models.PhaseExploration, "", 20, 0); err != nil {
			t.Fatal(err)
		}
		oid, _ := primitive.ObjectIDFromHex(id)
		if _, err := db.Collection(CollectionDiscoveryRuns).UpdateByID(ctx, oid, bson.M{
			"$set": bson.M{"attempt": attempt},
		}); err != nil {
			t.Fatal(err)
		}
		return id
	}

	t.Run("an orphan cannot complete a run the live attempt owns", func(t *testing.T) {
		runID := newRunOnAttempt(t, 2)

		// The orphaned attempt 1 finishes and tries to stamp success.
		if _, err := repo.Complete(ctx, runID, "disc-from-orphan", 9, 1); err != nil {
			t.Fatal(err)
		}

		run, err := repo.GetByID(ctx, runID)
		if err != nil {
			t.Fatal(err)
		}
		if run.Status != models.RunStatusRunning {
			t.Errorf("status = %q, want running — an orphan reported an outcome for the live attempt", run.Status)
		}
		if run.DiscoveryID != "" {
			t.Errorf("discovery_id = %q, want untouched", run.DiscoveryID)
		}

		// The owning attempt's own write still lands.
		if _, err := repo.Complete(ctx, runID, "disc-from-live", 3, 2); err != nil {
			t.Fatal(err)
		}
		run, _ = repo.GetByID(ctx, runID)
		if run.Status != models.RunStatusCompleted || run.DiscoveryID != "disc-from-live" {
			t.Errorf("run = %q / %q, want completed with the live attempt's result", run.Status, run.DiscoveryID)
		}
	})

	t.Run("an orphan cannot fail a run the live attempt owns", func(t *testing.T) {
		runID := newRunOnAttempt(t, 3)

		if _, err := repo.Fail(ctx, runID, "", "orphan gave up", 2); err != nil {
			t.Fatal(err)
		}
		run, _ := repo.GetByID(ctx, runID)
		if run.Status != models.RunStatusRunning {
			t.Errorf("status = %q, want running", run.Status)
		}
		if run.Error != "" {
			t.Errorf("error = %q, want untouched by the orphan", run.Error)
		}

		if _, err := repo.Fail(ctx, runID, "", "live attempt gave up", 3); err != nil {
			t.Fatal(err)
		}
		run, _ = repo.GetByID(ctx, runID)
		if run.Status != models.RunStatusFailed || run.Error != "live attempt gave up" {
			t.Errorf("run = %q / %q, want failed with the live attempt's error", run.Status, run.Error)
		}
	})

	t.Run("attempt 1 matches a run with no attempt recorded", func(t *testing.T) {
		// Every run created before the counter existed reads as absent, and
		// its agent reports attempt 1. It must still be able to finish.
		id, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repo.Complete(ctx, id, "disc-legacy", 1, 1); err != nil {
			t.Fatal(err)
		}
		run, _ := repo.GetByID(ctx, id)
		if run.Status != models.RunStatusCompleted {
			t.Errorf("status = %q, want completed — a legacy run must still be completable", run.Status)
		}
	})

	t.Run("attempt 0 means unknown and matches anything", func(t *testing.T) {
		// The behaviour every caller had before attempts existed.
		runID := newRunOnAttempt(t, 4)
		if _, err := repo.Complete(ctx, runID, "disc-any", 1, 0); err != nil {
			t.Fatal(err)
		}
		run, _ := repo.GetByID(ctx, runID)
		if run.Status != models.RunStatusCompleted {
			t.Errorf("status = %q, want completed", run.Status)
		}
	})
}

// TestRunRepository_MarkExplorationCheckpointIsTheOwnershipProbe pins the
// write the checkpoint path uses to find out whether it still owns the run.
//
// It is attempt-fenced, so its applied-ness answers that question for free on
// a write the agent makes anyway — which is what lets a superseded agent stop
// before writing a checkpoint for a step the live attempt has not reached
// yet. A row like that would otherwise end up in the prefix, and a later
// resume would replay a transcript spliced from two different runs.
func TestRunRepository_MarkExplorationCheckpointIsTheOwnershipProbe(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatal(err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection(CollectionDiscoveryRuns).UpdateByID(ctx, oid, bson.M{
		"$set": bson.M{"attempt": 2},
	}); err != nil {
		t.Fatal(err)
	}

	// The live attempt owns the run, and its marker lands.
	owns, err := repo.MarkExplorationCheckpoint(ctx, runID, 40, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !owns {
		t.Fatal("the live attempt must own the run")
	}
	run, _ := repo.GetByID(ctx, runID)
	if run.LastCheckpointStep != 40 {
		t.Errorf("last_checkpoint_step = %d, want 40", run.LastCheckpointStep)
	}

	// The orphaned attempt learns it does not, and leaves the marker alone.
	owns, err = repo.MarkExplorationCheckpoint(ctx, runID, 41, 1)
	if err != nil {
		t.Fatal(err)
	}
	if owns {
		t.Error("a superseded attempt must not be told it owns the run")
	}
	run, _ = repo.GetByID(ctx, runID)
	if run.LastCheckpointStep != 40 {
		t.Errorf("last_checkpoint_step = %d, want 40 — the orphan advanced the live attempt's marker", run.LastCheckpointStep)
	}

	// $max, so the live attempt re-checkpointing a replayed prefix does not
	// walk the marker backwards.
	if _, err := repo.MarkExplorationCheckpoint(ctx, runID, 3, 2); err != nil {
		t.Fatal(err)
	}
	run, _ = repo.GetByID(ctx, runID)
	if run.LastCheckpointStep != 40 {
		t.Errorf("last_checkpoint_step = %d, want 40 — a replayed prefix must not lower it", run.LastCheckpointStep)
	}
}

// TestRunRepository_Ownership pins the dedicated probe, used where there is
// no write to piggyback the question on: the end-of-exploration summary,
// whose loss to a superseded attempt is the worst case of all — a later
// resume reads it, believes exploration finished, and skips Phase 3 over work
// another attempt did.
//
// Three answers rather than two, and the third is the one that was missing.
// A cancel is a hard kill that leaves the attempt number untouched, so an
// attempt-only comparison called a cancelled run "still yours": its agent
// walked through every gate and kept its result.
func TestRunRepository_Ownership(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatal(err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection(CollectionDiscoveryRuns).UpdateByID(ctx, oid, bson.M{
		"$set": bson.M{"attempt": 3, "status": "running"},
	}); err != nil {
		t.Fatal(err)
	}

	cases := map[int]RunOwnership{
		3: RunOwnedByThisAttempt,        // the live attempt
		2: RunTakenOverByAnotherAttempt, // superseded
		1: RunTakenOverByAnotherAttempt, // superseded
		0: RunOwnedByThisAttempt,        // "unknown" owns everything — the behaviour before attempts
	}
	for attempt, want := range cases {
		got, err := repo.Ownership(ctx, runID, attempt)
		if err != nil {
			t.Fatalf("attempt %d: %v", attempt, err)
		}
		if got != want {
			t.Errorf("Ownership(attempt %d) = %v, want %v", attempt, got, want)
		}
	}

	// A run with no attempt recorded is on its first.
	legacy := seedRunDocWithoutAttempt(t, ctx, db)
	if got, _ := repo.Ownership(ctx, legacy, 1); got != RunOwnedByThisAttempt {
		t.Errorf("Ownership(legacy, 1) = %v, want owned — attempt 1 owns a run that predates the counter", got)
	}
	if got, _ := repo.Ownership(ctx, legacy, 2); got != RunTakenOverByAnotherAttempt {
		t.Errorf("Ownership(legacy, 2) = %v, want taken over — the run never advanced past its first attempt", got)
	}

	// Cancelled beats the attempt comparison, at every attempt including the
	// live one and including "unknown". Anything else lets a killed run's
	// agent carry on.
	if _, err := db.Collection(CollectionDiscoveryRuns).UpdateByID(ctx, oid, bson.M{
		"$set": bson.M{"status": "cancelled"},
	}); err != nil {
		t.Fatal(err)
	}
	for _, attempt := range []int{0, 1, 2, 3} {
		got, err := repo.Ownership(ctx, runID, attempt)
		if err != nil {
			t.Fatalf("cancelled, attempt %d: %v", attempt, err)
		}
		if got != RunCancelled {
			t.Errorf("Ownership(cancelled, attempt %d) = %v, want RunCancelled", attempt, got)
		}
	}

	// A run that no longer exists is positively nothing to own, rather than
	// an error the caller has to guess about.
	gone, err := repo.Ownership(ctx, primitive.NewObjectID().Hex(), 1)
	if err != nil {
		t.Fatalf("missing run returned an error: %v", err)
	}
	if gone != RunTakenOverByAnotherAttempt {
		t.Errorf("Ownership(missing) = %v, want taken over", gone)
	}
}

// seedRunDocWithoutAttempt inserts a run document with no attempt field —
// how every run created before the counter existed reads.
func seedRunDocWithoutAttempt(t *testing.T, ctx context.Context, db *DB) string {
	t.Helper()
	res, err := db.Collection(CollectionDiscoveryRuns).InsertOne(ctx, bson.M{
		"project_id": "proj-1",
		"status":     models.RunStatusRunning,
		"started_at": time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return res.InsertedID.(primitive.ObjectID).Hex()
}

// seedRunDoc inserts a run document with the given fields merged over the
// defaults, so a test can pin the exact status/attempt it needs.
func seedRunDoc(t *testing.T, ctx context.Context, db *DB, fields bson.M) string {
	t.Helper()
	doc := bson.M{
		"project_id": "proj-1",
		"status":     models.RunStatusRunning,
		"started_at": time.Now(),
	}
	for k, v := range fields {
		doc[k] = v
	}
	res, err := db.Collection(CollectionDiscoveryRuns).InsertOne(ctx, doc)
	if err != nil {
		t.Fatal(err)
	}
	return res.InsertedID.(primitive.ObjectID).Hex()
}

// readRunDoc reads a run document back as a raw map, so a test can assert on
// fields the typed model may not carry.
func readRunDoc(t *testing.T, ctx context.Context, db *DB, runID string) bson.M {
	t.Helper()
	oid, err := primitive.ObjectIDFromHex(runID)
	if err != nil {
		t.Fatal(err)
	}
	var out bson.M
	if err := db.Collection(CollectionDiscoveryRuns).FindOne(ctx, bson.M{"_id": oid}).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestInteg_RunRepo_CompleteCannotOverrideACancellation is the guard that
// keeps a hard kill terminal.
//
// Cancel is deliberate: the API writes `cancelled` and deletes the run's
// checkpoints. It does NOT change the attempt, so an agent still finishing
// its save matched on (_id, attempt) and flipped the run to `completed`.
// That was already wrong, and became destructive once this write started
// reporting whether it claimed the run — a claim licenses
// retireSupersededAttempts and discardCheckpoints, so a late Complete after
// a cancel would begin deleting on the strength of it.
func TestInteg_RunRepo_CompleteCannotOverrideACancellation(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	repo := NewRunRepository(db)

	runID := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusCancelled, "attempt": 1})

	applied, err := repo.Complete(ctx, runID, "disc-1", 3, 1)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if applied {
		t.Error("a late Complete claimed a cancelled run; it would then retire results and discard checkpoints")
	}
	run := readRunDoc(t, ctx, db, runID)
	if run["status"] != models.RunStatusCancelled {
		t.Errorf("status = %v, want it to stay cancelled", run["status"])
	}
	if _, ok := run["discovery_id"]; ok {
		t.Error("a cancelled run was given a discovery_id by a late Complete")
	}
}

// TestInteg_RunRepo_CompleteStillRecoversASweptRun is the other half, and the
// reason this guard is NOT the pending/running predicate Fail uses.
//
// The API's startup sweep marks in-flight runs `failed` WITHOUT reaping their
// agents — the premise the whole resume feature is built on. An agent that
// then finishes genuinely has a discovery to record. Refusing it would leave
// a complete result saved but unreachable behind a failed run, and invite a
// resume that re-runs analysis for nothing.
func TestInteg_RunRepo_CompleteStillRecoversASweptRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	repo := NewRunRepository(db)

	runID := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusFailed, "attempt": 1})

	applied, err := repo.Complete(ctx, runID, "disc-1", 3, 1)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if !applied {
		t.Fatal("an agent that finished after the sweep could not record its discovery")
	}
	run := readRunDoc(t, ctx, db, runID)
	if run["status"] != models.RunStatusCompleted {
		t.Errorf("status = %v, want completed", run["status"])
	}
	if run["discovery_id"] != "disc-1" {
		t.Errorf("discovery_id = %v, want disc-1", run["discovery_id"])
	}
}

// TestInteg_RunRepo_CompleteIsStillAttemptFenced keeps the fence this guard
// sits beside: a superseded attempt is excluded by its ATTEMPT, not by the
// run's status, which is why `failed` had to stay matchable above.
func TestInteg_RunRepo_CompleteIsStillAttemptFenced(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	repo := NewRunRepository(db)

	// The run has been resumed: it is running again, on attempt 2.
	runID := seedRunDoc(t, ctx, db, bson.M{"status": "running", "attempt": 2})

	applied, err := repo.Complete(ctx, runID, "disc-old", 1, 1)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if applied {
		t.Error("attempt 1's late Complete claimed a run that has moved to attempt 2")
	}
	run := readRunDoc(t, ctx, db, runID)
	if run["status"] != "running" {
		t.Errorf("status = %v, want the live attempt untouched", run["status"])
	}
}

// TestRunRepository_UpdateStatus_CannotReviveACancelledRun closes the last
// hole in "cancel stays terminal".
//
// A cancel does not change the attempt and does not stop the agent instantly:
// the API writes `cancelled` and kills the workload, and the process can emit
// one more SetPhase on the way out. That write sets status to `running`, which
// does not merely mislabel the run — it clears the `cancelled` that Complete's
// own guard tests for, so the pair of them undoes the cancellation entirely.
// And the resulting Complete reports a CLAIM, which is what licenses retiring
// other attempts' results and discarding the checkpoints.
func TestRunRepository_UpdateStatus_CannotReviveACancelledRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": "cancelled"}}); err != nil {
		t.Fatalf("seed cancelled: %v", err)
	}

	// The late phase update from an agent that has not died yet. Same
	// attempt, so the attempt fence alone lets it through.
	if err := repo.UpdateStatus(ctx, runID, models.RunStatusRunning, models.PhaseAnalysis, "analysing", 70, 1); err != nil {
		t.Fatalf("UpdateStatus returned error: %v", err)
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != "cancelled" {
		t.Errorf("Status = %q after a late phase update, want cancelled — reviving the run also re-opens Complete, which then claims it", got.Status)
	}
	if got.Phase == models.PhaseAnalysis {
		t.Errorf("Phase = %q: the update was applied despite the cancellation", got.Phase)
	}

	// And a cancelled run must stay uncompletable, which is the half of the
	// invariant that was already guarded — asserted here because it is what
	// the revival was defeating.
	applied, err := repo.Complete(ctx, runID, "disc-1", 3, 1)
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if applied {
		t.Error("Complete claimed a cancelled run")
	}
}

// TestRunRepository_UpdateStatus_StillUpdatesLiveAndSweptRuns is the
// counter-test, so the guard cannot be silently too restrictive.
//
// `running` is the ordinary case. `failed` has to keep working for the same
// reason Complete allows it: the API's startup sweep marks in-flight runs
// failed WITHOUT reaping their agents, and an agent that is still working has
// progress worth showing.
func TestRunRepository_UpdateStatus_StillUpdatesLiveAndSweptRuns(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	for _, seeded := range []string{"running", "failed"} {
		t.Run("from "+seeded, func(t *testing.T) {
			runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
			if err != nil {
				t.Fatalf("Create: %v", err)
			}
			oid, _ := primitive.ObjectIDFromHex(runID)
			if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": seeded}}); err != nil {
				t.Fatalf("seed %s: %v", seeded, err)
			}

			if err := repo.UpdateStatus(ctx, runID, models.RunStatusRunning, models.PhaseAnalysis, "analysing", 70, 1); err != nil {
				t.Fatalf("UpdateStatus: %v", err)
			}

			var got models.DiscoveryRun
			if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if got.Phase != models.PhaseAnalysis || got.Progress != 70 {
				t.Errorf("phase=%q progress=%d, want the update applied to a %s run", got.Phase, got.Progress, seeded)
			}
		})
	}
}

// TestRunRepository_MarkExplorationCheckpointRefusesACancelledRun closes the
// write half of the cancelled-run checkpoint race.
//
// Cancel is a hard kill that purges the checkpoints, but it leaves the attempt
// unchanged and the runners can return before the workload is actually gone.
// So a dying agent passes an attempt-only probe and re-creates a checkpoint
// row for a run that can never be resumed — and that row reads as "resumable"
// to the boot-time orphan sweep, which then holds the run's whole per-run
// vector collection open until the checkpoint TTL reclaims it.
func TestRunRepository_MarkExplorationCheckpointRefusesACancelledRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)

	// Still live: the marker lands and reports ownership.
	applied, err := repo.MarkExplorationCheckpoint(ctx, runID, 4, 1)
	if err != nil {
		t.Fatalf("MarkExplorationCheckpoint: %v", err)
	}
	if !applied {
		t.Fatal("a live run's marker must land")
	}

	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": "cancelled"}}); err != nil {
		t.Fatalf("seed cancelled: %v", err)
	}

	applied, err = repo.MarkExplorationCheckpoint(ctx, runID, 5, 1)
	if err != nil {
		t.Fatalf("MarkExplorationCheckpoint after cancel: %v", err)
	}
	if applied {
		t.Error("the marker landed on a cancelled run; the agent carries on checkpointing a run that can never be resumed")
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.LastCheckpointStep != 4 {
		t.Errorf("last_checkpoint_step = %d, want it frozen at 4", got.LastCheckpointStep)
	}
}

// TestRunRepository_ResumableOrActiveIDs guards both directions of the orphan
// sweep's keep-set, and the second direction is a regression this narrowing
// already caused once.
//
// Too wide, and a cancelled run's stray checkpoint row holds a Qdrant
// collection open until the TTL reclaims the row. Narrowed to `failed` — the
// only resumable status, which is what the first version asked for — and a
// RESUMED ATTEMPT THAT IS RUNNING gets dropped: those carry checkpoint rows
// too, and the sweep's active query can miss them because a resume keeps the
// run's original started_at. Another agent's boot sweep would then delete a
// live run's index under it, mid-flight.
func TestRunRepository_ResumableOrActiveIDs(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	ids := map[string]string{}
	for _, status := range []string{"failed", "cancelled", "completed", "running", "pending"} {
		id, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
		if err != nil {
			t.Fatalf("Create %s: %v", status, err)
		}
		oid, _ := primitive.ObjectIDFromHex(id)
		if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": status}}); err != nil {
			t.Fatalf("seed %s: %v", status, err)
		}
		ids[status] = id
	}

	all := []string{
		ids["failed"], ids["cancelled"], ids["completed"], ids["running"], ids["pending"],
		"not-an-objectid", primitive.NewObjectID().Hex(),
	}
	got, err := repo.ResumableOrActiveIDs(ctx, all)
	if err != nil {
		t.Fatalf("ResumableOrActiveIDs: %v", err)
	}

	kept := map[string]bool{}
	for _, id := range got {
		kept[id] = true
	}
	for _, want := range []string{"failed", "running", "pending"} {
		if !kept[ids[want]] {
			t.Errorf("a %s run was dropped from the keep-set; the sweep would delete the index of a run that still needs it", want)
		}
	}
	for _, unwanted := range []string{"cancelled", "completed"} {
		if kept[ids[unwanted]] {
			t.Errorf("a %s run was kept; nothing can ever want its index again", unwanted)
		}
	}
	if len(got) != 3 {
		t.Errorf("kept %d runs, want exactly 3 (failed, running, pending): %v", len(got), got)
	}

	if out, err := repo.ResumableOrActiveIDs(ctx, nil); err != nil || len(out) != 0 {
		t.Errorf("ResumableOrActiveIDs(nil) = %v, %v; want empty and no error", out, err)
	}
	if out, err := repo.ResumableOrActiveIDs(ctx, []string{"garbage"}); err != nil || len(out) != 0 {
		t.Errorf("ResumableOrActiveIDs(garbage) = %v, %v; want empty and no error — a malformed id cannot name a run", out, err)
	}
}

// TestRunRepository_AppendLifecycleRefusesACancelledRun keeps the lifecycle
// log from contradicting the run it describes.
//
// recordAttemptOutcome appends `completed` or `failed` just before the
// terminal write, and that write is already refused on a cancelled run. With
// the append unfenced the two disagreed: the run read `cancelled` while its
// lifecycle log — the human-readable record of what happened — claimed it
// completed.
func TestRunRepository_AppendLifecycleRefusesACancelledRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)

	// While live, events land.
	if err := repo.AppendLifecycle(ctx, runID, models.RunLifecycleEvent{Status: models.RunStatusRunning, Attempt: 1}, 1); err != nil {
		t.Fatalf("AppendLifecycle on a live run: %v", err)
	}

	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": "cancelled"}}); err != nil {
		t.Fatalf("seed cancelled: %v", err)
	}

	// The killed attempt reaches its persistence tail and reports success.
	if err := repo.AppendLifecycle(ctx, runID, models.RunLifecycleEvent{Status: models.RunStatusCompleted, Attempt: 1}, 1); err != nil {
		t.Fatalf("AppendLifecycle after cancel: %v", err)
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Lifecycle) != 1 {
		t.Fatalf("lifecycle has %d events, want 1 — the cancelled run recorded an outcome from the attempt it killed: %+v", len(got.Lifecycle), got.Lifecycle)
	}
	if got.Lifecycle[0].Status != models.RunStatusRunning {
		t.Errorf("surviving event = %q, want the pre-cancel one", got.Lifecycle[0].Status)
	}
}

// TestRunRepository_AddActiveTimeStillCountsOnACancelledRun is the line the
// cancellation guards are drawn along, asserted so a future sweep does not
// blanket-guard everything that is attempt-fenced.
//
// A lifecycle event asserts an OUTCOME, so a cancel must override it. Active
// compute is effort that really was spent and a cancel does not refund it —
// losing it would understate what the operator was charged for.
func TestRunRepository_AddActiveTimeStillCountsOnACancelledRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)

	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{"status": "cancelled"}}); err != nil {
		t.Fatalf("seed cancelled: %v", err)
	}

	if err := repo.AddActiveTime(ctx, runID, 90*time.Second, 1); err != nil {
		t.Fatalf("AddActiveTime: %v", err)
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.ActiveMs != 90_000 {
		t.Errorf("active_ms = %d, want 90000 — the work happened and a cancel does not refund it", got.ActiveMs)
	}
}

// A discard can land while an agent is still alive: the API's startup sweep
// marks in-flight runs failed WITHOUT reaping their agents, which is the
// whole reason the attempt fences exist. A discard does not bump the attempt,
// so an attempt-only comparison calls a discarded run "still yours" — the
// same blind spot a cancel had, and with a worse consequence, because the
// agent could write the run back to `running` or complete it and so
// un-discard itself.
func TestRunRepository_OwnershipAnswersDiscarded(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	now := time.Now()
	runID := seedRunDoc(t, ctx, db, bson.M{
		"attempt": 2, "status": models.RunStatusFailed, "discarded_at": now,
	})

	// The live attempt, a superseded one, and "unknown" all have to hear
	// "discarded" — it is a property of the run, not of who is asking.
	for _, attempt := range []int{2, 1, 0} {
		got, err := repo.Ownership(ctx, runID, attempt)
		if err != nil {
			t.Fatalf("attempt %d: %v", attempt, err)
		}
		if got != RunDiscarded {
			t.Errorf("Ownership(attempt %d) = %v, want RunDiscarded", attempt, got)
		}
	}

	// A cancel still outranks: it is checked first, and a run can be both.
	cancelled := seedRunDoc(t, ctx, db, bson.M{
		"attempt": 2, "status": models.RunStatusCancelled, "discarded_at": now,
	})
	if got, err := repo.Ownership(ctx, cancelled, 2); err != nil || got != RunCancelled {
		t.Errorf("Ownership on a cancelled+discarded run = %v (err %v), want RunCancelled", got, err)
	}
}

// The writes a surviving agent could use to un-discard a run. Each is fenced
// the way a cancel already was, so the refusal is atomic rather than
// depending on the agent noticing at its next ownership gate.
//
// Complete is the one that matters most, and it is also the one whose fence
// deliberately ADMITS a `failed` run: the sweep's `failed` is the API
// guessing a run died, and an agent that proves otherwise should get to
// record what it found. A discard is different in kind — the operator saying
// they do not want the run — so it must not be completable.
func TestRunRepository_DiscardedRunRefusesEveryResurrectingWrite(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	newDiscarded := func(t *testing.T) string {
		t.Helper()
		return seedRunDoc(t, ctx, db, bson.M{
			"attempt": 1, "status": models.RunStatusFailed, "discarded_at": time.Now(),
		})
	}

	t.Run("UpdateStatus cannot write it back to running", func(t *testing.T) {
		id := newDiscarded(t)
		// Returns only error, and a filter that matches nothing is not an
		// error — so the document is the assertion.
		if err := repo.UpdateStatus(ctx, id, models.RunStatusRunning, models.PhaseExploration, "resumed working", 40, 1); err != nil {
			t.Fatal(err)
		}
		var doc bson.M
		oid, _ := primitive.ObjectIDFromHex(id)
		if err := db.Collection(CollectionDiscoveryRuns).FindOne(ctx, bson.M{"_id": oid}).Decode(&doc); err != nil {
			t.Fatal(err)
		}
		if doc["status"] != models.RunStatusFailed {
			t.Errorf("status = %v, want it left failed", doc["status"])
		}
	})

	t.Run("MarkExplorationCheckpoint cannot re-arm Resume", func(t *testing.T) {
		id := newDiscarded(t)
		if applied, err := repo.MarkExplorationCheckpoint(ctx, id, 7, 1); err != nil {
			t.Fatal(err)
		} else if applied {
			t.Error("MarkExplorationCheckpoint applied to a discarded run")
		}
	})

	t.Run("Complete cannot resurrect it with a discovery", func(t *testing.T) {
		id := newDiscarded(t)
		if applied, err := repo.Complete(ctx, id, "disc-1", 3, 1); err != nil {
			t.Fatal(err)
		} else if applied {
			t.Error("Complete applied to a discarded run — it would reappear as the project's state, with a result")
		}
	})

	// The same writes must still work on a run the SWEEP failed, which is the
	// behaviour the discard fence must not have broken.
	t.Run("a swept-failed run is still completable", func(t *testing.T) {
		id := seedRunDoc(t, ctx, db, bson.M{"attempt": 1, "status": models.RunStatusFailed})
		if applied, err := repo.Complete(ctx, id, "disc-2", 3, 1); err != nil {
			t.Fatal(err)
		} else if !applied {
			t.Error("Complete was refused on a merely failed run; an agent that finishes after the sweep must still record its result")
		}
	})
}

// The orphan sweep's keep set. Discard purges the checkpoints, but a
// surviving agent's SaveStep can land a row afterwards — the marker is
// fenced, the row is not — and this reader enumerates what to EXCLUDE, by
// status, where a discarded run's status is `failed`: the one resumable
// state. One residual row was therefore enough to keep a discarded run's
// per-run Qdrant collection alive until the checkpoint TTL expired it.
func TestRunRepository_ResumableOrActiveIDs_ExcludesDiscarded(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	keep := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusFailed})
	discarded := seedRunDoc(t, ctx, db, bson.M{
		"status": models.RunStatusFailed, "discarded_at": time.Now(),
	})
	running := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusRunning})
	cancelled := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusCancelled})

	got, err := repo.ResumableOrActiveIDs(ctx, []string{keep, discarded, running, cancelled})
	if err != nil {
		t.Fatal(err)
	}
	in := map[string]bool{}
	for _, id := range got {
		in[id] = true
	}
	if !in[keep] {
		t.Error("a failed run that can still be resumed must keep its index")
	}
	if !in[running] {
		t.Error("a running run must keep its index — dropping a live run's index under it is the failure this polarity exists to avoid")
	}
	if in[cancelled] {
		t.Error("a cancelled run was kept")
	}
	if in[discarded] {
		t.Error("a DISCARDED run was kept; it can never be resumed, so its index can never be wanted again")
	}
}

// ListActiveRecent feeds the orphan sweep's keep set, and an id that enters
// through it stays in — excluding discarded runs from the checkpoint-derived
// half was not enough. An agent that survived the startup sweep can write
// `running` back onto a discarded run (including one on a build older than
// the discard fences), and that held the run's per-run vector collection open
// for the whole lookback window.
func TestRunRepository_ListActiveRecent_ExcludesDiscarded(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	now := time.Now()
	live := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusRunning, "started_at": now})
	pending := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusPending, "started_at": now})
	zombie := seedRunDoc(t, ctx, db, bson.M{
		"status": models.RunStatusRunning, "started_at": now, "discarded_at": now,
	})

	got, err := repo.ListActiveRecent(ctx, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	in := map[string]bool{}
	for _, r := range got {
		in[r.ID] = true
	}
	if !in[live] || !in[pending] {
		t.Error("a genuinely active run must be listed — this list is what stops the sweep dropping a live run's index")
	}
	if in[zombie] {
		t.Error("a discarded run was listed as active, which keeps its vector collection alive for the lookback window")
	}
}

// TestRunRepository_OwnershipAnswersPauseRequested is the probe half of
// operator pause (#508), against real documents.
//
// The ordering is the part worth pinning: a pause request is checked LAST,
// after cancellation, discard and the attempt comparison, because each of
// those means the run is not this attempt's to pause. Get the order wrong and
// a cancelled run's agent would write `paused` over the operator's cancel.
func TestRunRepository_OwnershipAnswersPauseRequested(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	now := time.Now()
	future := now.Add(30 * time.Minute)
	past := now.Add(-time.Minute)

	t.Run("a live request on this attempt", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 2, "pause_requested_at": now,
			"pause_requested_attempt": 2, "pause_deadline_at": future,
		})
		got, err := repo.Ownership(ctx, runID, 2)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunPauseRequested {
			t.Errorf("Ownership = %v, want RunPauseRequested", got)
		}
	})

	t.Run("a lapsed request reads as plain ownership", func(t *testing.T) {
		// The run simply carries on. This is what stops a request the agent
		// could never honour from pausing it hours later, unattended.
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 2, "pause_requested_at": past,
			"pause_requested_attempt": 2, "pause_deadline_at": past,
		})
		got, err := repo.Ownership(ctx, runID, 2)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunOwnedByThisAttempt {
			t.Errorf("Ownership = %v, want RunOwnedByThisAttempt for a lapsed request", got)
		}
	})

	t.Run("a request aimed at another attempt is ignored", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 3, "pause_requested_at": now,
			"pause_requested_attempt": 2, "pause_deadline_at": future,
		})
		got, err := repo.Ownership(ctx, runID, 3)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunOwnedByThisAttempt {
			t.Errorf("Ownership = %v, want RunOwnedByThisAttempt", got)
		}
	})

	t.Run("cancellation outranks a pause request", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{
			"status": models.RunStatusCancelled, "attempt": 2,
			"pause_requested_at": now, "pause_requested_attempt": 2,
			"pause_deadline_at": future,
		})
		got, err := repo.Ownership(ctx, runID, 2)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunCancelled {
			t.Errorf("Ownership = %v, want RunCancelled — a cancel is a hard kill and the agent must not write `paused` over it", got)
		}
	})

	t.Run("supersession outranks a pause request", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 3, "pause_requested_at": now,
			"pause_requested_attempt": 3, "pause_deadline_at": future,
		})
		got, err := repo.Ownership(ctx, runID, 2)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunTakenOverByAnotherAttempt {
			t.Errorf("Ownership = %v, want RunTakenOverByAnotherAttempt", got)
		}
	})

	t.Run("a discard outranks a pause request", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 2, "discarded_at": now,
			"pause_requested_at": now, "pause_requested_attempt": 2,
			"pause_deadline_at": future,
		})
		got, err := repo.Ownership(ctx, runID, 2)
		if err != nil {
			t.Fatal(err)
		}
		if got != RunDiscarded {
			t.Errorf("Ownership = %v, want RunDiscarded", got)
		}
	})
}

// TestRunRepository_Pause pins the write that ends a paused attempt: fenced
// like every other terminal-ish write, and deliberately NOT setting
// completed_at, because a paused run has not completed and two readers depend
// on that field meaning what it says.
func TestRunRepository_Pause(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	t.Run("applies and records the pause", func(t *testing.T) {
		now := time.Now()
		runID := seedRunDoc(t, ctx, db, bson.M{
			"attempt": 2, "pause_requested_at": now,
			"pause_requested_attempt": 2, "pause_deadline_at": now.Add(time.Hour),
		})

		applied, err := repo.Pause(ctx, runID, 2, "Paused after exploration step 7 — resume to continue", 90_000, 7, "bedrock", "us.anthropic.claude-sonnet-4-6")
		if err != nil || !applied {
			t.Fatalf("Pause() = (%v, %v), want (true, nil)", applied, err)
		}

		doc := readRunDoc(t, ctx, db, runID)
		if doc["status"] != models.RunStatusPaused {
			t.Errorf("status = %v, want paused", doc["status"])
		}
		if doc["last_paused_at"] == nil {
			t.Error("last_paused_at was not stamped")
		}
		// The pause stamps the resume marker itself, because the per-step
		// write is best-effort and reports success even when it errors — and
		// the dashboard gates Resume on this field, so losing it would leave
		// a resumable run showing only Cancel.
		if got, _ := doc["last_checkpoint_step"].(int32); got != 7 {
			t.Errorf("last_checkpoint_step = %v, want 7 stamped by the pause", doc["last_checkpoint_step"])
		}
		if _, ok := doc["completed_at"]; ok {
			t.Error("completed_at was set on a paused run; GetLatestByProject and the dashboard's elapsed label both read it as an ending")
		}
		// The request is served, so it stops being pending.
		for _, k := range []string{"pause_requested_at", "pause_requested_attempt", "pause_deadline_at"} {
			if _, ok := doc[k]; ok {
				t.Errorf("%s survived the pause; the dashboard reads its presence as still-pausing", k)
			}
		}
		// The attempt's compute is booked by the SAME update, so there is no
		// window in which the run is visibly `paused` and the increment has
		// not landed — an immediate resume in that window would bump the
		// attempt and an attempt-fenced increment would then match nothing,
		// losing the whole attempt's compute. Reported by a Codex round.
		if got, _ := doc["active_ms"].(int64); got != 90_000 {
			t.Errorf("active_ms = %v, want 90000 booked atomically with the status", doc["active_ms"])
		}
		// The lifecycle event is in the same update, because BeginResume
		// clears the scalar fields and this is the only record that survives
		// a later resume.
		events, _ := doc["lifecycle"].(bson.A)
		if len(events) != 1 {
			t.Fatalf("lifecycle events = %d, want 1", len(events))
		}
		ev, _ := events[0].(bson.M)
		if ev["status"] != models.RunStatusPaused {
			t.Errorf("lifecycle event status = %v, want paused", ev["status"])
		}
		if ev["attempt"] != int32(2) {
			t.Errorf("lifecycle event attempt = %v, want 2", ev["attempt"])
		}
		// Provenance, because a paused attempt never reaches
		// recordAttemptOutcome and this event is the only record of which
		// model ran it — the case the field exists for is precisely an
		// operator who pauses, changes the model, and resumes.
		if ev["llm_provider"] != "bedrock" || ev["llm_model"] != "us.anthropic.claude-sonnet-4-6" {
			t.Errorf("lifecycle event provenance = %v/%v, want bedrock/us.anthropic.claude-sonnet-4-6", ev["llm_provider"], ev["llm_model"])
		}
	})

	t.Run("refused for an attempt that no longer owns the run", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{"attempt": 3})
		applied, err := repo.Pause(ctx, runID, 2, "detail", 0, 0, "", "")
		if err != nil {
			t.Fatal(err)
		}
		if applied {
			t.Error("a superseded attempt paused a run it does not own")
		}
	})

	t.Run("refused on a run that is not running", func(t *testing.T) {
		for _, status := range []string{
			models.RunStatusCompleted, models.RunStatusFailed,
			models.RunStatusCancelled, models.RunStatusPending,
		} {
			runID := seedRunDoc(t, ctx, db, bson.M{"status": status, "attempt": 1})
			applied, err := repo.Pause(ctx, runID, 1, "detail", 0, 0, "", "")
			if err != nil {
				t.Fatal(err)
			}
			if applied {
				t.Errorf("status %s: a pause was written over it", status)
			}
		}
	})

	t.Run("refused on a discarded run", func(t *testing.T) {
		runID := seedRunDoc(t, ctx, db, bson.M{"attempt": 1, "discarded_at": time.Now()})
		applied, err := repo.Pause(ctx, runID, 1, "detail", 0, 0, "", "")
		if err != nil {
			t.Fatal(err)
		}
		if applied {
			t.Error("a discarded run was written back to a resumable status")
		}
	})
}

// TestRunRepository_ResumableOrActiveIDsKeepsAPausedRun. A paused run is
// resumable, so the agent's boot-time orphan sweep must keep its per-run
// vector collection — dropping it would make the resume pay to re-embed every
// step it replays.
func TestRunRepository_ResumableOrActiveIDsKeepsAPausedRun(t *testing.T) {
	db, cleanup := setupMongoDB(t)
	defer cleanup()
	ctx := context.Background()
	repo := NewRunRepository(db)

	paused := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusPaused, "attempt": 1})
	cancelled := seedRunDoc(t, ctx, db, bson.M{"status": models.RunStatusCancelled, "attempt": 1})

	ids, err := repo.ResumableOrActiveIDs(ctx, []string{paused, cancelled})
	if err != nil {
		t.Fatal(err)
	}
	var keptPaused, keptCancelled bool
	for _, id := range ids {
		if id == paused {
			keptPaused = true
		}
		if id == cancelled {
			keptCancelled = true
		}
	}
	if !keptPaused {
		t.Error("a paused run was dropped from the keep set; its resume would re-embed every replayed step")
	}
	if keptCancelled {
		t.Error("a cancelled run was kept; it can never be resumed")
	}
}

// TestRunRepository_PinScoringConfigIsWriteOnce is the resume guarantee, at
// the write.
//
// Severity is magnitude x the analysis area's weight, and the weight is
// configuration. A resume can happen days after the attempt it continues, so
// the first attempt records the weighting it was scored under and every later
// attempt reads that record back -- otherwise a weight someone changed in
// between would score the second half of a run against different numbers from
// the first.
//
// Against a real server rather than a fake, because what is being asserted is
// the conditional update itself: the write matches only a run with no pinned
// configuration, and a mock of UpdateOne would assert the query this test
// exists to check.
func TestRunRepository_PinScoringConfigIsWriteOnce(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-pin"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	override := 1.5
	first := gomodels.RunScoringConfig{
		CategoryWeights: map[string]float64{"compliance": 3.0},
		Areas: map[string]gomodels.RunAreaRisk{
			"consent": {RiskCategories: []string{"compliance"}, SeverityWeight: &override},
		},
	}

	// Attempt 1 writes it, and gets its own answer back.
	got, err := repo.PinScoringConfig(ctx, runID, first)
	if err != nil {
		t.Fatalf("PinScoringConfig (attempt 1): %v", err)
	}
	if got == nil {
		t.Fatal("attempt 1 got no configuration back")
	}
	if got.CategoryWeights["compliance"] != 3.0 {
		t.Errorf("attempt 1 weights = %v, want compliance at 3.0", got.CategoryWeights)
	}
	area, ok := got.Areas["consent"]
	if !ok {
		t.Fatalf("attempt 1 areas = %v, want consent", got.Areas)
	}
	if len(area.RiskCategories) != 1 || area.RiskCategories[0] != "compliance" {
		t.Errorf("consent categories = %v", area.RiskCategories)
	}
	if area.SeverityWeight == nil || *area.SeverityWeight != 1.5 {
		t.Errorf("consent override = %v, want 1.5", area.SeverityWeight)
	}

	// The project is then re-weighted, and attempt 2 asks to pin the new
	// weights. It must get attempt 1's back, and the document must still hold
	// attempt 1's.
	second := gomodels.RunScoringConfig{
		CategoryWeights: map[string]float64{"compliance": 1.0, "revenue_leak": 2.0},
	}
	again, err := repo.PinScoringConfig(ctx, runID, second)
	if err != nil {
		t.Fatalf("PinScoringConfig (attempt 2): %v", err)
	}
	if again == nil {
		t.Fatal("attempt 2 got no configuration back")
	}
	if again.CategoryWeights["compliance"] != 3.0 {
		t.Errorf("attempt 2 weights = %v, want attempt 1's compliance at 3.0", again.CategoryWeights)
	}
	if _, leaked := again.CategoryWeights["revenue_leak"]; leaked {
		t.Error("attempt 2's own weights were applied; a resume must be scored with the weights the run started with")
	}
	if len(again.Areas) != 1 {
		t.Errorf("attempt 2 areas = %v, want attempt 1's single area", again.Areas)
	}

	// And the stored document agrees, read back through the driver rather
	// than through the repository that wrote it.
	stored := readRunDoc(t, ctx, db, runID)
	cfg, ok := stored["scoring_config"].(bson.M)
	if !ok {
		t.Fatalf("scoring_config is %T, want a sub-document", stored["scoring_config"])
	}
	weights, ok := cfg["category_weights"].(bson.M)
	if !ok {
		t.Fatalf("category_weights is %T", cfg["category_weights"])
	}
	if weights["compliance"] != 3.0 {
		t.Errorf("stored compliance weight = %v, want 3", weights["compliance"])
	}
	if _, leaked := weights["revenue_leak"]; leaked {
		t.Error("attempt 2's weights were written into the document")
	}
}

// TestRunRepository_PinScoringConfigPinsAnEmptyConfiguration -- a project with
// nothing configured still pins, and the pin is distinguishable from a run
// that predates the field.
//
// The distinction is the point: a run started with no taxonomy must stay
// unweighted when it is resumed after someone adds one, and a document with no
// `scoring_config` at all is a run from before any of this existed.
func TestRunRepository_PinScoringConfigPinsAnEmptyConfiguration(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-empty"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	got, err := repo.PinScoringConfig(ctx, runID, gomodels.RunScoringConfig{})
	if err != nil {
		t.Fatalf("PinScoringConfig: %v", err)
	}
	if got == nil {
		t.Fatal("an empty configuration came back nil, which is how a pre-feature run reads")
	}
	if len(got.CategoryWeights) != 0 || len(got.Areas) != 0 {
		t.Errorf("got %+v, want an empty configuration", got)
	}

	// Re-pinning with weights now configured must not take.
	again, err := repo.PinScoringConfig(ctx, runID, gomodels.RunScoringConfig{
		CategoryWeights: map[string]float64{"compliance": 3.0},
	})
	if err != nil {
		t.Fatalf("PinScoringConfig (again): %v", err)
	}
	if len(again.CategoryWeights) != 0 {
		t.Errorf("got %v, want the empty configuration the run started with", again.CategoryWeights)
	}
}

// TestRunRepository_PinScoringConfigOnAMissingRun -- reported rather than
// silently scoring against a configuration that belongs to nothing.
func TestRunRepository_PinScoringConfigOnAMissingRun(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	if _, err := repo.PinScoringConfig(ctx, primitive.NewObjectID().Hex(), gomodels.RunScoringConfig{}); err == nil {
		t.Error("pinning a configuration on a run that does not exist should be an error")
	}
	if _, err := repo.PinScoringConfig(ctx, "not-an-object-id", gomodels.RunScoringConfig{}); err == nil {
		t.Error("an invalid run id should be an error")
	}
}

// TestRunRepository_AResumeNeverPinsAConfiguration is the round-1 finding, and
// the case the whole field exists for.
//
// A run started before `scoring_config` existed was scored with no weights at
// all, and resuming it restores its completed areas rather than re-scoring
// them. Pinning the project's CURRENT weights on the way back in would score
// the rest of that run against them and leave one result half unweighted and
// half weighted — the exact outcome the pin is here to prevent, arrived at by
// the pin itself.
//
// So a resume READS and never writes, and takes nil for an answer. An
// attempt-1 process that died before its pin landed is indistinguishable from
// a legacy run, and the same answer is right for it.
func TestRunRepository_AResumeNeverPinsAConfiguration(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-legacy"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}

	// The read a resume does: nothing pinned, so nothing to score against.
	run, err := repo.GetByID(ctx, runID)
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if run.ScoringConfig != nil {
		t.Fatalf("a fresh run document already carries a pin: %+v", run.ScoringConfig)
	}

	// And the document still carries nothing, which is what distinguishes it
	// from a run deliberately pinned with nothing configured.
	stored := readRunDoc(t, ctx, db, runID)
	if _, present := stored["scoring_config"]; present {
		t.Errorf("scoring_config is present on a run nothing pinned: %v", stored["scoring_config"])
	}
}

// TestRunRepository_FailWithLifecycle_WritesBothHalvesAtOnce is why the method
// exists rather than two calls.
//
// agentserver's failure seam owns both halves of the record: the status, which
// is what the dashboard shows now, and the lifecycle event, which is what
// survives a resume — BeginResume clears `error` and `completed_at` on the
// stated grounds that the lifecycle log keeps the failure. Written separately,
// a resume landing between them takes the status, advances the attempt, and
// the attempt-fenced event that was meant to follow matches nothing, leaving
// the run with no record of why it failed at all.
func TestRunRepository_FailWithLifecycle_WritesBothHalvesAtOnce(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{
		"status": models.RunStatusRunning, "attempt": 2,
	}}); err != nil {
		t.Fatalf("seed running: %v", err)
	}

	landed, err := repo.FailWithLifecycle(ctx, runID, "", "schema cache is empty", 2, models.RunLifecycleEvent{
		Status:  models.RunStatusFailed,
		Attempt: 2,
		Reason:  "schema cache is empty",
	})
	if err != nil {
		t.Fatalf("FailWithLifecycle: %v", err)
	}
	if !landed {
		t.Fatal("write did not land on a running run owned by this attempt")
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != models.RunStatusFailed {
		t.Errorf("Status = %q, want failed", got.Status)
	}
	if got.Error != "schema cache is empty" {
		t.Errorf("Error = %q, want the agent's own message", got.Error)
	}
	if len(got.Lifecycle) != 1 {
		t.Fatalf("Lifecycle has %d events, want the one this write carried", len(got.Lifecycle))
	}
	ev := got.Lifecycle[0]
	if ev.Status != models.RunStatusFailed || ev.Reason != "schema cache is empty" || ev.Attempt != 2 {
		t.Errorf("lifecycle event = %+v, want failed/attempt 2 with the reason", ev)
	}
	if ev.At.IsZero() {
		t.Error("lifecycle event landed without a timestamp")
	}
}

// TestRunRepository_FailWithLifecycle_LeavesNoOrphanEvent: the status fence
// has to govern the event too. A run the orchestrator already failed with its
// own message, or that the user cancelled, must not grow a second "failed"
// event claiming a different reason — the lifecycle log is the human-readable
// record, and an entry that contradicts the status beside it is worse than no
// entry.
func TestRunRepository_FailWithLifecycle_LeavesNoOrphanEvent(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	for _, status := range []string{models.RunStatusCompleted, models.RunStatusCancelled, models.RunStatusFailed} {
		t.Run(status, func(t *testing.T) {
			runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
			if err != nil {
				t.Fatalf("Create: %v", err)
			}
			oid, _ := primitive.ObjectIDFromHex(runID)
			if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{
				"status": status, "error": "the reason that was already recorded",
			}}); err != nil {
				t.Fatalf("seed %s: %v", status, err)
			}

			landed, err := repo.FailWithLifecycle(ctx, runID, "", "a later, wrong reason", 1, models.RunLifecycleEvent{
				Status: models.RunStatusFailed, Attempt: 1, Reason: "a later, wrong reason",
			})
			if err != nil {
				t.Fatalf("FailWithLifecycle: %v", err)
			}
			if landed {
				t.Errorf("write reported landing on a %s run", status)
			}

			var got models.DiscoveryRun
			if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if got.Status != status {
				t.Errorf("Status = %q, want %q left alone", got.Status, status)
			}
			if got.Error != "the reason that was already recorded" {
				t.Errorf("Error = %q, want the reason that was already there", got.Error)
			}
			if len(got.Lifecycle) != 0 {
				t.Errorf("Lifecycle grew to %d events on a %s run", len(got.Lifecycle), status)
			}
		})
	}
}

// TestRunRepository_FailWithLifecycle_IsAttemptFenced: a superseded attempt
// writes neither half. Same fence as Fail, asserted here because the event is
// a second payload travelling on it.
func TestRunRepository_FailWithLifecycle_IsAttemptFenced(t *testing.T) {
	ctx := context.Background()
	db, cleanup := setupMongoDB(t)
	defer cleanup()

	repo := NewRunRepository(db)
	runID, err := repo.Create(ctx, &models.DiscoveryRun{ProjectID: "proj-1"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	oid, _ := primitive.ObjectIDFromHex(runID)
	if _, err := db.Collection("discovery_runs").UpdateByID(ctx, oid, bson.M{"$set": bson.M{
		"status": models.RunStatusRunning, "attempt": 3,
	}}); err != nil {
		t.Fatalf("seed running: %v", err)
	}

	landed, err := repo.FailWithLifecycle(ctx, runID, "", "the dead attempt's error", 2, models.RunLifecycleEvent{
		Status: models.RunStatusFailed, Attempt: 2, Reason: "the dead attempt's error",
	})
	if err != nil {
		t.Fatalf("FailWithLifecycle: %v", err)
	}
	if landed {
		t.Error("attempt 2 reported landing a write on a run that has moved to attempt 3")
	}

	var got models.DiscoveryRun
	if err := db.Collection("discovery_runs").FindOne(ctx, bson.M{"_id": oid}).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Status != models.RunStatusRunning {
		t.Errorf("Status = %q, want the live attempt's running left alone", got.Status)
	}
	if len(got.Lifecycle) != 0 {
		t.Errorf("Lifecycle grew to %d events from a superseded attempt", len(got.Lifecycle))
	}
}
