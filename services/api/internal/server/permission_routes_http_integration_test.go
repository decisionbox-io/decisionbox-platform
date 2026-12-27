//go:build integration

package server

import (
	"context"
	"net/http"
	"testing"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
)

// permissionRoute is one route gated by RequirePermission, with the tier it
// had before the permission gate — the tier it must still enforce when no
// PermissionResolver is registered.
type permissionRoute struct {
	method, path, tier, perm string
}

// Every route the route table moved from a tier gate to a permission gate.
// Path parameters are placeholders: the gate runs before the handler, so a
// caller the gate admits gets the handler's 400/404, and only a refusal is 403.
var permissionRoutes = []permissionRoute{
	{"POST", "/api/v1/projects/p-1/providers/llm/models/live", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/llm/extended-models", "viewer", auth.PermProjectView},
	{"POST", "/api/v1/projects/p-1/providers/embedding/models/live", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/llm/config", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-index/status", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-index/runs", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-index/logs", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-index/cache-info", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-cache/tables", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-editor/tables", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/schema-editor/edits", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/prompts", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/discoveries", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/discoveries/latest", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/discoveries/2026-01-01", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/status", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/runs/r-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/runs/r-1/debug-logs", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/runs/r-1/steps", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/exploration-steps", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/analysis-steps", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/validation-results", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/recommendation-log", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/validation-jobs", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/discoveries/d-1/feedback", "viewer", auth.PermProjectView},
	{"POST", "/api/v1/projects/p-1/search", "viewer", auth.PermProjectView},
	{"POST", "/api/v1/search", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/search/history", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/insights", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/insights/i-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/recommendations", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/recommendations/r-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/lists", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/lists/l-1", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/bookmarks", "viewer", auth.PermProjectView},
	{"POST", "/api/v1/projects/p-1/reads", "viewer", auth.PermProjectView},
	{"DELETE", "/api/v1/projects/p-1/reads", "viewer", auth.PermProjectView},
	{"GET", "/api/v1/projects/p-1/reads", "viewer", auth.PermProjectView},

	{"POST", "/api/v1/projects/p-1/ask", "viewer", auth.PermAskQuery},
	{"GET", "/api/v1/projects/p-1/ask/sessions", "viewer", auth.PermAskQuery},
	{"GET", "/api/v1/projects/p-1/ask/sessions/s-1", "viewer", auth.PermAskQuery},
	{"PATCH", "/api/v1/projects/p-1/ask/sessions/s-1", "viewer", auth.PermAskQuery},
	{"DELETE", "/api/v1/projects/p-1/ask/sessions/s-1", "viewer", auth.PermAskQuery},

	{"POST", "/api/v1/discoveries/d-1/feedback", "viewer", auth.PermFeedbackGive},
	{"DELETE", "/api/v1/discoveries/d-1/feedback", "viewer", auth.PermFeedbackGive},

	{"POST", "/api/v1/projects", "member", auth.PermProjectCreate},

	{"PUT", "/api/v1/projects/p-1", "member", auth.PermProjectEdit},
	{"POST", "/api/v1/projects/p-1/schema-index/retry", "member", auth.PermProjectEdit},
	{"POST", "/api/v1/projects/p-1/schema-index/cancel", "member", auth.PermProjectEdit},
	{"POST", "/api/v1/projects/p-1/schema-index/invalidate-cache", "member", auth.PermProjectEdit},
	{"POST", "/api/v1/projects/p-1/reindex", "member", auth.PermProjectEdit},
	{"PUT", "/api/v1/projects/p-1/schema-editor/tables", "member", auth.PermProjectEdit},
	{"DELETE", "/api/v1/projects/p-1/schema-editor/tables", "member", auth.PermProjectEdit},
	{"PUT", "/api/v1/projects/p-1/prompts", "member", auth.PermPlaybookEdit},

	{"POST", "/api/v1/projects/p-1/discover", "member", auth.PermDiscoveryRun},
	{"POST", "/api/v1/runs/r-1/resume", "member", auth.PermDiscoveryRun},
	{"POST", "/api/v1/runs/r-1/pause", "member", auth.PermDiscoveryRun},
	{"POST", "/api/v1/discoveries/d-1/insights/i-1/validate", "member", auth.PermDiscoveryRun},
	{"POST", "/api/v1/discoveries/d-1/recommendations/r-1/validate", "member", auth.PermDiscoveryRun},
	{"POST", "/api/v1/validation-jobs/j-1/cancel", "member", auth.PermDiscoveryRun},

	{"DELETE", "/api/v1/projects/p-1", "admin", auth.PermProjectDelete},

	{"POST", "/api/v1/domain-packs/import", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/domain-packs", "admin", auth.PermSettingsManage},
	{"PUT", "/api/v1/domain-packs/no-such-pack", "admin", auth.PermSettingsManage},
	{"DELETE", "/api/v1/domain-packs/no-such-pack", "admin", auth.PermSettingsManage},
	{"PUT", "/api/v1/pricing", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/projects/p-1/test/warehouse", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/projects/p-1/warehouse/schemas", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/projects/p-1/test/llm", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/projects/p-1/test/embedding", "admin", auth.PermSettingsManage},
	{"POST", "/api/v1/projects/p-1/test/blurb-llm", "admin", auth.PermSettingsManage},
	{"PUT", "/api/v1/projects/p-1/secrets/k-1", "admin", auth.PermSettingsManage},
	{"GET", "/api/v1/projects/p-1/secrets", "admin", auth.PermSettingsManage},
}

var tierLevel = map[string]int{"viewer": 1, "member": 2, "admin": 3}

// With no resolver registered, moving a route to a permission gate must not
// move its floor: each role is refused exactly where it was refused before.
func TestInteg_PermissionRoutes_NoResolverKeepsEveryTier(t *testing.T) {
	auth.RegisterPermissionResolver(nil)

	for _, role := range []string{"viewer", "member", "admin"} {
		srv := serverAs(t, role+"-1", role)
		for _, rt := range permissionRoutes {
			t.Run(role+" "+rt.method+" "+rt.path, func(t *testing.T) {
				got := do(t, srv, rt.method, rt.path, "{}")
				wantRefused := tierLevel[role] < tierLevel[rt.tier]
				if wantRefused && got != http.StatusForbidden {
					t.Errorf("got %d, want 403 — a %s was refused this %s route before", got, role, rt.tier)
				}
				if !wantRefused && got == http.StatusForbidden {
					t.Errorf("got 403 — a %s was admitted to this %s route before", role, rt.tier)
				}
			})
		}
	}
}

// grantResolver grants each principal exactly the permissions listed for its
// first role, ignoring the tier — the shape a configurable resolver produces.
type grantResolver map[string][]string

func (g grantResolver) Resolve(_ context.Context, p *auth.UserPrincipal) ([]string, []string, error) {
	if len(p.Roles) == 0 {
		return nil, nil, nil
	}
	return g[p.Roles[0]], nil, nil
}

// With a resolver registered, each route is governed by its permission alone:
// a grant admits a role below the route's old tier, and a revocation refuses a
// role at or above it.
func TestInteg_PermissionRoutes_ResolverDecides(t *testing.T) {
	for _, rt := range permissionRoutes {
		t.Run(rt.method+" "+rt.path, func(t *testing.T) {
			auth.RegisterPermissionResolver(grantResolver{
				"viewer": {rt.perm},
				"admin":  {},
			})
			t.Cleanup(func() { auth.RegisterPermissionResolver(nil) })

			granted := serverAs(t, "viewer-1", "viewer")
			if got := do(t, granted, rt.method, rt.path, "{}"); got == http.StatusForbidden {
				t.Errorf("viewer granted %s: got 403, want admitted", rt.perm)
			}

			revoked := serverAs(t, "admin-1", "admin")
			if got := do(t, revoked, rt.method, rt.path, "{}"); got != http.StatusForbidden {
				t.Errorf("admin without %s: got %d, want 403", rt.perm, got)
			}
		})
	}
}
