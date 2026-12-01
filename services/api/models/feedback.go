package models

import "time"

// Ratings a reader can give a finding.
const (
	RatingLike    = "like"
	RatingDislike = "dislike"
)

// TargetTypeExplorationStep is the one feedback target that is not also a
// bookmark / read-mark target. It is why feedback has its own target-type
// check rather than reusing IsValidTargetType.
const TargetTypeExplorationStep = "exploration_step"

// Feedback is ONE READER's rating of one insight, recommendation or
// exploration step.
//
// A rating belongs to its author. The stored key is
// (discovery_id, target_type, target_id, user_id) — enforced by the
// uq_feedback_target_user unique index — so one reader's thumb can never
// replace another's, and a reader can withdraw their own without an admin.
// It used to be keyed without the author, which meant the second reader to
// rate a finding silently overwrote the first, comment included.
//
// UserID is the caller's principal subject: the OIDC sub claim, or
// auth.AnonymousSubject with authentication off, where every caller is that
// one subject. Rows written before the field existed are backfilled to that
// subject on startup (see database.InitDatabase), so there is no "row with no
// author" state for a reader or a writer to interpret.
type Feedback struct {
	ID          string    `bson:"_id,omitempty" json:"id"`
	ProjectID   string    `bson:"project_id" json:"project_id"`
	DiscoveryID string    `bson:"discovery_id" json:"discovery_id"`
	UserID      string    `bson:"user_id" json:"user_id"`
	TargetType  string    `bson:"target_type" json:"target_type"` // "insight" | "recommendation" | "exploration_step"
	TargetID    string    `bson:"target_id" json:"target_id"`     // insight / recommendation id, or step number
	Rating      string    `bson:"rating" json:"rating"`           // "like" | "dislike"
	Comment     string    `bson:"comment,omitempty" json:"comment,omitempty"`
	CreatedAt   time.Time `bson:"created_at" json:"created_at"`
}

// TargetFeedback is what the API reports for one rated target: the caller's
// own rating, and the totals across every reader.
//
// It is the ONLY shape the feedback endpoints return, including the writes, so
// a card can show both "you marked this useful" and "8 found this useful" and
// can update its own totals from the response of the click that changed them.
//
// Returning the rows themselves is what the list endpoint used to do. That was
// harmless only while there was one shared row per finding with no author on
// it; per reader, it would hand every viewer every colleague's rating and
// free-text comment.
type TargetFeedback struct {
	DiscoveryID string `bson:"discovery_id" json:"discovery_id"`
	TargetType  string `bson:"target_type" json:"target_type"`
	TargetID    string `bson:"target_id" json:"target_id"`

	// Mine is the caller's own rating, or nil when they have not rated this
	// target. Serialised as an explicit null rather than omitted: a client has
	// to be able to tell "no rating of mine" from "a field I do not know
	// about", and the difference decides whether a thumb is filled.
	Mine *Feedback `bson:"mine" json:"mine"`

	// Likes and Dislikes count EVERY reader's rating, the caller's included,
	// and a backfilled row from before ratings had authors.
	Likes    int `bson:"likes" json:"likes"`
	Dislikes int `bson:"dislikes" json:"dislikes"`
}

// IsValidFeedbackRating reports whether r is a rating a reader may submit.
func IsValidFeedbackRating(r string) bool {
	return r == RatingLike || r == RatingDislike
}

// IsValidFeedbackTargetType reports whether t is something feedback can be
// left on. Deliberately not IsValidTargetType: that one gates bookmarks and
// read marks, which have no exploration steps and must not start accepting
// one.
func IsValidFeedbackTargetType(t string) bool {
	return t == TargetTypeInsight ||
		t == TargetTypeRecommendation ||
		t == TargetTypeExplorationStep
}
