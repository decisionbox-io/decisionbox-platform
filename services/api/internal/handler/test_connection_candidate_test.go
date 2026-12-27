package handler

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// fakeCandidateRepo records what was stored and deleted.
type fakeCandidateRepo struct {
	mu       sync.Mutex
	inserted []models.WarehouseCandidate
	deleted  []string
}

func (f *fakeCandidateRepo) Insert(_ context.Context, c *models.WarehouseCandidate) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inserted = append(f.inserted, *c)
	return nil
}

func (f *fakeCandidateRepo) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleted = append(f.deleted, id)
	return nil
}

// live reports whether id is stored and not yet deleted.
func (f *fakeCandidateRepo) live(id string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored := false
	for _, c := range f.inserted {
		stored = stored || c.ID == id
	}
	for _, d := range f.deleted {
		if d == id {
			return false
		}
	}
	return stored
}

const candidateBody = `{"warehouse": {"provider": "postgres", "datasets": ["public"], "config": {"host": "db.example.com", "auth_method": "password"}}, "credential": "typed-secret"}`

func serveWarehouse(t *testing.T, h *TestConnectionHandler, route, query, body string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var req *http.Request
	path := "/api/v1/projects/proj-1/" + route + query
	if body == "" {
		req = httptest.NewRequest("POST", path, nil)
	} else {
		req = httptest.NewRequest("POST", path, strings.NewReader(body))
	}
	req.SetPathValue("id", "proj-1")
	w := httptest.NewRecorder()
	if route == "warehouse/schemas" {
		h.ListWarehouseSchemas(w, req)
	} else {
		h.TestWarehouse(w, req)
	}
	var wrapped struct {
		Data map[string]any `json:"data"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &wrapped)
	return w, wrapped.Data
}

func TestTestWarehouse_CandidateIsStoredPassedAndDeleted(t *testing.T) {
	repo := &fakeCandidateRepo{}
	r := &runnerStub{}
	liveDuringRun := false
	r.onSync = func(opts runner.RunSyncOptions) {
		id := opts.Args[len(opts.Args)-1]
		liveDuringRun = repo.live(id)
	}
	h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(repo)

	w, _ := serveWarehouse(t, h, "test/warehouse", "?warehouse_id=wh_2", candidateBody)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	if len(repo.inserted) != 1 {
		t.Fatalf("inserted %d candidates, want 1", len(repo.inserted))
	}
	c := repo.inserted[0]
	if raw, err := hex.DecodeString(c.ID); err != nil || len(raw) != 16 {
		t.Errorf("id = %q, want 32 random hex characters", c.ID)
	}
	if c.ProjectID != "proj-1" || c.WarehouseID != "wh_2" {
		t.Errorf("project/warehouse = %q/%q, want proj-1/wh_2", c.ProjectID, c.WarehouseID)
	}
	if c.Warehouse.Provider != "postgres" || c.Warehouse.Config["host"] != "db.example.com" || !reflect.DeepEqual(c.Warehouse.Datasets, []string{"public"}) {
		t.Errorf("warehouse = %+v, want the body's", c.Warehouse)
	}
	if c.Credential != "typed-secret" {
		t.Errorf("credential = %q, want the typed one", c.Credential)
	}
	if got := c.ExpiresAt.Sub(c.CreatedAt); got != models.WarehouseCandidateTTL {
		t.Errorf("expires %v after creation, want %v", got, models.WarehouseCandidateTTL)
	}

	want := []string{"--test-connection", "warehouse", "--warehouse-id", "wh_2", "--candidate", c.ID}
	if !reflect.DeepEqual(r.calls[0].Args, want) {
		t.Errorf("args = %v, want %v", r.calls[0].Args, want)
	}
	if !liveDuringRun {
		t.Error("the candidate was not stored while the agent ran")
	}
	if !reflect.DeepEqual(repo.deleted, []string{c.ID}) {
		t.Errorf("deleted = %v, want the candidate deleted after the run", repo.deleted)
	}
}

func TestTestWarehouse_CandidateIsDeletedWhenTheAgentFails(t *testing.T) {
	repo := &fakeCandidateRepo{}
	r := &runnerStub{
		result:  &runner.RunSyncResult{Output: []byte(`{"success":false,"error":"warehouse health check failed: password authentication failed"}`)},
		syncErr: assertableError("agent exited 1"),
	}
	h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(repo)

	_, data := serveWarehouse(t, h, "test/warehouse", "", candidateBody)
	if data["success"] != false || !strings.Contains(data["error"].(string), "password authentication failed") {
		t.Fatalf("response = %v, want the agent's failure", data)
	}
	if len(repo.inserted) != 1 || !reflect.DeepEqual(repo.deleted, []string{repo.inserted[0].ID}) {
		t.Fatalf("inserted %d, deleted %v: want the candidate deleted after a failed run", len(repo.inserted), repo.deleted)
	}
}

func TestTestWarehouse_WithoutABodyRunsAsBefore(t *testing.T) {
	repo := &fakeCandidateRepo{}
	r := &runnerStub{}
	h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(repo)

	serveWarehouse(t, h, "test/warehouse", "", "")
	serveWarehouse(t, h, "test/warehouse", "?warehouse_id=wh_2", "")
	if want := []string{"--test-connection", "warehouse"}; !reflect.DeepEqual(r.calls[0].Args, want) {
		t.Errorf("args = %v, want %v", r.calls[0].Args, want)
	}
	if want := []string{"--test-connection", "warehouse", "--warehouse-id", "wh_2"}; !reflect.DeepEqual(r.calls[1].Args, want) {
		t.Errorf("args = %v, want %v", r.calls[1].Args, want)
	}
	if len(repo.inserted) != 0 || len(repo.deleted) != 0 {
		t.Errorf("a request with no body touched the candidate store: %v %v", repo.inserted, repo.deleted)
	}
}

func TestTestWarehouse_RefusesABadBody(t *testing.T) {
	for name, body := range map[string]string{
		"not json":         `{"warehouse":`,
		"no provider":      `{"warehouse": {"config": {"host": "db.example.com"}}, "credential": "x"}`,
		"credential alone": `{"credential": "x"}`,
	} {
		repo := &fakeCandidateRepo{}
		r := &runnerStub{}
		h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(repo)
		w, _ := serveWarehouse(t, h, "test/warehouse", "", body)
		if w.Code != http.StatusBadRequest || len(r.calls) != 0 || len(repo.inserted) != 0 {
			t.Errorf("%s: status %d, %d runs, %d stored; want 400 and nothing run", name, w.Code, len(r.calls), len(repo.inserted))
		}
	}
}

func TestListWarehouseSchemas_RunsTheAgentAndPassesTheResultOn(t *testing.T) {
	repo := &fakeCandidateRepo{}
	r := &runnerStub{result: &runner.RunSyncResult{Output: []byte(`{"success":true,"supported":true,"schemas":["public","sales"]}`)}}
	h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(repo)

	_, data := serveWarehouse(t, h, "warehouse/schemas", "", "")
	if want := []string{"--list-schemas"}; !reflect.DeepEqual(r.calls[0].Args, want) {
		t.Errorf("args = %v, want %v", r.calls[0].Args, want)
	}
	if data["success"] != true || data["supported"] != true || !reflect.DeepEqual(data["schemas"], []any{"public", "sales"}) {
		t.Errorf("response = %v", data)
	}

	serveWarehouse(t, h, "warehouse/schemas", "?warehouse_id=wh_2", candidateBody)
	id := repo.inserted[0].ID
	if want := []string{"--list-schemas", "--warehouse-id", "wh_2", "--candidate", id}; !reflect.DeepEqual(r.calls[1].Args, want) {
		t.Errorf("args = %v, want %v", r.calls[1].Args, want)
	}
	if !reflect.DeepEqual(repo.deleted, []string{id}) {
		t.Errorf("deleted = %v, want the candidate deleted", repo.deleted)
	}
}

func TestListWarehouseSchemas_AgentFailureIsAFailedResult(t *testing.T) {
	r := &runnerStub{result: &runner.RunSyncResult{Error: "exit status 1"}, syncErr: assertableError("agent exited 1")}
	h := NewTestConnectionHandler(&stubProjectRepo{project: testProjectForConnTest()}, r).WithCandidates(&fakeCandidateRepo{})

	w, data := serveWarehouse(t, h, "warehouse/schemas", "", "")
	if w.Code != http.StatusOK || data["success"] != false || data["error"] == "" {
		t.Fatalf("status %d, response %v: want success false with an error", w.Code, data)
	}
}
