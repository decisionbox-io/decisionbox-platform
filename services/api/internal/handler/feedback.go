package handler

import (
	"net/http"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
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
	repo        database.FeedbackRepo
	discoveries database.DiscoveryRepo
	projects    database.ProjectRepo
}

func NewFeedbackHandler(repo database.FeedbackRepo, discoveries database.DiscoveryRepo, projects database.ProjectRepo) *FeedbackHandler {
	return &FeedbackHandler{repo: repo, discoveries: discoveries, projects: projects}
}

// mayReachRunsFeedback authorises a request against the project the run
// belongs to, and reports whether to go on. It has written the refusal when it
// says no.
//
// These routes are keyed by RUN id, so they sit outside
// ProjectACLMiddleware — the same hole ResumeRun, PauseRun and DiscardRun
// each close by hand (see discoveries.go). Every route that this guards needs
// it for its own reason:
//
//   - the writes, because rating is open to viewer and the role floor used to
//     keep an excluded viewer out of the write path incidentally. A rating is
//     not inert: it steers what the next discovery run investigates and
//     avoids, so an excluded reader could otherwise shape a restricted
//     project's analysis.
//   - the records read, because it is the one feedback response that names
//     every reader and carries their free text. The admin floor is not a
//     substitute: CanAccessProject checks ORG ISOLATION BEFORE it admits an
//     admin, so an admin of another org passes RequireRole and must still be
//     refused here.
//
// The project comes from the stored discovery, never from the request: the
// body's project_id is the caller's claim about where the rating belongs, and
// a caller that wanted to reach a restricted project would simply name an
// open one.
//
// A run with no stored discovery is treated differently by the two:
//
//   - a WRITE is allowed. There is no project to authorise against, and the
//     row is inert — the agent resolves feedback only for discoveries it
//     loads — and a run's discovery document may simply not have landed yet.
//   - a READ is refused, because a missing parent does NOT mean there are no
//     rows: retireDiscovery deletes a superseded attempt's discovery document
//     and leaves its feedback behind, so rows outlive the document that names
//     their project. Serving them with nothing to authorise against is how an
//     admin of another org would read them.
//
// Safe where auth is disabled: NoAuthProvider injects an admin principal whose
// org matches, and CanAccessProject admits admin outright.
func (h *FeedbackHandler) mayReachRunsFeedback(w http.ResponseWriter, r *http.Request, runID string, orphanOK bool) bool {
	if h.discoveries == nil || h.projects == nil {
		return true
	}
	ctx := r.Context()

	disc, err := h.discoveries.GetByID(ctx, runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to look up the run: "+err.Error())
		return false
	}
	if disc == nil || disc.ProjectID == "" {
		if orphanOK {
			return true
		}
		// Fail closed: there is no project to check these rows against, and
		// they may well exist.
		writeError(w, http.StatusNotFound, "no discovery is stored for this run")
		return false
	}

	proj, err := h.projects.GetByID(ctx, disc.ProjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to look up the run's project: "+err.Error())
		return false
	}
	if proj == nil {
		writeError(w, http.StatusNotFound, "the run's project no longer exists")
		return false
	}
	if principal, ok := auth.FromContext(ctx); !ok || !auth.CanAccessProject(principal, proj.OrgID, proj.AllowedRoles) {
		writeError(w, http.StatusForbidden, "you do not have access to this run's project")
		return false
	}
	return true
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
	// A target id is part of the stored key, so it is checked before it gets
	// anywhere near one.
	if !models.IsValidFeedbackTargetID(t.TargetID) {
		writeError(w, http.StatusBadRequest, "target_id is too long")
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
	if !models.IsValidFeedbackComment(body.Comment) {
		writeError(w, http.StatusBadRequest, "comment is too long")
		return
	}
	if !h.mayReachRunsFeedback(w, r, runID, true) {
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
	if !h.mayReachRunsFeedback(w, r, runID, true) {
		return
	}

	result, err := h.repo.DeleteMine(r.Context(), runID, uid, body.TargetType, body.TargetID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to withdraw feedback: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// ListRecords returns every feedback ROW of a run, authors and comments
// included — the admin read.
//
// It exists because Delete addresses a row by its id and the aggregate reads
// deliberately carry nobody else's row, so without this an admin has no way
// to learn the id of the rating they are entitled to remove. That is most
// acute for the ratings written before ratings had authors: no reader's "mine"
// will ever return one.
// GET /api/v1/discoveries/{runId}/feedback/records
func (h *FeedbackHandler) ListRecords(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	// orphanOK=false: these rows name every reader and carry their text, and
	// they outlive the discovery document that says which project they belong
	// to. Unauthorisable means refused.
	if !h.mayReachRunsFeedback(w, r, runID, false) {
		return
	}

	rows, err := h.repo.ListRowsByDiscovery(r.Context(), runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list feedback records: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, rows)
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
