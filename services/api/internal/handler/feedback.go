package handler

import (
	"net/http"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// FeedbackHandler handles feedback endpoints.
//
// Every route here is about the CALLER's own opinion of a finding, so every
// route resolves the caller and the repository keys on them. That is what lets
// the write routes sit at viewer: a reader admitted by the route can only
// write, and only withdraw, a rating that is theirs.
type FeedbackHandler struct {
	repo database.FeedbackRepo
}

func NewFeedbackHandler(repo database.FeedbackRepo) *FeedbackHandler {
	return &FeedbackHandler{repo: repo}
}

// feedbackTarget is the (target_type, target_id) pair both writes address.
type feedbackTarget struct {
	TargetType string `json:"target_type"`
	TargetID   string `json:"target_id"`
}

// valid reports whether the pair names something that can be rated, writing
// the 400 itself so Submit and Withdraw cannot drift apart on what they
// accept.
func (t feedbackTarget) valid(w http.ResponseWriter) bool {
	if t.TargetID == "" || t.TargetType == "" {
		writeError(w, http.StatusBadRequest, "target_type and target_id are required")
		return false
	}
	if !models.IsValidFeedbackTargetType(t.TargetType) {
		writeError(w, http.StatusBadRequest, "target_type must be 'insight', 'recommendation', or 'exploration_step'")
		return false
	}
	return true
}

// Submit records the caller's rating of a target, replacing their own earlier
// rating of it and nobody else's.
// POST /api/v1/discoveries/{runId}/feedback
func (h *FeedbackHandler) Submit(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	var body struct {
		ProjectID string `json:"project_id"`
		feedbackTarget
		Rating  string `json:"rating"` // "like" | "dislike"
		Comment string `json:"comment"`
	}

	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	if body.Rating == "" {
		writeError(w, http.StatusBadRequest, "target_type, target_id, and rating are required")
		return
	}
	if !body.valid(w) {
		return
	}
	if !models.IsValidFeedbackRating(body.Rating) {
		writeError(w, http.StatusBadRequest, "rating must be 'like' or 'dislike'")
		return
	}

	fb := &models.Feedback{
		ProjectID:   body.ProjectID,
		DiscoveryID: runID,
		UserID:      uid,
		TargetType:  body.TargetType,
		TargetID:    body.TargetID,
		Rating:      body.Rating,
		Comment:     body.Comment,
		CreatedAt:   time.Now(),
	}

	result, err := h.repo.Upsert(r.Context(), fb)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to save feedback: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// List returns one entry per rated target of a discovery run: the caller's own
// rating, and the totals across every reader.
//
// It does NOT return the rows. A UI needs to say both "you marked this useful"
// and "8 found this useful", and neither is answerable from a listing with no
// reader in it — while a listing WITH the readers in it would serve every
// viewer every colleague's rating and free-text comment.
// GET /api/v1/discoveries/{runId}/feedback
func (h *FeedbackHandler) List(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	results, err := h.repo.ListByDiscovery(r.Context(), runID, uid)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list feedback: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, results)
}

// Withdraw removes the caller's own rating of one target and returns the
// target as it now stands, so a card can clear itself and show the new totals
// from one response.
//
// Addressed by target rather than by row id, like reads.MarkUnread: the key
// carries the author, so this cannot reach anyone else's rating and needs no
// more than viewer. Idempotent — withdrawing a rating you do not have is the
// state you asked for.
// DELETE /api/v1/discoveries/{runId}/feedback
func (h *FeedbackHandler) Withdraw(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	var body feedbackTarget
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !body.valid(w) {
		return
	}

	result, err := h.repo.DeleteMine(r.Context(), runID, uid, body.TargetType, body.TargetID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to withdraw feedback: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// Delete removes a feedback entry by id, whoever wrote it — the admin route.
// A reader removing their own calls Withdraw.
// DELETE /api/v1/feedback/{id}
func (h *FeedbackHandler) Delete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	if err := h.repo.Delete(r.Context(), id); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete feedback: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}
