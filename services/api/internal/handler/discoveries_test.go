package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/internal/discoverytrigger"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

func TestDiscoveriesHandler_GetByDate_InvalidDate(t *testing.T) {
	h := &DiscoveriesHandler{}

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/not-a-date", nil)
	req.SetPathValue("id", "proj-1")
	req.SetPathValue("date", "not-a-date")
	w := httptest.NewRecorder()

	h.GetByDate(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400 for invalid date", w.Code)
	}

	var resp APIResponse
	decodeResponseBody(w, &resp)
	if !strings.Contains(resp.Error, "invalid date format") {
		t.Errorf("error = %q, should contain 'invalid date format'", resp.Error)
	}
}

func TestDiscoveriesHandler_GetByDate_WrongFormat(t *testing.T) {
	h := &DiscoveriesHandler{}

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/03-15-2026", nil)
	req.SetPathValue("id", "proj-1")
	req.SetPathValue("date", "03-15-2026")
	w := httptest.NewRecorder()

	h.GetByDate(w, req)

	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400 for MM-DD-YYYY format", w.Code)
	}
}

func TestNewDiscoveriesHandler(t *testing.T) {
	h := NewDiscoveriesHandler(nil, nil, nil, nil, nil, nil, nil)
	if h == nil {
		t.Fatal("NewDiscoveriesHandler returned nil")
	}
}

func TestGetEnvOrDefault(t *testing.T) {
	// Test the getEnvOrDefault helper used by discoveries handler
	// This is a package-level function in discoveries.go

	// Test with unset env var
	val := getEnvOrDefault("NONEXISTENT_TEST_VAR_12345", "fallback")
	if val != "fallback" {
		t.Errorf("got %q, want %q", val, "fallback")
	}

	// Test with set env var
	t.Setenv("TEST_GETENV_VAR", "custom")
	val = getEnvOrDefault("TEST_GETENV_VAR", "fallback")
	if val != "custom" {
		t.Errorf("got %q, want %q", val, "custom")
	}
}

// decodeResponseBody is a helper for tests in this file.
func decodeResponseBody(w *httptest.ResponseRecorder, resp *APIResponse) {
	_ = decodeJSON(httptest.NewRequest("POST", "/", w.Body), resp)
}

// --- Mock-based unit tests ---

func TestDiscoveriesHandler_List_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	// Create a project
	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Add discoveries
	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-1",
		ProjectID:     p.ID,
		DiscoveryDate: time.Date(2026, 3, 20, 0, 0, 0, 0, time.UTC),
		TotalSteps:    50,
		Insights:      []models.Insight{{ID: "i-1", Name: "Churn spike"}},
	})
	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-2",
		ProjectID:     p.ID,
		DiscoveryDate: time.Date(2026, 3, 21, 0, 0, 0, 0, time.UTC),
		TotalSteps:    75,
	})

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/discoveries", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.List(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	results, ok := resp.Data.([]interface{})
	if !ok {
		t.Fatal("response data should be an array")
	}
	if len(results) != 2 {
		t.Errorf("discovery count = %d, want 2", len(results))
	}
}

func TestDiscoveriesHandler_List_ProjectNotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/projects/nonexistent/discoveries", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	h.List(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_GetLatest_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-old",
		ProjectID:     "proj-1",
		DiscoveryDate: time.Date(2026, 3, 19, 0, 0, 0, 0, time.UTC),
		TotalSteps:    30,
	})
	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-new",
		ProjectID:     "proj-1",
		DiscoveryDate: time.Date(2026, 3, 21, 0, 0, 0, 0, time.UTC),
		TotalSteps:    50,
		Insights:      []models.Insight{{ID: "i-1", Name: "Latest insight"}},
	})

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/latest", nil)
	req.SetPathValue("id", "proj-1")
	w := httptest.NewRecorder()

	h.GetLatest(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["id"] != "disc-new" {
		t.Errorf("id = %v, want 'disc-new' (latest)", data["id"])
	}
}

func TestDiscoveriesHandler_GetLatest_NotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/latest", nil)
	req.SetPathValue("id", "proj-1")
	w := httptest.NewRecorder()

	h.GetLatest(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if !strings.Contains(resp.Error, "no discoveries found") {
		t.Errorf("error = %q, want 'no discoveries found'", resp.Error)
	}
}

func TestDiscoveriesHandler_GetByDate_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-march20",
		ProjectID:     "proj-1",
		DiscoveryDate: time.Date(2026, 3, 20, 10, 30, 0, 0, time.UTC),
		TotalSteps:    40,
	})

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/2026-03-20", nil)
	req.SetPathValue("id", "proj-1")
	req.SetPathValue("date", "2026-03-20")
	w := httptest.NewRecorder()

	h.GetByDate(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["id"] != "disc-march20" {
		t.Errorf("id = %v, want 'disc-march20'", data["id"])
	}
}

func TestDiscoveriesHandler_GetByDate_NoMatch_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/projects/proj-1/discoveries/2026-01-01", nil)
	req.SetPathValue("id", "proj-1")
	req.SetPathValue("date", "2026-01-01")
	w := httptest.NewRecorder()

	h.GetByDate(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_GetDiscoveryByID_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-abc",
		ProjectID:     "proj-1",
		DiscoveryDate: time.Date(2026, 3, 20, 0, 0, 0, 0, time.UTC),
		TotalSteps:    60,
		Insights: []models.Insight{
			{ID: "i-1", Name: "Test insight", Severity: "high"},
		},
	})

	req := httptest.NewRequest("GET", "/api/v1/discoveries/disc-abc", nil)
	req.SetPathValue("id", "disc-abc")
	w := httptest.NewRecorder()

	h.GetDiscoveryByID(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["id"] != "disc-abc" {
		t.Errorf("id = %v, want 'disc-abc'", data["id"])
	}
}

func TestDiscoveriesHandler_GetDiscoveryByID_NotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/discoveries/nonexistent", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	h.GetDiscoveryByID(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_GetStatus_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	// Create a project
	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Add a run
	runRepo.addRun(&models.DiscoveryRun{
		ID:        "run-1",
		ProjectID: p.ID,
		Status:    "running",
		Phase:     "exploration",
		StartedAt: time.Now(),
	})

	// Add a completed discovery
	discRepo.add(&models.DiscoveryResult{
		ID:            "disc-1",
		ProjectID:     p.ID,
		DiscoveryDate: time.Date(2026, 3, 20, 0, 0, 0, 0, time.UTC),
		TotalSteps:    50,
		Insights:      []models.Insight{{ID: "i-1"}, {ID: "i-2"}},
	})

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/status", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.GetStatus(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["project_id"] != p.ID {
		t.Errorf("project_id = %v, want %q", data["project_id"], p.ID)
	}
	if data["run"] == nil {
		t.Error("status should include run info")
	}
	if data["last_discovery"] == nil {
		t.Error("status should include last_discovery info")
	}
	ld := data["last_discovery"].(map[string]interface{})
	insightsCount := ld["insights_count"].(float64)
	if insightsCount != 2 {
		t.Errorf("insights_count = %v, want 2", insightsCount)
	}
}

// TestDiscoveriesHandler_GetStatus_FailsWhenItCannotReadTheRun: the status
// route used to drop a failed read of the latest run and answer 200 with no
// run — which reads exactly like a project with none. A page watching a run
// took that as the run having finished and stopped watching before its ledger
// update. A failed run read is now an error, which callers already treat as
// "ask again". The discovery stats beside it are display-only, and a failure
// to read them must not cost a caller its good answer about the run.
func TestDiscoveriesHandler_GetStatus_FailsWhenItCannotReadTheRun(t *testing.T) {
	setup := func(set func(*mockDiscoveryRepo, *mockRunRepo)) (*httptest.ResponseRecorder, *models.Project) {
		projRepo := newMockProjectRepo()
		discRepo := newMockDiscoveryRepo()
		runRepo := newMockRunRepo()
		set(discRepo, runRepo)
		h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())
		p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
		projRepo.Create(context.Background(), p)
		runRepo.addRun(&models.DiscoveryRun{ID: "run-1", ProjectID: p.ID, Status: "running", StartedAt: time.Now()})
		req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/status", nil)
		req.SetPathValue("id", p.ID)
		w := httptest.NewRecorder()
		h.GetStatus(w, req)
		return w, p
	}

	w, _ := setup(func(_ *mockDiscoveryRepo, rr *mockRunRepo) { rr.getLatestErr = errors.New("mongo down") })
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("run read failed: status = %d, want 500 — a failed read must not read as 'no run'", w.Code)
	}

	w, _ = setup(func(dr *mockDiscoveryRepo, _ *mockRunRepo) { dr.getLatErr = errors.New("mongo down") })
	if w.Code != http.StatusOK {
		t.Fatalf("stats read failed: status = %d, want 200 with the run still in it", w.Code)
	}
	var resp APIResponse
	_ = json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["run"] == nil {
		t.Error("the run must still be served when only the stats could not be read")
	}
	if _, ok := data["last_discovery"]; ok {
		t.Error("stats that could not be read must be left out, not invented")
	}
}

func TestDiscoveriesHandler_GetStatus_ProjectNotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/projects/nonexistent/status", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	h.GetStatus(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_GetStatus_NoRunsOrDiscoveries_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/status", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.GetStatus(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["run"] != nil {
		t.Error("run should be nil when no runs exist")
	}
	if data["last_discovery"] != nil {
		t.Error("last_discovery should be nil when no discoveries exist")
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{
		Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion,
		// The run below is selective, and a selective run is refused unless
		// the project's own playbook has one of the requested areas enabled.
		Prompts: &models.ProjectPrompts{
			AnalysisAreas: map[string]models.AnalysisAreaConfig{
				"churn": {Name: "Churn", Enabled: true, Priority: 1},
			},
		},
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"areas":["churn"],"max_steps":50}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["status"] != "started" {
		t.Errorf("status = %v, want 'started'", data["status"])
	}
	if data["run_id"] == nil || data["run_id"] == "" {
		t.Error("should have run_id")
	}

	// Verify runner was called
	if len(mockRun.runCalls) != 1 {
		t.Fatalf("runner should have been called once, got %d", len(mockRun.runCalls))
	}
	if mockRun.runCalls[0].ProjectID != p.ID {
		t.Errorf("runner projectID = %q, want %q", mockRun.runCalls[0].ProjectID, p.ID)
	}

	// Verify run was created in repo
	if len(runRepo.runs) != 1 {
		t.Errorf("runRepo should have 1 run, got %d", len(runRepo.runs))
	}
}

// TestDiscoveriesHandler_TriggerDiscovery_RefusesNonReadyState locks in
// the lifecycle gate: a project sitting in any plugin-managed state
// (anything other than empty or "ready") must NOT be able to launch
// discovery, even if its schema index has already finished. This is
// the API-side counterpart to the dashboard's project-page early
// return — a direct curl from a stale dashboard or a careless
// integration must still refuse.
func TestDiscoveriesHandler_TriggerDiscovery_RefusesNonReadyState(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{
		Name:             "Plugin-managed",
		Domain:           "gaming",
		Category:         "match3",
		LLMConfigVersion: llmlayer.ConfigVersion,
		State:            "plugin_in_progress",
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", w.Code)
	}
	if len(mockRun.runCalls) != 0 {
		t.Errorf("runner must NOT have been called for a plugin-managed project state (got %d calls)", len(mockRun.runCalls))
	}
	if len(runRepo.runs) != 0 {
		t.Errorf("no run row must be created for a plugin-managed project state (got %d)", len(runRepo.runs))
	}
}

// TestDiscoveriesHandler_TriggerDiscovery_AcceptsReadyState pins the
// happy-path counterpart: an explicitly-ready project (not just
// empty-state) reaches the schema-index gate and proceeds.
func TestDiscoveriesHandler_TriggerDiscovery_AcceptsReadyState(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{
		Name:             "Ready",
		Domain:           "gaming",
		Category:         "match3",
		LLMConfigVersion: llmlayer.ConfigVersion,
		State:            models.ProjectStateReady,
	}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}
	if len(mockRun.runCalls) != 1 {
		t.Errorf("runner should have been called once, got %d", len(mockRun.runCalls))
	}
}

// TestDiscoveriesHandler_TriggerDiscovery_MinSteps_* exercises the min_steps
// plumbing added alongside PR #176's agent-side --min-steps flag. The
// handler must:
//   - default min_steps to floor(60% * max_steps) when omitted
//   - forward an explicit 0 as "no floor"
//   - reject negative values and values greater than max_steps
// and the resolved MinSteps must reach the runner's RunOptions.

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_DefaultsTo60Percent(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// max_steps=50 and no min_steps → default = floor(50 * 0.6) = 30.
	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":50}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}
	if len(mockRun.runCalls) != 1 {
		t.Fatalf("runner should have been called once, got %d", len(mockRun.runCalls))
	}
	if got, want := mockRun.runCalls[0].MinSteps, 30; got != want {
		t.Errorf("RunOptions.MinSteps = %d, want %d (60%% of max_steps=50)", got, want)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_DefaultUsesMaxStepsDefault_WhenMaxOmitted(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Empty body — max_steps omitted. The handler treats zero as the
	// agent's own default of 100, so min_steps defaults to 60.
	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}
	if len(mockRun.runCalls) != 1 {
		t.Fatalf("runner should have been called once, got %d", len(mockRun.runCalls))
	}
	if got, want := mockRun.runCalls[0].MinSteps, 60; got != want {
		t.Errorf("RunOptions.MinSteps = %d, want %d (60%% of default max_steps=100)", got, want)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_ExplicitValueHonored(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":100,"min_steps":25}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}
	if got, want := mockRun.runCalls[0].MinSteps, 25; got != want {
		t.Errorf("RunOptions.MinSteps = %d, want %d (explicit value, NOT the 60%% default)", got, want)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_ExplicitZeroDisablesFloor(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Crucial: {"min_steps": 0} must be distinguishable from "min_steps
	// omitted" — the handler uses a *int pointer so the JSON decoder
	// preserves the explicit zero.
	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":100,"min_steps":0}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", w.Code)
	}
	if got := mockRun.runCalls[0].MinSteps; got != 0 {
		t.Errorf("RunOptions.MinSteps = %d, want 0 (user disabled the floor; NOT the 60%% default)", got)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_RejectsNegative(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":100,"min_steps":-5}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	if len(mockRun.runCalls) != 0 {
		t.Error("runner must not have been called for a rejected request")
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_RejectsExceedingMaxSteps(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":50,"min_steps":60}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (min_steps > max_steps)", w.Code)
	}
	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if !strings.Contains(resp.Error, "cannot exceed") {
		t.Errorf("error = %q, should explain that min_steps cannot exceed max_steps", resp.Error)
	}
	if len(mockRun.runCalls) != 0 {
		t.Error("runner must not have been called for a rejected request")
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_MinSteps_EqualToMaxStepsAccepted(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Boundary — the handler uses `>` not `>=`, so equality is accepted.
	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover",
		strings.NewReader(`{"max_steps":50,"min_steps":50}`))
	req.Header.Set("Content-Type", "application/json")
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (equality is allowed)", w.Code)
	}
	if got := mockRun.runCalls[0].MinSteps; got != 50 {
		t.Errorf("RunOptions.MinSteps = %d, want 50", got)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_ProjectNotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("POST", "/api/v1/projects/nonexistent/discover", nil)
	req.SetPathValue("id", "nonexistent")
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_StartRun_LookupErrorIsNotProjectNotFound(t *testing.T) {
	// A transient project-lookup failure must NOT surface as
	// ErrProjectNotFound — in-process callers (the enterprise scheduler)
	// treat that sentinel as a confirmed deletion and would wrongly
	// disable a valid schedule on a Mongo blip.
	projRepo := newMockProjectRepo()
	projRepo.getErr = errors.New("mongo down")
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: "p1"})
	if err == nil {
		t.Fatal("expected an error from a failed project lookup")
	}
	if errors.Is(err, discoverytrigger.ErrProjectNotFound) {
		t.Fatal("a lookup error must not be ErrProjectNotFound")
	}
}

func TestDiscoveriesHandler_StartRun_MissingProjectIsNotFound(t *testing.T) {
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), newMockProjectRepo(), newMockRunRepo(), nil, nil, nil, newMockRunner())
	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: "missing"})
	if !errors.Is(err, discoverytrigger.ErrProjectNotFound) {
		t.Fatalf("missing project err = %v, want ErrProjectNotFound", err)
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_AlreadyRunning_MockRepo(t *testing.T) {
	// Defensive: the "already running" short-circuit in TriggerDiscovery
	// only fires when `policy.GetChecker()` returns a NoopChecker. Other
	// tests in this package swap a stub via the global registry; if one
	// of those tests' cleanups hasn't run (e.g. under -count=N or with
	// parallel execution), this test would skip the short-circuit and
	// return 202 instead of 409. Pinning a Noop at the top keeps the
	// test self-contained.
	swapChecker(t, nil)

	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	// Add a running run for this project
	runRepo.addRun(&models.DiscoveryRun{
		ID:        "existing-run",
		ProjectID: p.ID,
		Status:    "running",
		Phase:     "exploration",
		StartedAt: time.Now(),
	})

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["status"] != "already_running" {
		t.Errorf("status = %v, want 'already_running'", data["status"])
	}
	if data["run_id"] != "existing-run" {
		t.Errorf("run_id = %v, want 'existing-run'", data["run_id"])
	}
}

func TestDiscoveriesHandler_StartRun_SkipIfRunning_EnforcedUnderAdvisoryChecker(t *testing.T) {
	// Model the enterprise runtime: a non-Noop, advisory checker whose
	// CheckStartDiscoveryRun returns success without enforcing per-project
	// concurrency. With SkipIfRunning, StartRun must still block a second
	// run via the repo-level overlap check (the scheduler's "skip" policy).
	swapChecker(t, &stubChecker{})

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)
	runRepo.addRun(&models.DiscoveryRun{
		ID: "existing-run", ProjectID: p.ID, Status: "running", Phase: "exploration", StartedAt: time.Now(),
	})

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: p.ID, SkipIfRunning: true})
	var already *discoverytrigger.AlreadyRunningError
	if !errors.As(err, &already) {
		t.Fatalf("err = %v, want *AlreadyRunningError under SkipIfRunning + advisory checker", err)
	}
	if already.RunID != "existing-run" {
		t.Fatalf("RunID = %q, want existing-run", already.RunID)
	}
}

// The overlap check must exclude the run id StartRun reserved a few lines
// earlier, in the QUERY rather than in a comparison afterwards.
//
// This is the shape of #491. Two documents satisfy the overlap predicate by
// the time the check runs — the run already in flight and the `pending` one
// just reserved — and the reader imposes no ordering over them. The handler
// used to ask the unqualified question and then drop the answer when it
// happened to be its own run (`running.ID != runID`), so whenever the read
// reached the newer document the guard reported an idle project and a second
// agent started. Both runs then went to completion on one project: ten
// insights, then nine more nine minutes later.
//
// The in-flight run is seeded an hour in the past so the reservation is
// unambiguously the newest document — the one the production read returned.
func TestDiscoveriesHandler_StartRun_ExcludesItsOwnReservationFromTheOverlapCheck(t *testing.T) {
	swapChecker(t, nil)

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)
	runRepo.addRun(&models.DiscoveryRun{
		ID: "in-flight", ProjectID: p.ID, Status: "running", Phase: "exploration",
		StartedAt: time.Now().Add(-time.Hour),
	})

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: p.ID})

	var already *discoverytrigger.AlreadyRunningError
	if !errors.As(err, &already) {
		t.Fatalf("err = %v, want *AlreadyRunningError — a run is in flight for this project", err)
	}
	if already.RunID != "in-flight" {
		t.Errorf("RunID = %q, want in-flight — the refusal must name the competing run, not the caller's own", already.RunID)
	}

	// The exclusion itself, because that is the fix: a handler that asked
	// the unqualified question and filtered afterwards would pass every
	// assertion above against a mock and still lose the race against Mongo.
	if len(runRepo.getOtherRunningExclusions) != 1 {
		t.Fatalf("overlap reads = %d, want exactly 1", len(runRepo.getOtherRunningExclusions))
	}
	if got := runRepo.getOtherRunningExclusions[0]; got == "" {
		t.Error("the overlap read excluded nothing; the reserved run id has to be excluded in the query")
	} else if _, ok := runRepo.runs[got]; !ok {
		t.Errorf("the overlap read excluded %q, which is not a run this handler reserved", got)
	} else if got == "in-flight" {
		t.Error("the overlap read excluded the competing run instead of the caller's own reservation")
	}

	// And the reservation does not outlive the refusal: left `pending` it is
	// neither terminal nor resumable, and it counts as active for the next
	// trigger — so one refused run would block the project.
	for id, run := range runRepo.runs {
		if id == "in-flight" {
			continue
		}
		if run.Status != "cancelled" {
			t.Errorf("reserved run %s left %q, want cancelled", id, run.Status)
		}
	}
}

// A reservation that cannot be released must not change the refusal.
//
// Releasing the run id is the tail end of a decision already made, so a
// failure there is logged and nothing more: the caller still has to be told
// which run is in the way, and no agent may start. Getting this wrong in
// either direction is worse than the leak it is reporting — a caller handed
// the cleanup's error instead of *AlreadyRunningError cannot tell a busy
// project from an outage, and one that fell through would start the second
// run this whole guard exists to prevent.
func TestDiscoveriesHandler_StartRun_RefusalStandsWhenTheReservationCannotBeReleased(t *testing.T) {
	swapChecker(t, nil)

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	runRepo.cancelErr = errors.New("mongo down")
	runner := newMockRunner()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, runner)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)
	runRepo.addRun(&models.DiscoveryRun{
		ID: "in-flight", ProjectID: p.ID, Status: "running", Phase: "exploration",
		StartedAt: time.Now().Add(-time.Hour),
	})

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: p.ID})

	var already *discoverytrigger.AlreadyRunningError
	if !errors.As(err, &already) {
		t.Fatalf("err = %v, want *AlreadyRunningError — a failed cleanup must not replace the refusal", err)
	}
	if already.RunID != "in-flight" {
		t.Errorf("RunID = %q, want in-flight", already.RunID)
	}
	if errors.Is(err, runRepo.cancelErr) {
		t.Error("the cleanup failure reached the caller; it is logged, not returned")
	}
	if len(runner.runCalls) != 0 {
		t.Errorf("the agent was spawned %d time(s) on a project with a run in flight", len(runner.runCalls))
	}
}

// The scheduler's "skip if running" must not become "run anyway" when the
// overlap read fails under an advisory checker.
//
// This is the caller #491 was reported from: an in-process trigger setting
// SkipIfRunning, on a deployment whose registered checker enforces no
// per-project concurrency of its own (the enterprise LicenseChecker returns
// success). The checker is not a backstop there, so the branch above
// — which decides whether to ask the repository at all — and this read
// together are the entire guarantee. Covered separately from the no-op case
// because they reach the same read down different paths, and a change that
// gated the fail-closed behaviour on isNoop would pass the other test.
func TestDiscoveriesHandler_StartRun_SkipIfRunning_FailsClosedUnderAdvisoryChecker(t *testing.T) {
	swapChecker(t, &stubChecker{})

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	runRepo.getRunningErr = errors.New("mongo down")
	runner := newMockRunner()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, runner)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: p.ID, SkipIfRunning: true})
	if err == nil {
		t.Fatal("err = nil, want a failure — a trigger that asked to be skipped must not run on an unanswerable check")
	}
	if !errors.Is(err, runRepo.getRunningErr) {
		t.Errorf("err = %v, should wrap the underlying read failure", err)
	}
	var already *discoverytrigger.AlreadyRunningError
	if errors.As(err, &already) {
		t.Error("a read failure was reported as *AlreadyRunningError; the caller cannot tell a refusal from an outage")
	}
	if len(runner.runCalls) != 0 {
		t.Errorf("the agent was spawned %d time(s) under an advisory checker that enforces nothing", len(runner.runCalls))
	}
	for id, run := range runRepo.runs {
		if run.Status != "cancelled" {
			t.Errorf("reserved run %s left %q, want cancelled", id, run.Status)
		}
	}
}

// A failed overlap read must stand the run down, not wave it through.
//
// Under the no-op checker this read is the only bound on per-project
// concurrency — nothing sits behind it — so "I could not tell" has to mean
// "do not start". The error used to be discarded into `running, _ :=`, which
// turned a transient Mongo failure into the same duplicate run #491 reports,
// at the cost of a full second LLM workload.
func TestDiscoveriesHandler_StartRun_FailsClosedWhenTheOverlapReadFails(t *testing.T) {
	swapChecker(t, nil)

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	runRepo.getRunningErr = errors.New("mongo down")
	runner := newMockRunner()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, runner)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	_, err := h.StartRun(context.Background(), discoverytrigger.Options{ProjectID: p.ID})
	if err == nil {
		t.Fatal("err = nil, want a failure — an unanswerable overlap check must not start a run")
	}
	if !strings.Contains(err.Error(), "failed to check for a competing run") {
		t.Errorf("err = %v, should say the overlap check could not be read", err)
	}
	if !errors.Is(err, runRepo.getRunningErr) {
		t.Errorf("err = %v, should wrap the underlying read failure", err)
	}
	if len(runner.runCalls) != 0 {
		t.Errorf("the agent was spawned %d time(s) despite the unanswerable check", len(runner.runCalls))
	}
	for id, run := range runRepo.runs {
		if run.Status != "cancelled" {
			t.Errorf("reserved run %s left %q, want cancelled", id, run.Status)
		}
	}
}

// A client that disconnects during the overlap read must not strand the run
// id the request reserved.
//
// This is the branch the request context cannot carry: net/http cancels that
// context the moment the client goes away, a cancelled context is itself how
// the overlap read fails, and the write that has to follow is the one
// releasing the reservation. Left `pending` it is neither terminal nor
// resumable and it counts as active for the next trigger, so it would block
// every run for the project until the API restarted — CleanupStaleRuns is a
// startup sweep, not a periodic one.
func TestDiscoveriesHandler_StartRun_ReleasesItsReservationWhenTheRequestIsCancelled(t *testing.T) {
	swapChecker(t, nil)

	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := h.StartRun(ctx, discoverytrigger.Options{ProjectID: p.ID}); err == nil {
		t.Fatal("err = nil, want a failure — the overlap check cannot be read on a cancelled request")
	}

	if len(runRepo.runs) == 0 {
		t.Fatal("no run was reserved, so this test is not exercising the cleanup it exists for")
	}
	for id, run := range runRepo.runs {
		if run.Status != "cancelled" {
			t.Errorf("reserved run %s left %q, want cancelled — the cleanup must not run on the request's own dead context", id, run.Status)
		}
	}
}

func TestDiscoveriesHandler_TriggerDiscovery_RunnerFails_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	mockRun.runErr = fmt.Errorf("binary not found")
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3", LLMConfigVersion: llmlayer.ConfigVersion}
	projRepo.Create(context.Background(), p)

	req := httptest.NewRequest("POST", "/api/v1/projects/"+p.ID+"/discover", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()

	h.TriggerDiscovery(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if !strings.Contains(resp.Error, "binary not found") {
		t.Errorf("error = %q, should contain runner error", resp.Error)
	}

	// Verify the run was marked as failed
	for _, run := range runRepo.runs {
		if run.Status != "failed" {
			t.Errorf("run status = %q, want 'failed'", run.Status)
		}
	}
}

func TestDiscoveriesHandler_GetRun_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	runRepo.addRun(&models.DiscoveryRun{
		ID:        "run-abc",
		ProjectID: "proj-1",
		Status:    "running",
		Phase:     "analysis",
		Progress:  60,
		StartedAt: time.Now(),
	})

	req := httptest.NewRequest("GET", "/api/v1/runs/run-abc", nil)
	req.SetPathValue("runId", "run-abc")
	w := httptest.NewRecorder()

	h.GetRun(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["id"] != "run-abc" {
		t.Errorf("id = %v, want 'run-abc'", data["id"])
	}
	if data["status"] != "running" {
		t.Errorf("status = %v, want 'running'", data["status"])
	}
}

func TestDiscoveriesHandler_GetRun_NotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("GET", "/api/v1/runs/nonexistent", nil)
	req.SetPathValue("runId", "nonexistent")
	w := httptest.NewRecorder()

	h.GetRun(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_CancelRun_Success_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	runRepo.addRun(&models.DiscoveryRun{
		ID:        "run-to-cancel",
		ProjectID: "proj-1",
		Status:    "running",
		Phase:     "exploration",
		StartedAt: time.Now(),
	})

	req := httptest.NewRequest("DELETE", "/api/v1/runs/run-to-cancel", nil)
	req.SetPathValue("runId", "run-to-cancel")
	w := httptest.NewRecorder()

	h.CancelRun(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	data := resp.Data.(map[string]interface{})
	if data["status"] != "cancelled" {
		t.Errorf("status = %v, want 'cancelled'", data["status"])
	}

	// Verify runner.Cancel was called
	if len(mockRun.canceled) != 1 {
		t.Fatalf("runner cancel should have been called once, got %d", len(mockRun.canceled))
	}
	if mockRun.canceled[0] != "run-to-cancel" {
		t.Errorf("canceled run = %q, want 'run-to-cancel'", mockRun.canceled[0])
	}

	// Verify run status was updated
	run := runRepo.runs["run-to-cancel"]
	if run.Status != "cancelled" {
		t.Errorf("run status = %q, want 'cancelled'", run.Status)
	}
}

func TestDiscoveriesHandler_CancelRun_NotFound_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	req := httptest.NewRequest("DELETE", "/api/v1/runs/nonexistent", nil)
	req.SetPathValue("runId", "nonexistent")
	w := httptest.NewRecorder()

	h.CancelRun(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestDiscoveriesHandler_CancelRun_NotActive_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, newMockRunner())

	// Add a completed run
	now := time.Now()
	runRepo.addRun(&models.DiscoveryRun{
		ID:          "run-done",
		ProjectID:   "proj-1",
		Status:      "completed",
		Phase:       "done",
		StartedAt:   now,
		CompletedAt: &now,
	})

	req := httptest.NewRequest("DELETE", "/api/v1/runs/run-done", nil)
	req.SetPathValue("runId", "run-done")
	w := httptest.NewRecorder()

	h.CancelRun(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}

	var resp APIResponse
	json.NewDecoder(w.Body).Decode(&resp)
	if !strings.Contains(resp.Error, "not active") {
		t.Errorf("error = %q, should contain 'not active'", resp.Error)
	}
}

func TestDiscoveriesHandler_CancelRun_PendingStatus_MockRepo(t *testing.T) {
	projRepo := newMockProjectRepo()
	discRepo := newMockDiscoveryRepo()
	runRepo := newMockRunRepo()
	mockRun := newMockRunner()
	h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun)

	// Pending runs should also be cancellable
	runRepo.addRun(&models.DiscoveryRun{
		ID:        "run-pending",
		ProjectID: "proj-1",
		Status:    "pending",
		Phase:     "starting",
		StartedAt: time.Now(),
	})

	req := httptest.NewRequest("DELETE", "/api/v1/runs/run-pending", nil)
	req.SetPathValue("runId", "run-pending")
	w := httptest.NewRecorder()

	h.CancelRun(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (pending runs are active)", w.Code)
	}
}

// CancelRun is documented as a hard kill, and whether it kills at all used to
// depend on the CASE of the id in the URL.
//
// ObjectIDFromHex accepts uppercase hex, so GetByID resolves "6AE2…" and the
// handler proceeds — but the runner keys containers by a run-id LABEL and the
// checkpoint collection keys run_id as a STRING, both holding the lowercase
// form oid.Hex() produces. An exact-match label filter then finds no
// container and DeleteByRun purges no rows, while the operator is answered
// 200 "cancelled". Resume and discard both canonicalize to run.ID for this
// reason; cancel did not.
//
// defaultRun is what makes this reproducible without a real Mongo: a key miss
// falls back to it, exactly as the real GetByID resolves an uppercase id and
// hands back a document whose _id is canonical.
func TestDiscoveriesHandler_CancelRun_UsesTheCanonicalRunID(t *testing.T) {
	const canonical = "6ae21946bb73e106493b573c"
	upper := strings.ToUpper(canonical)

	for _, tc := range []struct {
		name  string
		runID string
	}{
		{"canonical", canonical},
		{"uppercase", upper},
	} {
		t.Run(tc.name, func(t *testing.T) {
			projRepo := newMockProjectRepo()
			discRepo := newMockDiscoveryRepo()
			runRepo := newMockRunRepo()
			mockRun := newMockRunner()
			cps := &mockCheckpointRepo{prefixLen: 2}
			// Keyed canonically, as the agent writes it; the uppercase
			// request misses the map and resolves through defaultRun.
			runRepo.defaultRun = &models.DiscoveryRun{
				ID:        canonical,
				ProjectID: "proj-1",
				Status:    "running",
				Phase:     "exploration",
				StartedAt: time.Now(),
			}
			h := NewDiscoveriesHandler(discRepo, projRepo, runRepo, nil, nil, nil, mockRun).
				WithCheckpoints(cps)

			req := httptest.NewRequest("DELETE", "/api/v1/runs/"+tc.runID, nil)
			req.SetPathValue("runId", tc.runID)
			w := httptest.NewRecorder()

			h.CancelRun(w, req)

			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
			}
			// The hard kill: the runner must be asked for the id its
			// container label actually carries, or it stops nothing.
			if len(mockRun.canceled) != 1 {
				t.Fatalf("runner cancel called %d times, want 1", len(mockRun.canceled))
			}
			if mockRun.canceled[0] != canonical {
				t.Errorf("runner asked to cancel %q, want the canonical %q — an exact-match label filter finds no container, so the hard kill never fires",
					mockRun.canceled[0], canonical)
			}
			// The purge: DeleteByRun matches the string run_id field.
			if len(cps.deleted) != 1 {
				t.Fatalf("checkpoint purge called %d times, want 1", len(cps.deleted))
			}
			if cps.deleted[0] != canonical {
				t.Errorf("purged checkpoints of %q, want the canonical %q — otherwise the rows survive to the retention TTL and the boot sweep keeps the run's vector collection alive",
					cps.deleted[0], canonical)
			}
		})
	}
}

// A 200 with no `run` used to mean two different things: this project has no
// run, or the run query failed — the error was discarded. That was survivable
// while the dashboard ignored the empty case, and stopped being survivable
// the moment it started clearing its panel on it (it has to, or a discarded
// run's panel never goes away). A transient Mongo error would then wipe a
// LIVE run off the page, and a terminal panel is not polled, so Progress and
// Cancel would not come back when the database did.
func TestDiscoveriesHandler_GetStatus_RunQueryFailureIsNotReportedAsNoRun(t *testing.T) {
	projRepo := newMockProjectRepo()
	runRepo := newMockRunRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, runRepo, nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3"}
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	runRepo.getLatestErr = errors.New("mongo: connection refused")

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/status", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetStatus(w, req)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 — a failed run query must not read as an absent run; body = %s", w.Code, w.Body.String())
	}
}

// The other half: a project that genuinely has no run must still answer 200
// with no run, because that is the response the dashboard clears on.
func TestDiscoveriesHandler_GetStatus_NoRunsIsStillTwoHundred(t *testing.T) {
	projRepo := newMockProjectRepo()
	h := NewDiscoveriesHandler(newMockDiscoveryRepo(), projRepo, newMockRunRepo(), nil, nil, nil, newMockRunner())

	p := &models.Project{Name: "Test", Domain: "gaming", Category: "match3"}
	if err := projRepo.Create(context.Background(), p); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest("GET", "/api/v1/projects/"+p.ID+"/status", nil)
	req.SetPathValue("id", p.ID)
	w := httptest.NewRecorder()
	h.GetStatus(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
	}
}
