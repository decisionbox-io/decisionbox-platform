package handler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

type passThroughResolver struct{}

func (passThroughResolver) Resolve(_ context.Context, p *auth.UserPrincipal) ([]string, []string, error) {
	return p.Permissions, nil, nil
}

// The general project update must not be a way round the prompts route's
// playbook.edit gate: changing the prompts here needs the same permission;
// resending them unchanged, or changing anything else, does not.
func TestProjectUpdate_ChangingPromptsNeedsPlaybookEdit(t *testing.T) {
	auth.RegisterPermissionResolver(passThroughResolver{})
	t.Cleanup(func() { auth.RegisterPermissionResolver(nil) })

	put := func(h *ProjectsHandler, id, body string, perms ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPut, "/api/v1/projects/"+id, strings.NewReader(body))
		req.SetPathValue("id", id)
		req = req.WithContext(auth.WithUser(req.Context(), &auth.UserPrincipal{Sub: "u", Roles: []string{"member"}, Permissions: perms}))
		w := httptest.NewRecorder()
		h.Update(w, req)
		return w
	}
	seed := func(t *testing.T) (*ProjectsHandler, *mockProjectRepo, *models.Project) {
		h, repo := projectWeightsHandler(t)
		p := seedWeightedProject(t, repo, nil)
		p.Prompts = &models.ProjectPrompts{Exploration: "e", Recommendations: "r", BaseContext: "b"}
		repo.projects[p.ID] = p
		return h, repo, p
	}
	changed := `{"prompts":{"exploration":"changed","recommendations":"r","base_context":"b"}}`
	same := `{"name":"renamed","prompts":{"exploration":"e","recommendations":"r","base_context":"b"}}`

	t.Run("refused without playbook.edit", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, changed, auth.PermProjectEdit); w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body = %s", w.Code, w.Body.String())
		}
		if repo.projects[p.ID].Prompts.Exploration != "e" {
			t.Error("the prompts changed despite the refusal")
		}
	})
	t.Run("allowed with playbook.edit", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, changed, auth.PermProjectEdit, auth.PermPlaybookEdit); w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
		}
		if repo.projects[p.ID].Prompts.Exploration != "changed" {
			t.Error("the prompts did not change")
		}
	})
	t.Run("unchanged prompts resent with another edit need nothing more", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, same, auth.PermProjectEdit); w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
		}
		if repo.projects[p.ID].Name != "renamed" {
			t.Error("the rename did not persist")
		}
	})
}

// A single-warehouse project's datasource carries its own prompts. Saving the
// datasource settings (which do not send them) keeps them; changing them
// through this route needs playbook.edit.
func TestProjectUpdate_DatasourcePromptsAreThePlaybook(t *testing.T) {
	auth.RegisterPermissionResolver(passThroughResolver{})
	t.Cleanup(func() { auth.RegisterPermissionResolver(nil) })

	put := func(h *ProjectsHandler, id, body string, perms ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPut, "/api/v1/projects/"+id, strings.NewReader(body))
		req.SetPathValue("id", id)
		req = req.WithContext(auth.WithUser(req.Context(), &auth.UserPrincipal{Sub: "u", Roles: []string{"member"}, Permissions: perms}))
		w := httptest.NewRecorder()
		h.Update(w, req)
		return w
	}
	seed := func(t *testing.T) (*ProjectsHandler, *mockProjectRepo, *models.Project) {
		h, repo := projectWeightsHandler(t)
		p := seedWeightedProject(t, repo, nil)
		p.Warehouse.Prompts = &models.ProjectPrompts{Exploration: "ds", Recommendations: "r", BaseContext: "b"}
		repo.projects[p.ID] = p
		return h, repo, p
	}
	settingsOnly := `{"warehouse":{"provider":"bigquery","datasets":["d2"]}}`
	withPrompts := `{"warehouse":{"provider":"bigquery","datasets":["d1"],"prompts":{"exploration":"changed","recommendations":"r","base_context":"b"}}}`

	t.Run("saving datasource settings keeps its prompts", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, settingsOnly, auth.PermProjectEdit); w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
		}
		got := repo.projects[p.ID].Warehouse
		if got.Prompts == nil || got.Prompts.Exploration != "ds" || got.Datasets[0] != "d2" {
			t.Errorf("warehouse = %+v, want the new datasets and the old prompts", got)
		}
	})
	t.Run("changing them without playbook.edit is refused", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, withPrompts, auth.PermProjectEdit); w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body = %s", w.Code, w.Body.String())
		}
		if repo.projects[p.ID].Warehouse.Prompts.Exploration != "ds" {
			t.Error("the datasource prompts changed despite the refusal")
		}
	})
	t.Run("changing them with playbook.edit is allowed", func(t *testing.T) {
		h, repo, p := seed(t)
		if w := put(h, p.ID, withPrompts, auth.PermProjectEdit, auth.PermPlaybookEdit); w.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %s", w.Code, w.Body.String())
		}
		if repo.projects[p.ID].Warehouse.Prompts.Exploration != "changed" {
			t.Error("the datasource prompts did not change")
		}
	})
}
