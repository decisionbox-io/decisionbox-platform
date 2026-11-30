//go:build integration

package database

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	goauth "github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	tcmongo "github.com/testcontainers/testcontainers-go/modules/mongodb"
	"go.mongodb.org/mongo-driver/bson"
)

var testDB *DB

func TestMain(m *testing.M) {
	ctx := context.Background()
	container, err := tcmongo.Run(ctx, "mongo:7.0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "MongoDB start failed: %v\n", err)
		os.Exit(1)
	}
	defer container.Terminate(ctx)

	uri, _ := container.ConnectionString(ctx)
	cfg := gomongo.DefaultConfig()
	cfg.URI = uri
	cfg.Database = "db_repo_integration_test"

	client, err := gomongo.NewClient(ctx, cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "MongoDB connect failed: %v\n", err)
		os.Exit(1)
	}
	defer client.Disconnect(ctx)

	testDB = New(client)
	if err := InitDatabase(ctx, testDB); err != nil {
		fmt.Fprintf(os.Stderr, "InitDatabase failed: %v\n", err)
		os.Exit(1)
	}

	os.Exit(m.Run())
}

// --- InsightRepository ---

func TestInteg_InsightRepo_CreateAndGet(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	insight := &commonmodels.StandaloneInsight{
		ID:           "ins-integ-1",
		ProjectID:    "proj-integ-1",
		DiscoveryID:  "disc-integ-1",
		Domain:       "gaming",
		Category:     "match3",
		AnalysisArea: "churn",
		Name:         "High churn at Level 45",
		Description:  "Players leaving after tutorial",
		Severity:     "high",
		Confidence:   0.85,
		CreatedAt:    time.Now(),
	}

	if err := repo.Create(ctx, insight); err != nil {
		t.Fatalf("Create: %v", err)
	}

	got, err := repo.GetByID(ctx, "ins-integ-1")
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.Name != "High churn at Level 45" {
		t.Errorf("Name = %q, want %q", got.Name, "High churn at Level 45")
	}
	if got.ProjectID != "proj-integ-1" {
		t.Errorf("ProjectID = %q", got.ProjectID)
	}
}

func TestInteg_InsightRepo_ListByProject(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	// Create multiple insights for different projects
	for i := 0; i < 3; i++ {
		repo.Create(ctx, &commonmodels.StandaloneInsight{
			ID:          fmt.Sprintf("ins-list-%d", i),
			ProjectID:   "proj-list-1",
			DiscoveryID: "disc-list-1",
			Name:        fmt.Sprintf("Insight %d", i),
			Severity:    "medium",
			CreatedAt:   time.Now().Add(time.Duration(i) * time.Minute),
		})
	}
	repo.Create(ctx, &commonmodels.StandaloneInsight{
		ID:          "ins-list-other",
		ProjectID:   "proj-list-2",
		DiscoveryID: "disc-list-2",
		Name:        "Other project insight",
		CreatedAt:   time.Now(),
	})

	// List by project
	results, err := repo.ListByProject(ctx, "proj-list-1", 50, 0, "")
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(results) != 3 {
		t.Errorf("expected 3 insights, got %d", len(results))
	}

	// Verify ordering (newest first)
	if len(results) >= 2 && results[0].CreatedAt.Before(results[1].CreatedAt) {
		t.Error("results should be ordered newest first")
	}

	// List with limit
	results, err = repo.ListByProject(ctx, "proj-list-1", 2, 0, "")
	if err != nil {
		t.Fatalf("ListByProject with limit: %v", err)
	}
	if len(results) != 2 {
		t.Errorf("expected 2 with limit, got %d", len(results))
	}

	// List with offset
	results, err = repo.ListByProject(ctx, "proj-list-1", 50, 2, "")
	if err != nil {
		t.Fatalf("ListByProject with offset: %v", err)
	}
	if len(results) != 1 {
		t.Errorf("expected 1 with offset=2, got %d", len(results))
	}
}

func TestInteg_InsightRepo_CountAndEmbedding(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	count, err := repo.CountByProject(ctx, "proj-list-1")
	if err != nil {
		t.Fatalf("CountByProject: %v", err)
	}
	if count < 3 {
		t.Errorf("count = %d, want >= 3", count)
	}

	// Update embedding
	err = repo.UpdateEmbedding(ctx, "ins-integ-1", "embedded text here", "text-embedding-3-small")
	if err != nil {
		t.Fatalf("UpdateEmbedding: %v", err)
	}

	got, _ := repo.GetByID(ctx, "ins-integ-1")
	if got.EmbeddingText != "embedded text here" {
		t.Errorf("EmbeddingText = %q", got.EmbeddingText)
	}
	if got.EmbeddingModel != "text-embedding-3-small" {
		t.Errorf("EmbeddingModel = %q", got.EmbeddingModel)
	}

	// GetLatestEmbeddingModel
	model, err := repo.GetLatestEmbeddingModel(ctx, "proj-integ-1")
	if err != nil {
		t.Fatalf("GetLatestEmbeddingModel: %v", err)
	}
	if model != "text-embedding-3-small" {
		t.Errorf("latest model = %q", model)
	}
}

func TestInteg_InsightRepo_UpdateDuplicate(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	err := repo.UpdateDuplicate(ctx, "ins-integ-1", "ins-original-1", 0.97)
	if err != nil {
		t.Fatalf("UpdateDuplicate: %v", err)
	}

	got, _ := repo.GetByID(ctx, "ins-integ-1")
	if got.DuplicateOf != "ins-original-1" {
		t.Errorf("DuplicateOf = %q", got.DuplicateOf)
	}
	if got.SimilarityScore != 0.97 {
		t.Errorf("SimilarityScore = %f", got.SimilarityScore)
	}
}

// TestInteg_InsightRepo_ListByDiscovery. The one insight on disc-integ-1 is
// the one TestInteg_InsightRepo_UpdateDuplicate marks, so this discovery is
// now a worked example of the suppression rather than a plain listing: the
// default hides the marked row and the opt-in brings it back.
//
// Written against whatever UpdateDuplicate left behind rather than against a
// fixed count, because these tests share one database in file order and
// pinning a number here would make this test fail for a change made three
// tests above it.
func TestInteg_InsightRepo_ListByDiscovery(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	withDupes, err := repo.ListByDiscoveryFiltered(ctx, "disc-integ-1", ListFilter{IncludeDuplicates: true})
	if err != nil {
		t.Fatalf("ListByDiscoveryFiltered: %v", err)
	}
	if len(withDupes) == 0 {
		t.Fatal("expected at least one insight on disc-integ-1")
	}
	marked := 0
	for _, i := range withDupes {
		if i.DuplicateOf != "" {
			marked++
		}
	}

	results, err := repo.ListByDiscovery(ctx, "disc-integ-1")
	if err != nil {
		t.Fatalf("ListByDiscovery: %v", err)
	}
	if want := len(withDupes) - marked; len(results) != want {
		t.Errorf("default listing returned %d of %d insights (%d marked), want %d", len(results), len(withDupes), marked, want)
	}
	for _, i := range results {
		if i.DuplicateOf != "" {
			t.Errorf("insight %s is marked a duplicate of %s and must not be in the default listing", i.ID, i.DuplicateOf)
		}
	}
}

// --- RecommendationRepository ---

func TestInteg_RecRepo_CreateAndGet(t *testing.T) {
	ctx := context.Background()
	repo := NewRecommendationRepository(testDB)

	rec := &commonmodels.StandaloneRecommendation{
		ID:          "rec-integ-1",
		ProjectID:   "proj-integ-1",
		DiscoveryID: "disc-integ-1",
		Title:       "Add retry mechanics",
		Description: "Implement retries at Level 45",
		Priority:    1,
		Confidence:  0.78,
		ExpectedImpact: commonmodels.ExpectedImpact{
			Metric:               "D7 retention",
			EstimatedImprovement: "15-20%",
		},
		CreatedAt: time.Now(),
	}

	if err := repo.Create(ctx, rec); err != nil {
		t.Fatalf("Create: %v", err)
	}

	got, err := repo.GetByID(ctx, "rec-integ-1")
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.Title != "Add retry mechanics" {
		t.Errorf("Title = %q", got.Title)
	}
	if got.ExpectedImpact.Metric != "D7 retention" {
		t.Errorf("Impact.Metric = %q", got.ExpectedImpact.Metric)
	}
}

func TestInteg_RecRepo_ListAndCount(t *testing.T) {
	ctx := context.Background()
	repo := NewRecommendationRepository(testDB)

	results, err := repo.ListByProject(ctx, "proj-integ-1", 50, 0, "")
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(results) < 1 {
		t.Errorf("expected >= 1, got %d", len(results))
	}

	count, err := repo.CountByProject(ctx, "proj-integ-1")
	if err != nil {
		t.Fatalf("CountByProject: %v", err)
	}
	if count < 1 {
		t.Errorf("count = %d", count)
	}
}

func TestInteg_RecRepo_EmbeddingAndDuplicate(t *testing.T) {
	ctx := context.Background()
	repo := NewRecommendationRepository(testDB)

	err := repo.UpdateEmbedding(ctx, "rec-integ-1", "rec embed text", "test-model")
	if err != nil {
		t.Fatalf("UpdateEmbedding: %v", err)
	}

	err = repo.UpdateDuplicate(ctx, "rec-integ-1", "rec-original-1", 0.96)
	if err != nil {
		t.Fatalf("UpdateDuplicate: %v", err)
	}

	got, _ := repo.GetByID(ctx, "rec-integ-1")
	if got.EmbeddingText != "rec embed text" {
		t.Errorf("EmbeddingText = %q", got.EmbeddingText)
	}
	if got.DuplicateOf != "rec-original-1" {
		t.Errorf("DuplicateOf = %q", got.DuplicateOf)
	}
}

// --- SearchHistoryRepository ---

func TestInteg_SearchHistoryRepo_SaveAndList(t *testing.T) {
	ctx := context.Background()
	repo := NewSearchHistoryRepository(testDB)

	entry := &commonmodels.SearchHistory{
		ID:             "sh-integ-1",
		UserID:         "user-1",
		ProjectID:      "proj-integ-1",
		Query:          "why is churn high?",
		Type:           "search",
		ResultsCount:   5,
		TopResultScore: 0.89,
		CreatedAt:      time.Now(),
	}

	if err := repo.Save(ctx, entry); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// Save another
	repo.Save(ctx, &commonmodels.SearchHistory{
		ID:        "sh-integ-2",
		UserID:    "user-1",
		ProjectID: "proj-integ-1",
		Query:     "retention patterns",
		Type:      "search",
		CreatedAt: time.Now(),
	})

	// List by project
	results, err := repo.ListByProject(ctx, "proj-integ-1", 10)
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(results) < 2 {
		t.Errorf("expected >= 2 history entries, got %d", len(results))
	}

	// List by user
	results, err = repo.ListByUser(ctx, "user-1", 10)
	if err != nil {
		t.Fatalf("ListByUser: %v", err)
	}
	if len(results) < 2 {
		t.Errorf("expected >= 2 user entries, got %d", len(results))
	}
}

// --- AskSessionRepository ---

func TestInteg_AskSessionRepo_CRUD(t *testing.T) {
	ctx := context.Background()
	repo := NewAskSessionRepository(testDB)

	session := &commonmodels.AskSession{
		ID:        "session-integ-1",
		ProjectID: "proj-integ-1",
		UserID:    "user-1",
		Title:     "What causes churn?",
		Messages: []commonmodels.AskSessionMessage{
			{
				Question:     "What causes churn?",
				Answer:       "Based on insights [1]...",
				Model:        "claude-sonnet",
				InputTokens:  100,
				OutputTokens: 50,
				CreatedAt:    time.Now(),
			},
		},
	}

	// Create
	if err := repo.Create(ctx, session); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Get
	got, err := repo.GetByID(ctx, "proj-integ-1", "user-1", "session-integ-1")
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.Title != "What causes churn?" {
		t.Errorf("Title = %q", got.Title)
	}
	if got.MessageCount != 1 {
		t.Errorf("MessageCount = %d, want 1", got.MessageCount)
	}

	// Append message
	err = repo.AppendMessage(ctx, "proj-integ-1", "user-1", "session-integ-1", commonmodels.AskSessionMessage{
		Question:     "Tell me more about Level 45",
		Answer:       "Level 45 shows...",
		Model:        "claude-sonnet",
		InputTokens:  140,
		OutputTokens: 60,
		CreatedAt:    time.Now(),
	})
	if err != nil {
		t.Fatalf("AppendMessage: %v", err)
	}

	got, _ = repo.GetByID(ctx, "proj-integ-1", "user-1", "session-integ-1")
	if got.MessageCount != 2 {
		t.Errorf("MessageCount after append = %d, want 2", got.MessageCount)
	}
	if len(got.Messages) != 2 {
		t.Errorf("Messages len = %d, want 2", len(got.Messages))
	}

	// List by project
	sessions, err := repo.ListByProject(ctx, "proj-integ-1", "user-1", 10, "", "", commonmodels.AskSurfaceAsk)
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(sessions) < 1 {
		t.Errorf("expected >= 1 session, got %d", len(sessions))
	}
	// List should exclude messages (projection)
	if len(sessions[0].Messages) > 0 {
		t.Error("ListByProject should exclude messages (projection)")
	}

	// Seed-scoped listing: create two seeded sessions for the same project but
	// different insights, then confirm the seed filter returns only the matching
	// one and projects the seed ref (not the bulky text).
	seededA := &commonmodels.AskSession{
		ID: "session-seed-a", ProjectID: "proj-integ-1", UserID: "user-1", Title: "about insight A",
		SeedContext: &commonmodels.AskSessionSeed{Type: "insight", ID: "ins-A", Label: "Insight A", Text: "long text A"},
	}
	seededB := &commonmodels.AskSession{
		ID: "session-seed-b", ProjectID: "proj-integ-1", UserID: "user-1", Title: "about insight B",
		SeedContext: &commonmodels.AskSessionSeed{Type: "insight", ID: "ins-B", Label: "Insight B", Text: "long text B"},
	}
	if err := repo.Create(ctx, seededA); err != nil {
		t.Fatalf("create seededA: %v", err)
	}
	if err := repo.Create(ctx, seededB); err != nil {
		t.Fatalf("create seededB: %v", err)
	}
	filtered, err := repo.ListByProject(ctx, "proj-integ-1", "user-1", 10, "insight", "ins-A", commonmodels.AskSurfaceAsk)
	if err != nil {
		t.Fatalf("ListByProject seed filter: %v", err)
	}
	if len(filtered) != 1 || filtered[0].ID != "session-seed-a" {
		t.Fatalf("seed filter should return only session-seed-a, got %d: %+v", len(filtered), filtered)
	}
	if filtered[0].SeedContext == nil || filtered[0].SeedContext.ID != "ins-A" || filtered[0].SeedContext.Label != "Insight A" {
		t.Fatalf("seed ref not projected: %+v", filtered[0].SeedContext)
	}
	if filtered[0].SeedContext.Text != "" {
		t.Errorf("bulky seed text should be excluded from the list projection, got %q", filtered[0].SeedContext.Text)
	}
	// A non-matching seed id returns nothing.
	if none, _ := repo.ListByProject(ctx, "proj-integ-1", "user-1", 10, "insight", "ins-ZZZ", commonmodels.AskSurfaceAsk); len(none) != 0 {
		t.Errorf("seed filter for unknown id should be empty, got %d", len(none))
	}

	// Delete
	err = repo.Delete(ctx, "proj-integ-1", "user-1", "session-integ-1")
	if err != nil {
		t.Fatalf("Delete: %v", err)
	}

	_, err = repo.GetByID(ctx, "proj-integ-1", "user-1", "session-integ-1")
	if !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("after delete: err = %v, want ErrAskSessionNotFound", err)
	}
	// Deleting it again matched nothing and must say so rather than report success.
	if err := repo.Delete(ctx, "proj-integ-1", "user-1", "session-integ-1"); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("second delete: err = %v, want ErrAskSessionNotFound", err)
	}
}

// TestInteg_AskSessionRepo_CreateWithNilMessages_ThenAppend pins the
// contract that an agentic flow can create a session before knowing
// the first message and persist via AppendMessage afterwards. Before
// the fix, Create({Messages: nil}) wrote `messages: null` to Mongo
// and the subsequent AppendMessage's `$push` failed with "the field
// 'messages' must be an array but is of type null".
func TestInteg_AskSessionRepo_CreateWithNilMessages_ThenAppend(t *testing.T) {
	ctx := context.Background()
	repo := NewAskSessionRepository(testDB)

	session := &commonmodels.AskSession{
		ID:        "session-nil-msgs",
		ProjectID: "proj-nil-msgs",
		UserID:    "user-1",
		Title:     "Empty on create",
		Messages:  nil, // intentional — agentic handler creates session first, persists later
	}
	if err := repo.Create(ctx, session); err != nil {
		t.Fatalf("Create with nil Messages: %v", err)
	}

	// AppendMessage must succeed even though the session was created
	// with no messages — the repository normalises nil → [] on insert.
	err := repo.AppendMessage(ctx, "proj-nil-msgs", "user-1", "session-nil-msgs", commonmodels.AskSessionMessage{
		Question:  "first turn",
		Answer:    "ok",
		Model:     "claude",
		CreatedAt: time.Now(),
	})
	if err != nil {
		t.Fatalf("AppendMessage on nil-Messages session: %v", err)
	}

	got, err := repo.GetByID(ctx, "proj-nil-msgs", "user-1", "session-nil-msgs")
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.MessageCount != 1 || len(got.Messages) != 1 {
		t.Fatalf("expected 1 message after append; got count=%d len=%d", got.MessageCount, len(got.Messages))
	}
	if got.Messages[0].Question != "first turn" {
		t.Fatalf("Messages[0].Question = %q", got.Messages[0].Question)
	}

	_ = repo.Delete(ctx, "proj-nil-msgs", "user-1", "session-nil-msgs")
}

// TestInteg_AskSessionRepo_AppendToLegacyNullSession is the
// backward-compat half: a row written by an older build that left
// `messages: null` must still be appendable via the new aggregation-
// pipeline AppendMessage. We can't get the BSON encoder to produce
// `null` through the Go API any more (Create now normalises), so the
// test seeds the document directly.
func TestInteg_AskSessionRepo_AppendToLegacyNullSession(t *testing.T) {
	ctx := context.Background()
	repo := NewAskSessionRepository(testDB)

	if _, err := testDB.Collection("ask_sessions").InsertOne(ctx, bson.M{
		"_id":           "session-legacy-null",
		"project_id":    "proj-legacy",
		"user_id":       "user-1",
		"title":         "legacy",
		"messages":      nil,
		"message_count": nil,
		"created_at":    time.Now(),
		"updated_at":    time.Now(),
	}); err != nil {
		t.Fatalf("seed legacy doc: %v", err)
	}
	t.Cleanup(func() { _ = repo.Delete(ctx, "proj-legacy", "user-1", "session-legacy-null") })

	if err := repo.AppendMessage(ctx, "proj-legacy", "user-1", "session-legacy-null", commonmodels.AskSessionMessage{
		Question:  "first turn after legacy null",
		Answer:    "ok",
		Model:     "claude",
		CreatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("AppendMessage on legacy null session: %v", err)
	}
	got, err := repo.GetByID(ctx, "proj-legacy", "user-1", "session-legacy-null")
	if err != nil {
		t.Fatalf("GetByID: %v", err)
	}
	if got.MessageCount != 1 || len(got.Messages) != 1 {
		t.Fatalf("legacy null append: count=%d len=%d, want 1/1", got.MessageCount, len(got.Messages))
	}

	// The repair branch runs the same owner-scoped filter as the fast path, so it
	// is not a way around the key.
	if err := repo.AppendMessage(ctx, "proj-legacy", "someone-else", "session-legacy-null", commonmodels.AskSessionMessage{
		Question: "not mine", Answer: "no", CreatedAt: time.Now(),
	}); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("append by another user: err = %v, want ErrAskSessionNotFound", err)
	}
}

func TestInteg_InsightRepo_CreateMany(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)

	insights := []*commonmodels.StandaloneInsight{
		{ID: "ins-many-1", ProjectID: "proj-many", Name: "Insight A", CreatedAt: time.Now()},
		{ID: "ins-many-2", ProjectID: "proj-many", Name: "Insight B", CreatedAt: time.Now()},
	}

	if err := repo.CreateMany(ctx, insights); err != nil {
		t.Fatalf("CreateMany: %v", err)
	}

	results, _ := repo.ListByProject(ctx, "proj-many", 50, 0, "")
	if len(results) != 2 {
		t.Errorf("expected 2, got %d", len(results))
	}
}

func TestInteg_RecRepo_CreateMany(t *testing.T) {
	ctx := context.Background()
	repo := NewRecommendationRepository(testDB)

	recs := []*commonmodels.StandaloneRecommendation{
		{ID: "rec-many-1", ProjectID: "proj-many", Title: "Rec A", CreatedAt: time.Now()},
		{ID: "rec-many-2", ProjectID: "proj-many", Title: "Rec B", CreatedAt: time.Now()},
	}

	if err := repo.CreateMany(ctx, recs); err != nil {
		t.Fatalf("CreateMany: %v", err)
	}

	results, _ := repo.ListByProject(ctx, "proj-many", 50, 0, "")
	if len(results) != 2 {
		t.Errorf("expected 2, got %d", len(results))
	}
}

// TestInteg_AskSessionRepo_OwnerScoping is the isolation contract: a
// conversation is reachable only through a key that carries its owner. It
// mirrors the bookmark-list cases (TestInteg_BookmarkList_GetByID_WrongUser),
// because a conversation is the same kind of per-user data.
func TestInteg_AskSessionRepo_OwnerScoping(t *testing.T) {
	ctx := context.Background()
	repo := NewAskSessionRepository(testDB)
	const project = "proj-owner"

	seed := []*commonmodels.AskSession{
		{ID: "own-a1", ProjectID: project, UserID: "alice", Title: "alice one"},
		{ID: "own-a2", ProjectID: project, UserID: "alice", Title: "alice two"},
		{ID: "own-b1", ProjectID: project, UserID: "bob", Title: "bob one"},
		{ID: "own-a3", ProjectID: "proj-owner-other", UserID: "alice", Title: "alice elsewhere"},
	}
	for _, s := range seed {
		if err := repo.Create(ctx, s); err != nil {
			t.Fatalf("seed %s: %v", s.ID, err)
		}
		id := s.ID
		pid := s.ProjectID
		t.Cleanup(func() { _ = repo.Delete(ctx, pid, "", id) })
	}

	// Read
	if _, err := repo.GetByID(ctx, project, "alice", "own-a1"); err != nil {
		t.Errorf("alice reading her own session: %v", err)
	}
	if _, err := repo.GetByID(ctx, project, "bob", "own-a1"); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("bob reading alice's session: err = %v, want ErrAskSessionNotFound", err)
	}
	if _, err := repo.GetByID(ctx, "proj-owner-other", "alice", "own-a1"); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("alice reading her session through the wrong project: err = %v, want ErrAskSessionNotFound", err)
	}

	// List
	got, err := repo.ListByProject(ctx, project, "alice", 10, "", "", commonmodels.AskSurfaceAsk)
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(got) != 2 {
		t.Errorf("alice's list = %d sessions, want 2 (not bob's, not her other project): %+v", len(got), got)
	}
	// The internal-caller contract: an empty owner sees the whole project.
	if all, _ := repo.ListByProject(ctx, project, "", 10, "", "", commonmodels.AskSurfaceAsk); len(all) != 3 {
		t.Errorf("unscoped list = %d, want 3", len(all))
	}

	// Write
	msg := commonmodels.AskSessionMessage{Question: "q", Answer: "a", CreatedAt: time.Now()}
	if err := repo.AppendMessage(ctx, project, "bob", "own-a1", msg); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("bob appending to alice's session: err = %v, want ErrAskSessionNotFound", err)
	}
	after, _ := repo.GetByID(ctx, project, "alice", "own-a1")
	if after.MessageCount != 0 || len(after.Messages) != 0 {
		t.Errorf("a refused append still wrote: count=%d len=%d", after.MessageCount, len(after.Messages))
	}

	// Delete
	if err := repo.Delete(ctx, project, "bob", "own-a1"); !errors.Is(err, ErrAskSessionNotFound) {
		t.Errorf("bob deleting alice's session: err = %v, want ErrAskSessionNotFound", err)
	}
	if _, err := repo.GetByID(ctx, project, "alice", "own-a1"); err != nil {
		t.Errorf("a refused delete removed the document anyway: %v", err)
	}
	if err := repo.Delete(ctx, project, "alice", "own-a1"); err != nil {
		t.Errorf("alice deleting her own session: %v", err)
	}
}

// TestInteg_AskSessionRepo_LegacyAnonymousIsShared covers the compatibility
// rule: a session written before per-user scoping carries the NoAuth subject
// and no real owner, so it stays readable by everyone rather than becoming
// invisible to the people already reading it. A session with no owner at all is
// a row we cannot explain, and is shared with nobody.
func TestInteg_AskSessionRepo_LegacyAnonymousIsShared(t *testing.T) {
	ctx := context.Background()
	repo := NewAskSessionRepository(testDB)
	const project = "proj-legacy-shared"

	for _, s := range []*commonmodels.AskSession{
		{ID: "leg-shared", ProjectID: project, UserID: goauth.AnonymousSubject, Title: "written with auth off"},
		{ID: "leg-alice", ProjectID: project, UserID: "alice", Title: "alice's own"},
	} {
		if err := repo.Create(ctx, s); err != nil {
			t.Fatalf("seed %s: %v", s.ID, err)
		}
		id := s.ID
		t.Cleanup(func() { _ = repo.Delete(ctx, project, "", id) })
	}
	// A document with no user_id field at all, as only a direct write can make.
	if _, err := testDB.Collection("ask_sessions").InsertOne(ctx, bson.M{
		"_id": "leg-ownerless", "project_id": project, "title": "no owner",
		"messages": []interface{}{}, "message_count": 0,
		"created_at": time.Now(), "updated_at": time.Now(),
	}); err != nil {
		t.Fatalf("seed ownerless: %v", err)
	}
	t.Cleanup(func() { _ = repo.Delete(ctx, project, "", "leg-ownerless") })

	for _, caller := range []string{"alice", "bob"} {
		if _, err := repo.GetByID(ctx, project, caller, "leg-shared"); err != nil {
			t.Errorf("%s reading the legacy shared session: %v", caller, err)
		}
		if _, err := repo.GetByID(ctx, project, caller, "leg-ownerless"); !errors.Is(err, ErrAskSessionNotFound) {
			t.Errorf("%s reading the ownerless session: err = %v, want ErrAskSessionNotFound", caller, err)
		}
	}

	// bob sees the shared one and nothing of alice's.
	got, err := repo.ListByProject(ctx, project, "bob", 10, "", "", commonmodels.AskSurfaceAsk)
	if err != nil {
		t.Fatalf("ListByProject: %v", err)
	}
	if len(got) != 1 || got[0].ID != "leg-shared" {
		t.Fatalf("bob's list = %+v, want only leg-shared", got)
	}

	// With authentication off the caller IS the shared subject, so the list is
	// the whole project's anonymous history exactly as it was — and still not
	// the row we cannot explain.
	got, _ = repo.ListByProject(ctx, project, goauth.AnonymousSubject, 10, "", "", commonmodels.AskSurfaceAsk)
	if len(got) != 1 || got[0].ID != "leg-shared" {
		t.Fatalf("anonymous caller's list = %+v, want only leg-shared", got)
	}
}

// --- The default list order ---

// TestInteg_PrioritySortIsStableUnderPaging is the paging bug the three-key
// sort exists to prevent, measured against a real Mongo rather than argued
// about.
//
// A whole run's documents share one `created_at`, because the agent stamps
// `now` once for the batch when it denormalises them -- and a run's findings
// routinely share a priority score, because the score is a tier plus two
// banded refinements. Those are the normal case, not an edge: without a unique
// tie-break, two overlapping offset windows over such a set return some
// documents twice and others never, and a client paging the endpoint has no
// way to tell.
func TestInteg_PrioritySortIsStableUnderPaging(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)
	const project = "proj-paging-ties"

	// Twelve insights, one timestamp, and only two distinct priority scores:
	// the worst realistic case for a sort without a tie-break.
	stamped := time.Now().UTC().Truncate(time.Millisecond)
	for i := 0; i < 12; i++ {
		score := 3.09
		if i%2 == 1 {
			score = 1.09
		}
		if err := repo.Create(ctx, &commonmodels.StandaloneInsight{
			ID:        fmt.Sprintf("tie-%02d", i),
			ProjectID: project,
			Name:      fmt.Sprintf("Finding %02d", i),
			CreatedAt: stamped,
			Scoring:   &commonmodels.Scoring{PriorityScore: score, EngineVersion: 1},
		}); err != nil {
			t.Fatalf("seeding %d: %v", i, err)
		}
	}

	// Page through in fours and in sixes. Every document must appear exactly
	// once in each walk, and the two walks must agree on the order.
	for _, page := range []int{4, 6} {
		var walked []string
		for offset := 0; offset < 12; offset += page {
			got, err := repo.ListByProject(ctx, project, page, offset, "")
			if err != nil {
				t.Fatalf("page %d offset %d: %v", page, offset, err)
			}
			for _, ins := range got {
				walked = append(walked, ins.ID)
			}
		}
		if len(walked) != 12 {
			t.Fatalf("page size %d walked %d documents, want 12: %v", page, len(walked), walked)
		}
		seen := map[string]int{}
		for _, id := range walked {
			seen[id]++
		}
		for id, n := range seen {
			if n != 1 {
				t.Errorf("page size %d returned %s %d times", page, id, n)
			}
		}
		if len(seen) != 12 {
			t.Errorf("page size %d returned only %d distinct documents", page, len(seen))
		}
		// The higher score comes first, and the tie-break is ascending `_id`.
		if walked[0] != "tie-00" || walked[5] != "tie-10" || walked[6] != "tie-01" {
			t.Errorf("page size %d order = %v, want the 3.09 group first in id order", page, walked)
		}
	}
}

// TestInteg_AnUnscoredInsightSortsLast -- a document written before the scorer
// existed has no priority score at all. A missing field compares as null under
// a descending sort, which puts it below every scored document: the honest
// place for a finding nothing graded, and behaviour nobody would notice
// breaking.
func TestInteg_AnUnscoredInsightSortsLast(t *testing.T) {
	ctx := context.Background()
	repo := NewInsightRepository(testDB)
	const project = "proj-legacy-last"
	now := time.Now().UTC()

	// The legacy one is created LAST, so creation order would put it first.
	if err := repo.Create(ctx, &commonmodels.StandaloneInsight{
		ID: "scored-low", ProjectID: project, Name: "Scored, bottom tier",
		CreatedAt: now.Add(-time.Hour),
		Scoring:   &commonmodels.Scoring{PriorityScore: 0.09, EngineVersion: 1},
	}); err != nil {
		t.Fatalf("seeding scored: %v", err)
	}
	if err := repo.Create(ctx, &commonmodels.StandaloneInsight{
		ID: "legacy", ProjectID: project, Name: "Never scored", CreatedAt: now,
	}); err != nil {
		t.Fatalf("seeding legacy: %v", err)
	}

	got, err := repo.ListByProject(ctx, project, 50, 0, "")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("got %d insights, want 2", len(got))
	}
	if got[0].ID != "scored-low" || got[1].ID != "legacy" {
		t.Errorf("order = [%s %s], want the scored one first", got[0].ID, got[1].ID)
	}

	// Under the old order the newest wins, which is what keeps an existing
	// client's paging unchanged.
	byDate, err := repo.ListByProject(ctx, project, 50, 0, SortCreatedAt)
	if err != nil {
		t.Fatalf("list by created_at: %v", err)
	}
	if byDate[0].ID != "legacy" {
		t.Errorf("created_at order = %s first, want the newest (legacy)", byDate[0].ID)
	}
}

// TestInteg_BothSortsAreServedByAnIndex -- asserting an index EXISTS does not
// assert it is used, and the difference is a blocking in-memory sort over a
// project's whole insight history on every list request. So this reads the
// plan.
//
// Both orders, because the creation-order one is the trap: adding `_id` to
// make it total means the two-key index that used to serve it no longer can,
// and the failure is invisible from the outside -- correct rows, quietly
// scanning every matching index entry to sort them.
func TestInteg_BothSortsAreServedByAnIndex(t *testing.T) {
	for _, sort := range []string{"", SortCreatedAt} {
		name := sort
		if name == "" {
			name = "priority (default)"
		}
		t.Run(name, func(t *testing.T) { assertSortIsIndexed(t, sort) })
	}
}

func assertSortIsIndexed(t *testing.T, sort string) {
	t.Helper()
	ctx := context.Background()
	order, err := ListSort(sort)
	if err != nil {
		t.Fatalf("sort %q: %v", sort, err)
	}

	var plan bson.M
	if err := testDB.Collection("insights").Database().RunCommand(ctx, bson.D{
		{Key: "explain", Value: bson.D{
			{Key: "find", Value: "insights"},
			{Key: "filter", Value: bson.M{"project_id": "proj-paging-ties"}},
			{Key: "sort", Value: order},
			{Key: "limit", Value: 50},
		}},
		{Key: "verbosity", Value: "queryPlanner"},
	}).Decode(&plan); err != nil {
		t.Fatalf("explain: %v", err)
	}

	// The WINNING plan only. Mongo reports every plan it considered, and the
	// rejected ones here are blocking sorts over the other project_id
	// indexes -- which is the whole point: it rejected them in favour of the
	// one that serves the sort. Matching on the rendered whole would have
	// failed on their presence and taught nothing.
	planner, ok := plan["queryPlanner"].(bson.M)
	if !ok {
		t.Fatalf("explain carried no queryPlanner: %v", plan)
	}
	winning, ok := planner["winningPlan"].(bson.M)
	if !ok {
		t.Fatalf("explain carried no winningPlan: %v", planner)
	}
	stages := fmt.Sprintf("%v", winning)
	if strings.Contains(stages, "SORT") {
		t.Errorf("the %q sort is a blocking in-memory SORT stage, not an index scan.\nWinning plan: %s",
			sort, stages)
	}
	if !strings.Contains(stages, "IXSCAN") {
		t.Errorf("the %q sort is not served by any index.\nWinning plan: %s", sort, stages)
	}
	// And by the index declared for this order rather than one that merely
	// happens to cover its first key.
	wantKey := "scoring.priority_score"
	if sort == SortCreatedAt {
		wantKey = "created_at"
	}
	if !strings.Contains(stages, wantKey) {
		t.Errorf("the %q sort is served by some other index than the one declared for it.\nWinning plan: %s",
			sort, stages)
	}
}

// TestInteg_DuplicateSuppression is the real-MongoDB half of hiding documents
// already marked as duplicates, and it has to be a real Mongo: the whole
// subtlety is a MongoDB matching semantic that no fake can establish.
//
// `duplicate_of` is declared omitempty, so a document that was never marked has
// NO SUCH KEY — which is every document written before the field existed. A
// filter written against "" alone would hide the entire existing corpus of
// every deployment. The three shapes below are exactly that boundary, and the
// list and the count are asserted against the same fixture because a count that
// includes what the list hides reports a total the list never returns.
func TestInteg_DuplicateSuppression(t *testing.T) {
	ctx := context.Background()
	const project = "proj-dup-suppression"
	const discovery = "disc-dup-suppression"
	base := time.Now().Add(-time.Hour)

	insights := NewInsightRepository(testDB)
	recs := NewRecommendationRepository(testDB)

	// 1. A row from before this feature existed: no duplicate_of key at all.
	//    Inserted through the model so omitempty genuinely omits it.
	if err := insights.CreateMany(ctx, []*commonmodels.StandaloneInsight{
		{ID: "dup-none", ProjectID: project, DiscoveryID: discovery, Name: "never marked", CreatedAt: base},
		// 2. Explicitly marked.
		{ID: "dup-marked", ProjectID: project, DiscoveryID: discovery, Name: "a restatement",
			DuplicateOf: "dup-none", SimilarityScore: 0.93, CreatedAt: base.Add(time.Minute)},
		// 3. An empty string: present but meaning "not a duplicate".
		{ID: "dup-empty", ProjectID: project, DiscoveryID: discovery, Name: "empty marker", CreatedAt: base.Add(2 * time.Minute)},
	}); err != nil {
		t.Fatalf("seed insights: %v", err)
	}
	// omitempty would drop an empty DuplicateOf, so case 3 is written directly.
	if _, err := testDB.Collection("insights").UpdateByID(ctx, "dup-empty",
		bson.M{"$set": bson.M{"duplicate_of": ""}}); err != nil {
		t.Fatalf("seed the empty-string case: %v", err)
	}
	// And prove the fixture really has the three distinct shapes, or the test
	// below would pass against a corpus that never exercised them.
	for id, want := range map[string]string{"dup-none": "absent", "dup-marked": "set", "dup-empty": "empty"} {
		var raw bson.M
		if err := testDB.Collection("insights").FindOne(ctx, bson.M{"_id": id}).Decode(&raw); err != nil {
			t.Fatalf("read back %s: %v", id, err)
		}
		v, present := raw["duplicate_of"]
		got := "absent"
		if present {
			got = "empty"
			if s, _ := v.(string); s != "" {
				got = "set"
			}
		}
		if got != want {
			t.Fatalf("fixture %s has duplicate_of %s, want %s — the test would not be exercising the boundary", id, got, want)
		}
	}

	ids := func(out []*commonmodels.StandaloneInsight) []string {
		got := make([]string, 0, len(out))
		for _, i := range out {
			got = append(got, i.ID)
		}
		return got
	}
	has := func(got []string, id string) bool {
		for _, g := range got {
			if g == id {
				return true
			}
		}
		return false
	}

	t.Run("ListByProject hides only the marked row", func(t *testing.T) {
		out, err := insights.ListByProject(ctx, project, 50, 0, "")
		if err != nil {
			t.Fatalf("ListByProject: %v", err)
		}
		got := ids(out)
		if !has(got, "dup-none") {
			t.Errorf("a row written before this feature existed must still be returned; got %v", got)
		}
		if !has(got, "dup-empty") {
			t.Errorf("an empty duplicate_of means NOT a duplicate; got %v", got)
		}
		if has(got, "dup-marked") {
			t.Errorf("the marked duplicate must be hidden; got %v", got)
		}
		if len(got) != 2 {
			t.Errorf("got %d rows, want 2: %v", len(got), got)
		}
	})

	t.Run("ListByDiscovery hides the same row", func(t *testing.T) {
		out, err := insights.ListByDiscovery(ctx, discovery)
		if err != nil {
			t.Fatalf("ListByDiscovery: %v", err)
		}
		got := ids(out)
		if has(got, "dup-marked") || len(got) != 2 {
			t.Errorf("got %v, want the two non-duplicates", got)
		}
	})

	t.Run("the count agrees with the list", func(t *testing.T) {
		n, err := insights.CountByProject(ctx, project)
		if err != nil {
			t.Fatalf("CountByProject: %v", err)
		}
		out, err := insights.ListByProject(ctx, project, 50, 0, "")
		if err != nil {
			t.Fatalf("ListByProject: %v", err)
		}
		if int(n) != len(out) {
			t.Errorf("count = %d, list returned %d — pagination built on this would ask for pages that do not exist", n, len(out))
		}
	})

	t.Run("include_duplicates returns everything, and they agree too", func(t *testing.T) {
		all := ListFilter{IncludeDuplicates: true}
		out, err := insights.ListByProjectFiltered(ctx, project, 50, 0, "", all)
		if err != nil {
			t.Fatalf("ListByProjectFiltered: %v", err)
		}
		if got := ids(out); len(got) != 3 || !has(got, "dup-marked") {
			t.Errorf("got %v, want all three rows", got)
		}
		n, err := insights.CountByProjectFiltered(ctx, project, all)
		if err != nil {
			t.Fatalf("CountByProjectFiltered: %v", err)
		}
		if int(n) != len(out) {
			t.Errorf("count = %d, list returned %d", n, len(out))
		}
		byDiscovery, err := insights.ListByDiscoveryFiltered(ctx, discovery, all)
		if err != nil {
			t.Fatalf("ListByDiscoveryFiltered: %v", err)
		}
		if len(byDiscovery) != 3 {
			t.Errorf("ListByDiscoveryFiltered returned %d, want 3", len(byDiscovery))
		}
		// The hidden row must keep the score that hid it, or the suppression
		// is not auditable.
		for _, i := range out {
			if i.ID == "dup-marked" && i.SimilarityScore == 0 {
				t.Error("the marked duplicate lost its similarity score")
			}
		}
	})

	t.Run("recommendations behave identically", func(t *testing.T) {
		const recProject = "proj-dup-suppression-recs"
		if err := recs.CreateMany(ctx, []*commonmodels.StandaloneRecommendation{
			{ID: "rdup-none", ProjectID: recProject, DiscoveryID: discovery, Title: "never marked", CreatedAt: base},
			{ID: "rdup-marked", ProjectID: recProject, DiscoveryID: discovery, Title: "a restatement",
				DuplicateOf: "rdup-none", SimilarityScore: 0.91, CreatedAt: base.Add(time.Minute)},
			{ID: "rdup-empty", ProjectID: recProject, DiscoveryID: discovery, Title: "empty marker", CreatedAt: base.Add(2 * time.Minute)},
		}); err != nil {
			t.Fatalf("seed recommendations: %v", err)
		}
		if _, err := testDB.Collection("recommendations").UpdateByID(ctx, "rdup-empty",
			bson.M{"$set": bson.M{"duplicate_of": ""}}); err != nil {
			t.Fatalf("seed the empty-string case: %v", err)
		}

		out, err := recs.ListByProject(ctx, recProject, 50, 0, "")
		if err != nil {
			t.Fatalf("ListByProject: %v", err)
		}
		if len(out) != 2 {
			t.Errorf("got %d recommendations, want 2", len(out))
		}
		for _, r := range out {
			if r.ID == "rdup-marked" {
				t.Error("the marked duplicate recommendation must be hidden")
			}
		}
		n, err := recs.CountByProject(ctx, recProject)
		if err != nil {
			t.Fatalf("CountByProject: %v", err)
		}
		if int(n) != len(out) {
			t.Errorf("count = %d, list returned %d", n, len(out))
		}
		withDupes, err := recs.ListByProjectFiltered(ctx, recProject, 50, 0, "", ListFilter{IncludeDuplicates: true})
		if err != nil {
			t.Fatalf("ListByProjectFiltered: %v", err)
		}
		if len(withDupes) != 3 {
			t.Errorf("opt-in returned %d, want 3", len(withDupes))
		}
	})
}
