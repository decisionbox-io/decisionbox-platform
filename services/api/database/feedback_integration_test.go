//go:build integration

package database

import (
	"context"
	"strings"
	"sync"
	"testing"

	goauth "github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// --- helpers ---

func fbRating(discoveryID, userID, targetType, targetID, rating, comment string) *models.Feedback {
	return &models.Feedback{
		ProjectID:   "proj-fb",
		DiscoveryID: discoveryID,
		UserID:      userID,
		TargetType:  targetType,
		TargetID:    targetID,
		Rating:      rating,
		Comment:     comment,
	}
}

// --- the bug ---

func TestInteg_Feedback_TwoReadersBothKeepTheirRating(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	if _, err := repo.Upsert(ctx, fbRating("disc-two", "alice", "insight", "i-1", models.RatingLike, "useful")); err != nil {
		t.Fatalf("alice: %v", err)
	}
	// Against the old schema this is an E11000 from the three-field unique
	// index — which is exactly why the migration has to drop it.
	got, err := repo.Upsert(ctx, fbRating("disc-two", "bob", "insight", "i-1", models.RatingDislike, "wrong metric"))
	if err != nil {
		t.Fatalf("bob: %v", err)
	}

	if got.Likes != 1 || got.Dislikes != 1 {
		t.Errorf("totals = %d like / %d dislike, want 1/1", got.Likes, got.Dislikes)
	}
	if got.Mine == nil || got.Mine.Rating != models.RatingDislike || got.Mine.Comment != "wrong metric" {
		t.Errorf("bob's own = %+v, want his dislike", got.Mine)
	}
	if got.Mine.ID == "" {
		t.Error("own row carries no id — the admin delete route addresses rows by id")
	}

	// Alice's survives untouched.
	entries, err := repo.ListByDiscovery(ctx, "disc-two", "alice")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %d, want 1", len(entries))
	}
	if entries[0].Mine == nil || entries[0].Mine.Rating != models.RatingLike || entries[0].Mine.Comment != "useful" {
		t.Errorf("alice's own = %+v, want her like with her comment", entries[0].Mine)
	}
}

func TestInteg_Feedback_SameReaderUpsertsInPlace(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	if _, err := repo.Upsert(ctx, fbRating("disc-same", "alice", "insight", "i-1", models.RatingLike, "")); err != nil {
		t.Fatalf("first: %v", err)
	}
	got, err := repo.Upsert(ctx, fbRating("disc-same", "alice", "insight", "i-1", models.RatingDislike, "changed my mind"))
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if got.Likes != 0 || got.Dislikes != 1 {
		t.Errorf("totals = %d/%d, want 0 like / 1 dislike", got.Likes, got.Dislikes)
	}

	n, err := testDB.Collection("feedback").CountDocuments(ctx, bson.M{"discovery_id": "disc-same"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Errorf("rows = %d, want 1 — re-rating must replace, not accumulate", n)
	}
}

func TestInteg_Feedback_UniqueIndexRejectsADuplicateRow(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection("feedback")

	doc := bson.M{
		"discovery_id": "disc-uq", "target_type": "insight",
		"target_id": "i-1", "user_id": "alice", "rating": models.RatingLike,
	}
	if _, err := col.InsertOne(ctx, doc); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	_, err := col.InsertOne(ctx, doc)
	if !mongo.IsDuplicateKeyError(err) {
		t.Fatalf("second insert error = %v, want a duplicate-key error — one row per (target, reader) is not enforced", err)
	}

	// A different reader on the same target is NOT a duplicate.
	doc["user_id"] = "bob"
	if _, err := col.InsertOne(ctx, doc); err != nil {
		t.Fatalf("second reader rejected: %v", err)
	}
}

// --- migration ---

// TestInteg_Feedback_MigrationFromTheSharedRecordSchema runs the migration
// against a collection in exactly the state an existing deployment is in:
// rows with no author, and the legacy three-field unique index.
//
// It uses its OWN collection so it cannot be disturbed by the rest of this
// package (which writes several rows per target, and so would make the legacy
// unique index impossible to create) and cannot disturb it.
func TestInteg_Feedback_MigrationFromTheSharedRecordSchema(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection("feedback_migration_scratch")
	t.Cleanup(func() { _ = col.Drop(ctx) })
	_ = col.Drop(ctx)

	// --- the old world ---
	if _, err := col.Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "discovery_id", Value: 1}}},
		{Keys: legacyFeedbackTargetKey, Options: options.Index().SetUnique(true)},
	}); err != nil {
		t.Fatalf("create legacy indexes: %v", err)
	}
	if _, err := col.InsertOne(ctx, bson.M{
		"project_id": "proj-fb", "discovery_id": "disc-mig",
		"target_type": "insight", "target_id": "i-1", "rating": models.RatingLike,
		"comment": "rated before ratings had authors",
	}); err != nil {
		t.Fatalf("seed legacy row: %v", err)
	}

	legacyName := indexNameForKey(t, ctx, col, legacyFeedbackTargetKey)
	if legacyName == "" {
		t.Fatal("legacy unique index not created — the test is not reproducing the old world")
	}

	// --- the migration ---
	runMigration := func() {
		t.Helper()
		if _, err := col.UpdateMany(ctx,
			bson.M{"user_id": bson.M{"$exists": false}},
			bson.M{"$set": bson.M{"user_id": goauth.AnonymousSubject}},
		); err != nil {
			t.Fatalf("backfill: %v", err)
		}
		if err := dropLegacyIndexes(ctx, col, []bson.D{legacyFeedbackTargetKey}); err != nil {
			t.Fatalf("drop legacy indexes: %v", err)
		}
		if _, err := col.Indexes().CreateMany(ctx, feedbackIndexes()); err != nil {
			t.Fatalf("create new indexes: %v", err)
		}
	}
	runMigration()

	// The unattributed row now has an owner.
	var row bson.M
	if err := col.FindOne(ctx, bson.M{"discovery_id": "disc-mig"}).Decode(&row); err != nil {
		t.Fatalf("read back: %v", err)
	}
	if row["user_id"] != goauth.AnonymousSubject {
		t.Errorf("user_id = %v, want %q", row["user_id"], goauth.AnonymousSubject)
	}

	// The legacy index is gone and the new one is there.
	if n := indexNameForKey(t, ctx, col, legacyFeedbackTargetKey); n != "" {
		t.Errorf("legacy unique index %q survived — a second reader is still rejected", n)
	}
	if !hasIndexNamed(t, ctx, col, "uq_feedback_target_user") {
		t.Error("uq_feedback_target_user missing")
	}

	// Two readers can now both rate the migrated target.
	for _, user := range []string{"alice", "bob"} {
		if _, err := col.InsertOne(ctx, bson.M{
			"discovery_id": "disc-mig", "target_type": "insight",
			"target_id": "i-1", "user_id": user, "rating": models.RatingLike,
		}); err != nil {
			t.Fatalf("%s could not rate the migrated target: %v", user, err)
		}
	}

	// Idempotent: running it again changes nothing.
	before, err := col.CountDocuments(ctx, bson.M{})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	runMigration()
	after, err := col.CountDocuments(ctx, bson.M{})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if before != after {
		t.Errorf("rows %d -> %d across a second migration, want unchanged", before, after)
	}
	if !hasIndexNamed(t, ctx, col, "uq_feedback_target_user") {
		t.Error("uq_feedback_target_user lost on the second run")
	}
}

func TestInteg_Feedback_InitDatabaseLeavesTheNewIndexSet(t *testing.T) {
	ctx := context.Background()
	col := testDB.Collection("feedback")

	// TestMain already ran InitDatabase; run it again to pin idempotence.
	if err := InitDatabase(ctx, testDB); err != nil {
		t.Fatalf("InitDatabase: %v", err)
	}
	if !hasIndexNamed(t, ctx, col, "uq_feedback_target_user") {
		t.Error("uq_feedback_target_user missing after InitDatabase")
	}
	if n := indexNameForKey(t, ctx, col, legacyFeedbackTargetKey); n != "" {
		t.Errorf("InitDatabase left the legacy unique index %q in place", n)
	}
}

func TestInteg_Feedback_DropLegacyIndexesOnAMissingCollection(t *testing.T) {
	// A fresh deployment has no collection yet. That is the normal state, not
	// an error.
	ctx := context.Background()
	col := testDB.Collection("feedback_absent_scratch")
	if err := dropLegacyIndexes(ctx, col, []bson.D{legacyFeedbackTargetKey}); err != nil {
		t.Errorf("dropLegacyIndexes on a collection that does not exist: %v", err)
	}
}

// --- backfilled rows behave as the issue asks ---

func TestInteg_Feedback_BackfilledRowIsCountedAndOwnedByTheNoAuthCaller(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)
	col := testDB.Collection("feedback")

	// A row as it looks after the backfill.
	if _, err := col.InsertOne(ctx, bson.M{
		"project_id": "proj-fb", "discovery_id": "disc-legacy",
		"target_type": "insight", "target_id": "i-1",
		"rating": models.RatingLike, "user_id": goauth.AnonymousSubject,
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	// To an authenticated principal it is nobody's, but it counts.
	entries, err := repo.ListByDiscovery(ctx, "disc-legacy", "alice")
	if err != nil {
		t.Fatalf("list as alice: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %d, want 1", len(entries))
	}
	if entries[0].Mine != nil {
		t.Errorf("mine = %+v for alice, want null — nobody can claim a rating written before ratings had authors", entries[0].Mine)
	}
	if entries[0].Likes != 1 {
		t.Errorf("likes = %d, want 1 — the rating must still count", entries[0].Likes)
	}

	// To the no-auth caller it is theirs, and re-rating updates it in place.
	entries, err = repo.ListByDiscovery(ctx, "disc-legacy", goauth.AnonymousSubject)
	if err != nil {
		t.Fatalf("list as the no-auth subject: %v", err)
	}
	if entries[0].Mine == nil {
		t.Fatal("mine = null for the no-auth caller — with authentication off there is one reader and the rating is theirs")
	}

	got, err := repo.Upsert(ctx, fbRating("disc-legacy", goauth.AnonymousSubject, "insight", "i-1", models.RatingDislike, "on reflection, no"))
	if err != nil {
		t.Fatalf("re-rate: %v", err)
	}
	if got.Likes != 0 || got.Dislikes != 1 {
		t.Errorf("totals = %d/%d, want 0 like / 1 dislike — the re-rating should replace, not add a second row", got.Likes, got.Dislikes)
	}
	n, err := col.CountDocuments(ctx, bson.M{"discovery_id": "disc-legacy"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Errorf("rows = %d, want 1 — one human must not count twice", n)
	}
}

// --- reads ---

func TestInteg_Feedback_ListByDiscovery(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	seed := []*models.Feedback{
		fbRating("disc-list", "alice", "insight", "i-1", models.RatingLike, "alice says"),
		fbRating("disc-list", "bob", "insight", "i-1", models.RatingLike, "bob says"),
		fbRating("disc-list", "carol", "insight", "i-1", models.RatingDislike, "carol says"),
		fbRating("disc-list", "bob", "recommendation", "r-1", models.RatingLike, "bob on the rec"),
		fbRating("disc-list", "alice", "exploration_step", "3", models.RatingDislike, ""),
		// Another run — must not appear.
		fbRating("disc-other", "alice", "insight", "i-9", models.RatingLike, ""),
	}
	for _, fb := range seed {
		if _, err := repo.Upsert(ctx, fb); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	entries, err := repo.ListByDiscovery(ctx, "disc-list", "alice")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 3 {
		t.Fatalf("entries = %d, want 3 rated targets: %+v", len(entries), entries)
	}

	// Stable order: (target_type, target_id).
	wantOrder := [][2]string{{"exploration_step", "3"}, {"insight", "i-1"}, {"recommendation", "r-1"}}
	for i, want := range wantOrder {
		if entries[i].TargetType != want[0] || entries[i].TargetID != want[1] {
			t.Errorf("entry %d = %s:%s, want %s:%s", i, entries[i].TargetType, entries[i].TargetID, want[0], want[1])
		}
		if entries[i].DiscoveryID != "disc-list" {
			t.Errorf("entry %d discovery_id = %q, want disc-list", i, entries[i].DiscoveryID)
		}
	}

	ins := entries[1]
	if ins.Likes != 2 || ins.Dislikes != 1 {
		t.Errorf("insight totals = %d/%d, want 2 like / 1 dislike", ins.Likes, ins.Dislikes)
	}
	if ins.Mine == nil || ins.Mine.Comment != "alice says" {
		t.Errorf("mine = %+v, want alice's row", ins.Mine)
	}

	rec := entries[2]
	if rec.Mine != nil {
		t.Errorf("mine = %+v on a target alice never rated, want null", rec.Mine)
	}
	if rec.Likes != 1 {
		t.Errorf("recommendation likes = %d, want 1", rec.Likes)
	}

	// No other reader's comment may be reachable from alice's read.
	for _, e := range entries {
		if e.Mine == nil {
			continue
		}
		for _, leak := range []string{"bob says", "carol says", "bob on the rec"} {
			if strings.Contains(e.Mine.Comment, leak) {
				t.Errorf("another reader's comment %q reached alice", leak)
			}
		}
		if e.Mine.UserID != "alice" {
			t.Errorf("mine.user_id = %q, want alice", e.Mine.UserID)
		}
	}
}

func TestInteg_Feedback_ListByDiscovery_NoRows(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)
	entries, err := repo.ListByDiscovery(ctx, "disc-never-rated", "alice")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("entries = %d, want 0 — an unrated run has no entries, not empty ones", len(entries))
	}
}

// --- withdrawal ---

func TestInteg_Feedback_DeleteMine(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	for _, fb := range []*models.Feedback{
		fbRating("disc-del", "alice", "insight", "i-1", models.RatingLike, ""),
		fbRating("disc-del", "bob", "insight", "i-1", models.RatingLike, "bob stays"),
	} {
		if _, err := repo.Upsert(ctx, fb); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	got, err := repo.DeleteMine(ctx, "disc-del", "alice", "insight", "i-1")
	if err != nil {
		t.Fatalf("DeleteMine: %v", err)
	}
	if got.Mine != nil {
		t.Errorf("mine = %+v after withdrawing, want null", got.Mine)
	}
	if got.Likes != 1 {
		t.Errorf("likes = %d, want 1 — bob's rating must survive alice's withdrawal", got.Likes)
	}

	entries, err := repo.ListByDiscovery(ctx, "disc-del", "bob")
	if err != nil {
		t.Fatalf("list as bob: %v", err)
	}
	if len(entries) != 1 || entries[0].Mine == nil || entries[0].Mine.Comment != "bob stays" {
		t.Fatalf("bob's rating did not survive: %+v", entries)
	}
}

func TestInteg_Feedback_DeleteMine_Idempotent(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	got, err := repo.DeleteMine(ctx, "disc-idem", "alice", "insight", "i-1")
	if err != nil {
		t.Fatalf("DeleteMine with nothing to remove: %v", err)
	}
	if got == nil {
		t.Fatal("got nil, want the empty state so a caller can clear its card from it")
	}
	if got.Mine != nil || got.Likes != 0 || got.Dislikes != 0 {
		t.Errorf("got %+v, want the empty state", got)
	}
	if got.DiscoveryID != "disc-idem" || got.TargetType != "insight" || got.TargetID != "i-1" {
		t.Errorf("target not echoed back: %+v", got)
	}
}

func TestInteg_Feedback_DeleteMine_LastRatingLeavesTheEmptyState(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	if _, err := repo.Upsert(ctx, fbRating("disc-last", "alice", "insight", "i-1", models.RatingLike, "")); err != nil {
		t.Fatalf("seed: %v", err)
	}
	got, err := repo.DeleteMine(ctx, "disc-last", "alice", "insight", "i-1")
	if err != nil {
		t.Fatalf("DeleteMine: %v", err)
	}
	if got.Mine != nil || got.Likes != 0 {
		t.Errorf("got %+v, want the empty state", got)
	}

	entries, err := repo.ListByDiscovery(ctx, "disc-last", "alice")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("entries = %d, want 0 — the target is no longer rated", len(entries))
	}
}

// --- the admin delete ---

func TestInteg_Feedback_Delete_RemovesAnyReadersRow(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	bob := fbRating("disc-admin", "bob", "insight", "i-1", models.RatingLike, "")
	got, err := repo.Upsert(ctx, bob)
	if err != nil {
		t.Fatalf("seed: %v", err)
	}
	if got.Mine == nil || got.Mine.ID == "" {
		t.Fatal("no row id to delete by")
	}

	if err := repo.Delete(ctx, got.Mine.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	entries, err := repo.ListByDiscovery(ctx, "disc-admin", "bob")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("entries = %d, want 0", len(entries))
	}
}

func TestInteg_Feedback_Delete_InvalidID(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)
	if err := repo.Delete(ctx, "not-an-objectid"); err == nil {
		t.Error("Delete with a malformed id returned nil, want an error")
	}
}

// --- races ---

func TestInteg_Feedback_ConcurrentUpsertBySameReaderMakesOneRow(t *testing.T) {
	// A double-clicked thumb: both calls find no row and both try to insert,
	// and the unique index rejects one. Without the retry in Upsert that is a
	// 500 the reader can trigger by clicking twice.
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	const n = 12
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := repo.Upsert(ctx, fbRating("disc-race", "alice", "insight", "i-1", models.RatingLike, "")); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("concurrent upsert failed: %v", err)
	}

	count, err := testDB.Collection("feedback").CountDocuments(ctx, bson.M{"discovery_id": "disc-race"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Errorf("rows = %d, want 1", count)
	}
}

func TestInteg_Feedback_ConcurrentUpsertByDifferentReadersMakesOneRowEach(t *testing.T) {
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	readers := []string{"r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"}
	var wg sync.WaitGroup
	errs := make(chan error, len(readers))
	for _, user := range readers {
		wg.Add(1)
		go func(u string) {
			defer wg.Done()
			if _, err := repo.Upsert(ctx, fbRating("disc-race-many", u, "insight", "i-1", models.RatingLike, "")); err != nil {
				errs <- err
			}
		}(user)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("concurrent upsert failed: %v", err)
	}

	entries, err := repo.ListByDiscovery(ctx, "disc-race-many", "r1")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %d, want 1 target", len(entries))
	}
	if entries[0].Likes != len(readers) {
		t.Errorf("likes = %d, want %d — every reader's rating must land", entries[0].Likes, len(readers))
	}
}

// --- index helpers ---

func indexNameForKey(t *testing.T, ctx context.Context, col *mongo.Collection, key bson.D) string {
	t.Helper()
	specs, err := col.Indexes().ListSpecifications(ctx)
	if err != nil {
		t.Fatalf("list index specifications: %v", err)
	}
	for _, spec := range specs {
		if indexKeyEquals(spec.KeysDocument, key) {
			return spec.Name
		}
	}
	return ""
}

func hasIndexNamed(t *testing.T, ctx context.Context, col *mongo.Collection, name string) bool {
	t.Helper()
	specs, err := col.Indexes().ListSpecifications(ctx)
	if err != nil {
		t.Fatalf("list index specifications: %v", err)
	}
	for _, spec := range specs {
		if spec.Name == name {
			return true
		}
	}
	return false
}

// --- invariants ---

func TestInteg_Feedback_UpsertRefusesARowWithNoAuthor(t *testing.T) {
	// A row with no author is one nobody can claim or withdraw, and one that
	// cannot be told apart from the pre-#606 rows the startup backfill exists
	// to retire. It must not be writable.
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	_, err := repo.Upsert(ctx, fbRating("disc-noauthor", "", "insight", "i-1", models.RatingLike, ""))
	if err == nil {
		t.Fatal("Upsert with no author returned nil, want an error")
	}
	n, cErr := testDB.Collection("feedback").CountDocuments(ctx, bson.M{"discovery_id": "disc-noauthor"})
	if cErr != nil {
		t.Fatalf("count: %v", cErr)
	}
	if n != 0 {
		t.Errorf("rows = %d, want 0 — the refused write must not have landed", n)
	}
}

func TestInteg_Feedback_IndexKeyEqualsAcceptsEveryDirectionSpelling(t *testing.T) {
	// bson.D holds `any`, so a direction can arrive as int, int32, int64 or
	// float64. Comparing it wrongly leaves a legacy UNIQUE index in place and
	// makes the new key unreachable — the worst failure this change has.
	ctx := context.Background()
	col := testDB.Collection("feedback_direction_scratch")
	t.Cleanup(func() { _ = col.Drop(ctx) })
	_ = col.Drop(ctx)

	if _, err := col.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: legacyFeedbackTargetKey}); err != nil {
		t.Fatalf("create: %v", err)
	}

	spellings := []bson.D{
		{{Key: "discovery_id", Value: 1}, {Key: "target_type", Value: 1}, {Key: "target_id", Value: 1}},
		{{Key: "discovery_id", Value: int32(1)}, {Key: "target_type", Value: int32(1)}, {Key: "target_id", Value: int32(1)}},
		{{Key: "discovery_id", Value: int64(1)}, {Key: "target_type", Value: int64(1)}, {Key: "target_id", Value: int64(1)}},
		{{Key: "discovery_id", Value: float64(1)}, {Key: "target_type", Value: float64(1)}, {Key: "target_id", Value: float64(1)}},
	}
	for i, key := range spellings {
		if indexNameForKey(t, ctx, col, key) == "" {
			t.Errorf("spelling %d did not match the index it describes", i)
		}
	}

	// A different key, and a different ORDER of the same fields, must not match.
	for _, key := range []bson.D{
		{{Key: "discovery_id", Value: 1}, {Key: "target_type", Value: 1}},
		{{Key: "target_type", Value: 1}, {Key: "discovery_id", Value: 1}, {Key: "target_id", Value: 1}},
		{{Key: "discovery_id", Value: -1}, {Key: "target_type", Value: 1}, {Key: "target_id", Value: 1}},
	} {
		if n := indexNameForKey(t, ctx, col, key); n != "" {
			t.Errorf("key %v matched index %q, want no match", key, n)
		}
	}
}

func TestInteg_Feedback_BackfillCannotBlockStartup(t *testing.T) {
	// A row written by an OLDER build after this migration has already run (a
	// rollback, or a mixed-version deploy) carries no author, and stamping it
	// collides when the no-auth caller already holds a rating for that target.
	// Turning one stale row into a refusal to start would be far worse than
	// leaving it unattributable, so InitDatabase has to survive it.
	ctx := context.Background()
	col := testDB.Collection("feedback")

	const disc = "disc-collide"
	t.Cleanup(func() { _, _ = col.DeleteMany(ctx, bson.M{"discovery_id": disc}) })

	// The no-auth caller's rating of the target...
	if _, err := col.InsertOne(ctx, bson.M{
		"discovery_id": disc, "target_type": "insight", "target_id": "i-1",
		"user_id": goauth.AnonymousSubject, "rating": models.RatingLike,
	}); err != nil {
		t.Fatalf("seed owned row: %v", err)
	}
	// ...and an authorless row for the SAME target, as an old build writes it.
	if _, err := col.InsertOne(ctx, bson.M{
		"discovery_id": disc, "target_type": "insight", "target_id": "i-1",
		"rating": models.RatingDislike,
	}); err != nil {
		t.Fatalf("seed authorless row: %v", err)
	}
	// Plus one authorless row that CAN be stamped, to prove the collision does
	// not stop the rest of the pass.
	if _, err := col.InsertOne(ctx, bson.M{
		"discovery_id": disc, "target_type": "insight", "target_id": "i-2",
		"rating": models.RatingLike,
	}); err != nil {
		t.Fatalf("seed stampable row: %v", err)
	}

	if err := InitDatabase(ctx, testDB); err != nil {
		t.Fatalf("InitDatabase refused to start over an unattributable row: %v", err)
	}

	// The stampable row got its owner.
	n, err := col.CountDocuments(ctx, bson.M{"discovery_id": disc, "target_id": "i-2", "user_id": goauth.AnonymousSubject})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 1 {
		t.Errorf("stampable row was not stamped (%d) — one collision stopped the pass", n)
	}

	// The colliding row is still there, still authorless, and no data was lost.
	n, err = col.CountDocuments(ctx, bson.M{"discovery_id": disc, "target_id": "i-1"})
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 2 {
		t.Errorf("rows for the collided target = %d, want 2 — nothing may be deleted to resolve a collision", n)
	}

	// And it reads exactly like any rating nobody can claim: counted, nobody's.
	repo := NewFeedbackRepository(testDB)
	entries, err := repo.ListByDiscovery(ctx, disc, goauth.AnonymousSubject)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	var target *models.TargetFeedback
	for _, e := range entries {
		if e.TargetID == "i-1" {
			target = e
		}
	}
	if target == nil {
		t.Fatal("the collided target vanished from the listing")
	}
	if target.Likes != 1 || target.Dislikes != 1 {
		t.Errorf("totals = %d/%d, want 1 like / 1 dislike — the unattributable rating must still count", target.Likes, target.Dislikes)
	}
	if target.Mine == nil || target.Mine.Rating != models.RatingLike {
		t.Errorf("mine = %+v, want the no-auth caller's own like", target.Mine)
	}
}

func TestInteg_Feedback_SubjectBeginningWithDollarIsData(t *testing.T) {
	// A subject is whatever the identity provider mints, and nothing forbids a
	// leading "$". Compared as an aggregation expression rather than as data,
	// "$bob" resolves to a missing field (so a reader never sees their own
	// rating) and "$user_id" resolves to each row's own owner (so the
	// comparison is true for EVERY row, and the caller is handed another
	// reader's record and private comment as "mine").
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)

	const disc = "disc-dollar"
	t.Cleanup(func() { _, _ = testDB.Collection("feedback").DeleteMany(ctx, bson.M{"discovery_id": disc}) })

	for _, sub := range []string{"$bob", "$user_id", "plain-carol"} {
		if _, err := repo.Upsert(ctx, fbRating(disc, sub, "insight", "i-1", models.RatingLike, "comment of "+sub)); err != nil {
			t.Fatalf("upsert as %q: %v", sub, err)
		}
	}

	for _, sub := range []string{"$bob", "$user_id", "plain-carol"} {
		entries, err := repo.ListByDiscovery(ctx, disc, sub)
		if err != nil {
			t.Fatalf("list as %q: %v", sub, err)
		}
		if len(entries) != 1 {
			t.Fatalf("as %q: entries = %d, want 1", sub, len(entries))
		}
		got := entries[0]
		if got.Mine == nil {
			t.Fatalf("as %q: mine = null — the subject was not compared as data", sub)
		}
		if got.Mine.UserID != sub {
			t.Errorf("as %q: mine belongs to %q — another reader's record was served", sub, got.Mine.UserID)
		}
		if got.Mine.Comment != "comment of "+sub {
			t.Errorf("as %q: comment = %q, want this reader's own", sub, got.Mine.Comment)
		}
		if got.Likes != 3 {
			t.Errorf("as %q: likes = %d, want 3", sub, got.Likes)
		}
	}

	// And withdrawal still reaches only the caller's own row.
	after, err := repo.DeleteMine(ctx, disc, "$user_id", "insight", "i-1")
	if err != nil {
		t.Fatalf("DeleteMine: %v", err)
	}
	if after.Mine != nil {
		t.Errorf("mine = %+v after withdrawing", after.Mine)
	}
	if after.Likes != 2 {
		t.Errorf("likes = %d after one withdrawal, want 2 — the other readers' rows must survive", after.Likes)
	}
}

func TestInteg_Feedback_ListRowsByDiscovery(t *testing.T) {
	// The un-aggregated read: every reader's row, so an admin can learn the id
	// of the rating they are entitled to delete.
	ctx := context.Background()
	repo := NewFeedbackRepository(testDB)
	col := testDB.Collection("feedback")

	const disc = "disc-rows"
	t.Cleanup(func() { _, _ = col.DeleteMany(ctx, bson.M{"discovery_id": disc}) })

	for _, fb := range []*models.Feedback{
		fbRating(disc, "bob", "insight", "i-1", models.RatingDislike, "bob says"),
		fbRating(disc, "alice", "insight", "i-1", models.RatingLike, "alice says"),
	} {
		if _, err := repo.Upsert(ctx, fb); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	// A rating from before ratings had authors — the case no reader's "mine"
	// will ever return, and the reason this read exists.
	if _, err := col.InsertOne(ctx, bson.M{
		"discovery_id": disc, "target_type": "insight", "target_id": "i-2",
		"user_id": goauth.AnonymousSubject, "rating": models.RatingLike,
	}); err != nil {
		t.Fatalf("seed legacy: %v", err)
	}

	rows, err := repo.ListRowsByDiscovery(ctx, disc)
	if err != nil {
		t.Fatalf("ListRowsByDiscovery: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	for _, row := range rows {
		if row.ID == "" {
			t.Errorf("row for %q has no id — the admin delete addresses rows by id", row.UserID)
		}
		if row.UserID == "" {
			t.Errorf("row has no author: %+v", row)
		}
	}
	// Sorted by (target_type, target_id, user_id), so an admin reading it twice
	// sees the same order.
	if rows[0].UserID != "alice" || rows[1].UserID != "bob" || rows[2].TargetID != "i-2" {
		t.Errorf("order = %q, %q, %q/%q", rows[0].UserID, rows[1].UserID, rows[2].UserID, rows[2].TargetID)
	}

	// And an admin can delete the unattributable one by the id it just learned.
	if err := repo.Delete(ctx, rows[2].ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if rows, err = repo.ListRowsByDiscovery(ctx, disc); err != nil {
		t.Fatalf("re-list: %v", err)
	} else if len(rows) != 2 {
		t.Errorf("rows = %d after the admin delete, want 2", len(rows))
	}
}
