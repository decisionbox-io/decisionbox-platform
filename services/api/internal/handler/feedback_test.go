package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// feedbackReq builds a request carrying an authenticated caller. Every request
// that reaches these handlers in production has come through the auth chain —
// with authentication off it carries the no-auth subject — so a request
// without one is answered 401 before any validation runs. Tests build requests
// directly, so they have to say who is asking.
func feedbackReq(method, body, caller string) (*http.Request, *httptest.ResponseRecorder) {
	r, w := newAuthedRequest(method, "/api/v1/discoveries/disc-1/feedback", body, caller)
	r.SetPathValue("runId", "disc-1")
	return r, w
}

func decodeTarget(t *testing.T, w *httptest.ResponseRecorder) *models.TargetFeedback {
	t.Helper()
	var resp struct {
		Data models.TargetFeedback `json:"data"`
	}
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	return &resp.Data
}

func decodeTargets(t *testing.T, w *httptest.ResponseRecorder) []models.TargetFeedback {
	t.Helper()
	return decodeTargetsFrom(t, w.Body.String())
}

func decodeTargetsFrom(t *testing.T, body string) []models.TargetFeedback {
	t.Helper()
	var resp struct {
		Data []models.TargetFeedback `json:"data"`
	}
	if err := json.NewDecoder(strings.NewReader(body)).Decode(&resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	return resp.Data
}

// --- validation ---

func TestFeedbackHandler_Submit_MissingFields(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `{}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestFeedbackHandler_Submit_InvalidRating(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"0","rating":"meh"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
	var resp APIResponse
	_ = json.NewDecoder(w.Body).Decode(&resp)
	if resp.Error == "" {
		t.Error("should have error message")
	}
}

func TestFeedbackHandler_Submit_InvalidTargetType(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `{"target_type":"sql_query","target_id":"0","rating":"like"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestFeedbackHandler_Submit_InvalidBody(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `not json`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400 for invalid body", w.Code)
	}
}

func TestFeedbackHandler_Submit_EmptyRating(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"0","rating":""}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("empty rating: status = %d, want 400", w.Code)
	}
}

func TestFeedbackHandler_Submit_EmptyTargetID(t *testing.T) {
	h := NewFeedbackHandler(nil)
	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"","rating":"like"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusBadRequest {
		t.Errorf("empty target_id: status = %d, want 400", w.Code)
	}
}

func TestFeedbackHandler_Submit_ExplorationStepAccepted(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)
	req, w := feedbackReq("POST", `{"target_type":"exploration_step","target_id":"3","rating":"like"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — exploration steps are rateable", w.Code)
	}
}

// --- unauthenticated: 401 before anything else ---

func TestFeedbackHandler_RoutesRequireACaller(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)

	cases := []struct {
		name string
		call func(http.ResponseWriter, *http.Request)
		body string
	}{
		{"Submit", h.Submit, `{"target_type":"insight","target_id":"i-1","rating":"like"}`},
		{"List", h.List, ""},
		{"Withdraw", h.Withdraw, `{"target_type":"insight","target_id":"i-1"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name+"/no principal", func(t *testing.T) {
			req, w := feedbackReq("POST", tc.body, "")
			tc.call(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Errorf("status = %d, want 401", w.Code)
			}
		})
		t.Run(tc.name+"/principal with empty sub", func(t *testing.T) {
			// A principal whose subject is empty is not a caller we can key a
			// row on, so it is answered like no principal at all rather than
			// writing a row nobody owns.
			req, w := feedbackReq("POST", tc.body, "")
			req = asCaller(req, "")
			tc.call(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Errorf("status = %d, want 401", w.Code)
			}
		})
	}
}

// --- the bug this change exists for ---

func TestFeedbackHandler_Submit_TwoReadersBothKeepTheirRating(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)

	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"i-1","rating":"like","comment":"useful"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("alice submit: status = %d", w.Code)
	}

	req, w = feedbackReq("POST", `{"target_type":"insight","target_id":"i-1","rating":"dislike","comment":"wrong metric"}`, "bob")
	h.Submit(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("bob submit: status = %d", w.Code)
	}

	got := decodeTarget(t, w)
	if got.Mine == nil || got.Mine.Rating != models.RatingDislike {
		t.Fatalf("bob's own rating = %+v, want dislike", got.Mine)
	}
	if got.Likes != 1 || got.Dislikes != 1 {
		t.Errorf("totals = %d like / %d dislike, want 1/1 — alice's rating was overwritten", got.Likes, got.Dislikes)
	}

	// Alice still has hers, with her comment.
	req, w = feedbackReq("GET", "", "alice")
	h.List(w, req)
	entries := decodeTargets(t, w)
	if len(entries) != 1 {
		t.Fatalf("entries = %d, want 1 (one rated target)", len(entries))
	}
	if entries[0].Mine == nil || entries[0].Mine.Rating != models.RatingLike {
		t.Fatalf("alice's own rating = %+v, want like", entries[0].Mine)
	}
	if entries[0].Mine.Comment != "useful" {
		t.Errorf("alice's comment = %q, want \"useful\"", entries[0].Mine.Comment)
	}
}

func TestFeedbackHandler_Submit_SameReaderReplacesOwnRating(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)

	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"i-1","rating":"like"}`, "alice")
	h.Submit(w, req)
	req, w = feedbackReq("POST", `{"target_type":"insight","target_id":"i-1","rating":"dislike","comment":"changed my mind"}`, "alice")
	h.Submit(w, req)

	got := decodeTarget(t, w)
	if got.Likes != 0 || got.Dislikes != 1 {
		t.Errorf("totals = %d/%d, want 0 like / 1 dislike — re-rating should replace, not add", got.Likes, got.Dislikes)
	}
	if got.Mine == nil || got.Mine.Comment != "changed my mind" {
		t.Errorf("own rating = %+v, want the new comment", got.Mine)
	}
}

func TestFeedbackHandler_Submit_RepoError(t *testing.T) {
	repo := newMockFeedbackRepo()
	repo.upsertErr = fmt.Errorf("mongo down")
	h := NewFeedbackHandler(repo)

	req, w := feedbackReq("POST", `{"target_type":"insight","target_id":"i-1","rating":"like"}`, "alice")
	h.Submit(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- List ---

func TestFeedbackHandler_List_MineIsOnlyMineAndTotalsAreEveryones(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)
	ctx := context.Background()

	for _, fb := range []*models.Feedback{
		{DiscoveryID: "disc-1", UserID: "alice", TargetType: "insight", TargetID: "i-1", Rating: models.RatingLike, Comment: "alice says"},
		{DiscoveryID: "disc-1", UserID: "bob", TargetType: "insight", TargetID: "i-1", Rating: models.RatingLike, Comment: "bob says"},
		{DiscoveryID: "disc-1", UserID: "carol", TargetType: "insight", TargetID: "i-1", Rating: models.RatingDislike, Comment: "carol says"},
		// A target only other readers rated.
		{DiscoveryID: "disc-1", UserID: "bob", TargetType: "recommendation", TargetID: "r-1", Rating: models.RatingLike},
		// Another run's row must not appear.
		{DiscoveryID: "disc-2", UserID: "alice", TargetType: "insight", TargetID: "i-9", Rating: models.RatingLike},
	} {
		if _, err := repo.Upsert(ctx, fb); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	req, w := feedbackReq("GET", "", "alice")
	h.List(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	// Keep the raw body: the leak check below reads it, and decoding consumes
	// the recorder's buffer.
	raw := w.Body.String()
	entries := decodeTargetsFrom(t, raw)

	if len(entries) != 2 {
		t.Fatalf("entries = %d, want 2 rated targets of disc-1", len(entries))
	}

	byTarget := map[string]models.TargetFeedback{}
	for _, e := range entries {
		byTarget[e.TargetType+":"+e.TargetID] = e
	}

	ins := byTarget["insight:i-1"]
	if ins.Likes != 2 || ins.Dislikes != 1 {
		t.Errorf("insight totals = %d/%d, want 2 like / 1 dislike", ins.Likes, ins.Dislikes)
	}
	if ins.Mine == nil || ins.Mine.Comment != "alice says" {
		t.Errorf("mine = %+v, want alice's row", ins.Mine)
	}
	if ins.DiscoveryID != "disc-1" {
		t.Errorf("discovery_id = %q — the list pages key their map on it", ins.DiscoveryID)
	}

	rec := byTarget["recommendation:r-1"]
	if rec.Mine != nil {
		t.Errorf("mine = %+v on a target alice never rated, want null", rec.Mine)
	}
	if rec.Likes != 1 {
		t.Errorf("recommendation likes = %d, want 1", rec.Likes)
	}

	// No other reader's comment may appear anywhere in the response.
	for _, leak := range []string{"bob says", "carol says"} {
		if strings.Contains(raw, leak) {
			t.Errorf("another reader's comment %q leaked into the response: %s", leak, raw)
		}
	}
}

func TestFeedbackHandler_List_Empty(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)
	req, w := feedbackReq("GET", "", "alice")
	h.List(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	if entries := decodeTargets(t, w); len(entries) != 0 {
		t.Errorf("entries = %d, want 0", len(entries))
	}
}

func TestFeedbackHandler_List_RepoError(t *testing.T) {
	repo := newMockFeedbackRepo()
	repo.listErr = fmt.Errorf("mongo down")
	h := NewFeedbackHandler(repo)
	req, w := feedbackReq("GET", "", "alice")
	h.List(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- Withdraw ---

func TestFeedbackHandler_Withdraw_RemovesOnlyTheCallersOwn(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)
	ctx := context.Background()

	for _, fb := range []*models.Feedback{
		{DiscoveryID: "disc-1", UserID: "alice", TargetType: "insight", TargetID: "i-1", Rating: models.RatingLike},
		{DiscoveryID: "disc-1", UserID: "bob", TargetType: "insight", TargetID: "i-1", Rating: models.RatingLike},
	} {
		if _, err := repo.Upsert(ctx, fb); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}

	req, w := feedbackReq("DELETE", `{"target_type":"insight","target_id":"i-1"}`, "alice")
	h.Withdraw(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	got := decodeTarget(t, w)
	if got.Mine != nil {
		t.Errorf("mine = %+v after withdrawing, want null", got.Mine)
	}
	if got.Likes != 1 {
		t.Errorf("likes = %d, want 1 — bob's rating must survive alice's withdrawal", got.Likes)
	}

	// Bob still has his.
	req, w = feedbackReq("GET", "", "bob")
	h.List(w, req)
	entries := decodeTargets(t, w)
	if len(entries) != 1 || entries[0].Mine == nil {
		t.Fatalf("bob's rating did not survive: %+v", entries)
	}
}

func TestFeedbackHandler_Withdraw_Idempotent(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)

	req, w := feedbackReq("DELETE", `{"target_type":"insight","target_id":"i-never-rated"}`, "alice")
	h.Withdraw(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — the end state is what was asked for", w.Code)
	}
	got := decodeTarget(t, w)
	if got.Mine != nil || got.Likes != 0 || got.Dislikes != 0 {
		t.Errorf("got %+v, want the empty state", got)
	}
	if got.TargetID != "i-never-rated" || got.TargetType != "insight" {
		t.Errorf("target not echoed back: %+v", got)
	}
}

func TestFeedbackHandler_Withdraw_Validation(t *testing.T) {
	h := NewFeedbackHandler(newMockFeedbackRepo())
	cases := map[string]string{
		"empty target_id":   `{"target_type":"insight","target_id":""}`,
		"empty target_type": `{"target_type":"","target_id":"i-1"}`,
		"unknown type":      `{"target_type":"sql_query","target_id":"i-1"}`,
		"unparseable body":  `not json`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			req, w := feedbackReq("DELETE", body, "alice")
			h.Withdraw(w, req)
			if w.Code != http.StatusBadRequest {
				t.Errorf("status = %d, want 400", w.Code)
			}
		})
	}
}

func TestFeedbackHandler_Withdraw_RepoError(t *testing.T) {
	repo := newMockFeedbackRepo()
	repo.deleteErr = fmt.Errorf("mongo down")
	h := NewFeedbackHandler(repo)
	req, w := feedbackReq("DELETE", `{"target_type":"insight","target_id":"i-1"}`, "alice")
	h.Withdraw(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

// --- Delete (admin, by id, anyone's) ---

func TestFeedbackHandler_Delete_RemovesAnotherReadersRating(t *testing.T) {
	repo := newMockFeedbackRepo()
	h := NewFeedbackHandler(repo)
	ctx := context.Background()

	bob := &models.Feedback{DiscoveryID: "disc-1", UserID: "bob", TargetType: "insight", TargetID: "i-1", Rating: models.RatingLike}
	if _, err := repo.Upsert(ctx, bob); err != nil {
		t.Fatalf("seed: %v", err)
	}

	req := httptest.NewRequest("DELETE", "/api/v1/feedback/"+bob.ID, nil)
	req.SetPathValue("id", bob.ID)
	w := httptest.NewRecorder()
	h.Delete(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 — this is the admin escape", w.Code)
	}

	entries, err := repo.ListByDiscovery(ctx, "disc-1", "bob")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(entries) != 0 {
		t.Errorf("entries = %d, want 0 after the admin delete", len(entries))
	}
}

func TestFeedbackHandler_Delete_NotFound(t *testing.T) {
	h := NewFeedbackHandler(newMockFeedbackRepo())
	req := httptest.NewRequest("DELETE", "/api/v1/feedback/nope", nil)
	req.SetPathValue("id", "nope")
	w := httptest.NewRecorder()
	h.Delete(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}

func TestFeedbackHandler_Delete_RepoError(t *testing.T) {
	repo := newMockFeedbackRepo()
	repo.deleteErr = fmt.Errorf("mongo down")
	h := NewFeedbackHandler(repo)
	req := httptest.NewRequest("DELETE", "/api/v1/feedback/fb-1", nil)
	req.SetPathValue("id", "fb-1")
	w := httptest.NewRecorder()
	h.Delete(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}
}
