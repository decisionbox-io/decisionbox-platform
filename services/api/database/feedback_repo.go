package database

import (
	"context"
	"fmt"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

// FeedbackRepository handles feedback CRUD operations.
//
// A rating belongs to its author: every per-reader method keys on
// (discovery_id, target_type, target_id, user_id), so one reader's thumb can
// never replace another's and a reader can withdraw their own without an
// admin. Ownership lives in the LOOKUP KEY rather than in a check each caller
// is expected to remember — the shape ask_sessions and bookmark lists already
// have — so there is no un-scoped write path left to forget.
//
// Reads never hand back another reader's row. Every read reports a target as
// models.TargetFeedback: the caller's own rating plus the totals.
type FeedbackRepository struct {
	col *mongo.Collection
}

func NewFeedbackRepository(db *DB) *FeedbackRepository {
	return &FeedbackRepository{col: db.Collection("feedback")}
}

// ownerKey is the (run, target, author) key every per-reader method scopes on.
func ownerKey(discoveryID, userID, targetType, targetID string) bson.M {
	return bson.M{
		"discovery_id": discoveryID,
		"target_type":  targetType,
		"target_id":    targetID,
		"user_id":      userID,
	}
}

// Upsert records the caller's rating of one target and returns the target as
// it now stands — their rating plus the totals across every reader.
//
// fb.UserID must be set; the handler resolves it from the authenticated
// principal and answers 401 when there isn't one. An empty author would write
// a row no reader can own.
func (r *FeedbackRepository) Upsert(ctx context.Context, fb *models.Feedback) (*models.TargetFeedback, error) {
	if fb.UserID == "" {
		// Refused rather than written: a row with no author is one nobody can
		// claim, withdraw or be told apart from the pre-#606 rows the startup
		// backfill exists to retire. The handler resolves the author from the
		// authenticated principal and answers 401 when there isn't one, so
		// reaching here means a caller skipped that.
		return nil, fmt.Errorf("upsert feedback: no author")
	}
	filter := ownerKey(fb.DiscoveryID, fb.UserID, fb.TargetType, fb.TargetID)
	update := bson.M{
		"$set": bson.M{
			"project_id":   fb.ProjectID,
			"discovery_id": fb.DiscoveryID,
			"user_id":      fb.UserID,
			"target_type":  fb.TargetType,
			"target_id":    fb.TargetID,
			"rating":       fb.Rating,
			"comment":      fb.Comment,
			"created_at":   time.Now(),
		},
	}
	opts := options.Update().SetUpsert(true)

	_, err := r.col.UpdateOne(ctx, filter, update, opts)
	if mongo.IsDuplicateKeyError(err) {
		// Lost an upsert race against ourselves — two tabs, or a
		// double-clicked thumb: both calls found no row, both tried to
		// insert, and the unique index rejected the second. The row exists
		// by now, so the same update matches and applies. Once, not in a
		// loop: a second failure is a real problem and is reported as one.
		_, err = r.col.UpdateOne(ctx, filter, update, opts)
	}
	if err != nil {
		return nil, fmt.Errorf("upsert feedback: %w", err)
	}

	return r.target(ctx, fb.DiscoveryID, fb.UserID, fb.TargetType, fb.TargetID)
}

// ListByDiscovery returns one entry per RATED target of a discovery run: the
// caller's own rating and the totals across every reader. A target nobody has
// rated is absent rather than reported as empty.
func (r *FeedbackRepository) ListByDiscovery(ctx context.Context, discoveryID, userID string) ([]*models.TargetFeedback, error) {
	return r.aggregate(ctx, bson.M{"discovery_id": discoveryID}, userID)
}

// ListRowsByDiscovery returns every feedback ROW of a discovery run, authors
// and comments included.
//
// This is the shape the list endpoint used to serve to everyone, and the
// reason it no longer does is that a row names its author and carries their
// free text. It is kept because the admin delete addresses a row by its id,
// and after the aggregate reads stopped carrying other readers' rows there
// was no way left to learn one — least of all for the ratings written before
// ratings had authors, which no reader's "mine" will ever return. The route
// that exposes it is gated at admin.
func (r *FeedbackRepository) ListRowsByDiscovery(ctx context.Context, discoveryID string) ([]*models.Feedback, error) {
	cursor, err := r.col.Find(ctx, bson.M{"discovery_id": discoveryID},
		options.Find().SetSort(bson.D{
			{Key: "target_type", Value: 1},
			{Key: "target_id", Value: 1},
			{Key: "user_id", Value: 1},
		}))
	if err != nil {
		return nil, fmt.Errorf("list feedback rows: %w", err)
	}
	defer cursor.Close(ctx) //nolint:errcheck

	results := make([]*models.Feedback, 0)
	if err := cursor.All(ctx, &results); err != nil {
		return nil, fmt.Errorf("decode feedback rows: %w", err)
	}
	return results, nil
}

// DeleteMine withdraws the caller's own rating of one target and returns the
// target as it now stands.
//
// Scoped on the owner, so a reader can only ever withdraw their own — which is
// what lets the route sit at viewer. Idempotent: a caller who had no rating
// gets the same answer as one who just removed theirs, because the end state
// is the same and reaching it twice is not a failure.
func (r *FeedbackRepository) DeleteMine(ctx context.Context, discoveryID, userID, targetType, targetID string) (*models.TargetFeedback, error) {
	if _, err := r.col.DeleteOne(ctx, ownerKey(discoveryID, userID, targetType, targetID)); err != nil {
		return nil, fmt.Errorf("delete own feedback: %w", err)
	}
	return r.target(ctx, discoveryID, userID, targetType, targetID)
}

// Delete removes one feedback row by its id, whoever wrote it. This is the
// admin escape — the route is gated at admin — and is how anyone else's
// rating is removed. A reader withdrawing their own calls DeleteMine, which
// needs no admin because its key carries the author.
func (r *FeedbackRepository) Delete(ctx context.Context, id string) error {
	oid, err := primitive.ObjectIDFromHex(id)
	if err != nil {
		return fmt.Errorf("invalid feedback ID: %w", err)
	}
	_, err = r.col.DeleteOne(ctx, bson.M{"_id": oid})
	if err != nil {
		return fmt.Errorf("delete feedback: %w", err)
	}
	return nil
}

// target reports one target, and reports it even when no row is left: a caller
// who just withdrew the last rating needs the empty state to clear its card
// from, not an absence it has to interpret.
func (r *FeedbackRepository) target(ctx context.Context, discoveryID, userID, targetType, targetID string) (*models.TargetFeedback, error) {
	entries, err := r.aggregate(ctx, bson.M{
		"discovery_id": discoveryID,
		"target_type":  targetType,
		"target_id":    targetID,
	}, userID)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return &models.TargetFeedback{
			DiscoveryID: discoveryID,
			TargetType:  targetType,
			TargetID:    targetID,
		}, nil
	}
	return entries[0], nil
}

// aggregate groups the matching rows by target, counting every reader's rating
// and carrying through the caller's own row and no other.
//
// The grouping is done in Mongo rather than by reading the rows and folding
// them in Go: a run's rows are one per target PER READER, and all but the
// caller's own are needed only as a count. $$REMOVE drops a non-matching row
// from `mine` entirely, so the array holds the caller's row or nothing —
// never a placeholder, and never anyone else's comment.
func (r *FeedbackRepository) aggregate(ctx context.Context, match bson.M, userID string) ([]*models.TargetFeedback, error) {
	pipeline := mongo.Pipeline{
		{{Key: "$match", Value: match}},
		{{Key: "$group", Value: bson.M{
			"_id": bson.D{
				{Key: "target_type", Value: "$target_type"},
				{Key: "target_id", Value: "$target_id"},
			},
			"discovery_id": bson.M{"$first": "$discovery_id"},
			"likes":        ratingCount(models.RatingLike),
			"dislikes":     ratingCount(models.RatingDislike),
			// $literal, because a subject is DATA. An OIDC sub is whatever
			// the identity provider mints, and nothing forbids a leading
			// "$" — which the aggregation language would otherwise read as a
			// field path. "$bob" would resolve to a missing field and match
			// nobody, so a reader would never see their own rating; "$user_id"
			// would resolve to the row's own owner and make the comparison
			// true for EVERY row, handing the caller another reader's record
			// and private comment as "mine".
			"mine": bson.M{"$push": bson.M{"$cond": bson.A{
				bson.M{"$eq": bson.A{"$user_id", bson.M{"$literal": userID}}}, "$$ROOT", "$$REMOVE",
			}}},
		}}},
		{{Key: "$set", Value: bson.M{
			"target_type": "$_id.target_type",
			"target_id":   "$_id.target_id",
			// At most one row per (target, reader) — the unique index says so
			// — so the array flattens to that row, or to null when the caller
			// has not rated this target.
			"mine": bson.M{"$arrayElemAt": bson.A{"$mine", 0}},
		}}},
		// Stable order so a caller (and a test) gets the same list twice.
		{{Key: "$sort", Value: bson.D{
			{Key: "_id.target_type", Value: 1},
			{Key: "_id.target_id", Value: 1},
		}}},
	}

	cursor, err := r.col.Aggregate(ctx, pipeline)
	if err != nil {
		return nil, fmt.Errorf("aggregate feedback: %w", err)
	}
	defer cursor.Close(ctx) //nolint:errcheck

	results := make([]*models.TargetFeedback, 0)
	if err := cursor.All(ctx, &results); err != nil {
		return nil, fmt.Errorf("decode feedback: %w", err)
	}
	return results, nil
}

// ratingCount is the $group accumulator that counts the rows carrying one
// rating.
func ratingCount(rating string) bson.M {
	return bson.M{"$sum": bson.M{"$cond": bson.A{
		bson.M{"$eq": bson.A{"$rating", rating}}, 1, 0,
	}}}
}
