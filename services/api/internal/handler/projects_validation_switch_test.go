package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// With VALIDATION_ENABLED=false the deployment sells no validation: a new
// project is stored with it off, turning it on is ignored, and every read
// reports it off, so no screen offers it.
func TestProjectsHandler_ValidationSwitchedOff(t *testing.T) {
	t.Setenv("VALIDATION_ENABLED", "false")
	repo := newMockProjectRepo()
	h := NewProjectsHandler(repo, nil)

	req := httptest.NewRequest("POST", "/api/v1/projects", strings.NewReader(`{"name":"P","domain":"gaming","category":"match3","validation_enabled":true}`))
	w := httptest.NewRecorder()
	h.Create(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want 201: %s", w.Code, w.Body.String())
	}
	var created *models.Project
	for _, p := range repo.projects {
		created = p
	}
	if created == nil || created.ValidationEnabled == nil || *created.ValidationEnabled {
		t.Fatalf("created project validation_enabled = %v, want stored false", created.ValidationEnabled)
	}

	req = httptest.NewRequest("PUT", "/api/v1/projects/"+created.ID, strings.NewReader(`{"validation_enabled":true}`))
	req.SetPathValue("id", created.ID)
	w = httptest.NewRecorder()
	h.Update(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("update status = %d, want 200: %s", w.Code, w.Body.String())
	}
	if got := validationIn(t, w); got != false {
		t.Errorf("update response validation_enabled = %v, want false", got)
	}
	stored, _ := repo.GetByID(context.Background(), created.ID)
	if stored.ValidationEnabled == nil || *stored.ValidationEnabled {
		t.Errorf("stored validation_enabled after update = %v, want false", stored.ValidationEnabled)
	}

	// A project stored before the switch (nil = on) reads as off.
	legacy := &models.Project{Name: "Old", Domain: "gaming", Category: "match3"}
	repo.Create(context.Background(), legacy)
	legacy.ValidationEnabled = nil
	req = httptest.NewRequest("GET", "/api/v1/projects/"+legacy.ID, nil)
	req.SetPathValue("id", legacy.ID)
	w = httptest.NewRecorder()
	h.Get(w, req)
	if got := validationIn(t, w); got != false {
		t.Errorf("get response validation_enabled = %v, want false", got)
	}
}

func validationIn(t *testing.T, w *httptest.ResponseRecorder) interface{} {
	t.Helper()
	var resp APIResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return resp.Data.(map[string]interface{})["validation_enabled"]
}
