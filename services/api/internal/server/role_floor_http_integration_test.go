//go:build integration

package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	"github.com/decisionbox-io/decisionbox/libs/go-common/health"
	mongoSecrets "github.com/decisionbox-io/decisionbox/providers/secrets/mongodb"
	"github.com/decisionbox-io/decisionbox/services/api/database"
)

// Role floors are enforced by middleware in the route table, so no handler
// test can see them — and the floors are the whole complaint in #606: a
// viewer, which is what most business readers are, could not rate a finding or
// mark one read.
//
// NoAuthProvider makes every caller an admin, so it cannot exercise a viewer.
// This provider issues exactly one role, which is what the floors are about.
type fixedRoleProvider struct {
	sub   string
	roles []string
}

func (p *fixedRoleProvider) ValidateToken(context.Context, string) (*auth.UserPrincipal, error) {
	return p.principal(), nil
}

func (p *fixedRoleProvider) principal() *auth.UserPrincipal {
	if p.sub == "" {
		return nil
	}
	return &auth.UserPrincipal{Sub: p.sub, OrgID: "default", Roles: p.roles}
}

func (p *fixedRoleProvider) Middleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user := p.principal()
			if user == nil {
				// No principal at all — RequireRole answers 401.
				next.ServeHTTP(w, r)
				return
			}
			next.ServeHTTP(w, r.WithContext(auth.WithUser(r.Context(), user)))
		})
	}
}

func serverAs(t *testing.T, sub string, roles ...string) *httptest.Server {
	t.Helper()
	secretProvider, err := mongoSecrets.NewMongoProvider(integTestDB.Collection("secrets"), "test", "")
	if err != nil {
		t.Fatalf("secret provider: %v", err)
	}
	handler := NewWithRouteGroups(
		integTestDB,
		health.NewHandler(database.NewMongoHealthChecker(integTestDB)),
		secretProvider,
		&fixedRoleProvider{sub: sub, roles: roles},
		nil, // schemaCollectionDropper
		nil, // indexCanceller
		nil, // validationCanceller
		nil, // routeGroups
	)
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return srv
}

func do(t *testing.T, srv *httptest.Server, method, path, body string) int {
	t.Helper()
	var rdr *strings.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	} else {
		rdr = strings.NewReader("")
	}
	req, err := http.NewRequest(method, srv.URL+path, rdr)
	if err != nil {
		t.Fatalf("build %s %s: %v", method, path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	return resp.StatusCode
}

// The routes a reader reacting to a finding has to be able to call. Each one
// answered 403 to a viewer before #606.
func TestInteg_RoleFloors_ViewerCanReactToAFinding(t *testing.T) {
	srv := serverAs(t, "viewer-1", "viewer")

	cases := []struct {
		name, method, path, body string
	}{
		{
			"rate a finding",
			"POST", "/api/v1/discoveries/disc-floor/feedback",
			`{"project_id":"proj-floor","target_type":"insight","target_id":"i-1","rating":"like"}`,
		},
		{
			"withdraw my own rating",
			"DELETE", "/api/v1/discoveries/disc-floor/feedback",
			`{"target_type":"insight","target_id":"i-1"}`,
		},
		{
			"read the run's feedback",
			"GET", "/api/v1/discoveries/disc-floor/feedback", "",
		},
		{
			"mark a finding read",
			"POST", "/api/v1/projects/proj-floor/reads",
			`{"target_type":"insight","target_id":"i-1"}`,
		},
		{
			"mark a finding unread",
			"DELETE", "/api/v1/projects/proj-floor/reads",
			`{"target_type":"insight","target_id":"i-1"}`,
		},
		{
			"list what I have read",
			"GET", "/api/v1/projects/proj-floor/reads?target_type=insight", "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := do(t, srv, tc.method, tc.path, tc.body)
			if got == http.StatusForbidden {
				t.Fatalf("%s %s = 403 for a viewer — this is the route the issue is about", tc.method, tc.path)
			}
			if got != http.StatusOK {
				t.Errorf("%s %s = %d, want 200", tc.method, tc.path, got)
			}
		})
	}
}

// The admin half of the delete rule has to stay put: a reader may remove their
// OWN rating, and only an admin may remove anyone else's.
func TestInteg_RoleFloors_DeleteByIDStaysAdminOnly(t *testing.T) {
	for _, role := range []string{"viewer", "member"} {
		t.Run(role, func(t *testing.T) {
			srv := serverAs(t, role+"-1", role)
			got := do(t, srv, "DELETE", "/api/v1/feedback/68c0a1a1a1a1a1a1a1a1a1a1", "")
			if got != http.StatusForbidden {
				t.Errorf("DELETE /api/v1/feedback/{id} = %d for a %s, want 403 — only an admin may remove another reader's rating", got, role)
			}
		})
	}

	srv := serverAs(t, "admin-1", "admin")
	if got := do(t, srv, "DELETE", "/api/v1/feedback/68c0a1a1a1a1a1a1a1a1a1a1", ""); got == http.StatusForbidden {
		t.Error("DELETE /api/v1/feedback/{id} = 403 for an admin — the admin escape is gone")
	}
}

// The admin delete addresses a row by id, and the aggregate reads carry
// nobody else's row — so the lookup that supplies those ids has to exist, and
// has to be admin-only, because it names every reader and carries their text.
func TestInteg_RoleFloors_FeedbackRecordsAreAdminOnly(t *testing.T) {
	const path = "/api/v1/discoveries/disc-floor/feedback/records"

	for _, role := range []string{"viewer", "member"} {
		t.Run(role, func(t *testing.T) {
			srv := serverAs(t, role+"-1", role)
			if got := do(t, srv, "GET", path, ""); got != http.StatusForbidden {
				t.Errorf("GET %s = %d for a %s, want 403 — it exposes every reader's rating and comment", path, got, role)
			}
		})
	}

	// An admin clears the ROLE gate — which is what this test is about. The
	// answer here is 404 rather than 200 because no discovery is stored for
	// this run, and the handler fails closed when it cannot resolve the
	// project these rows belong to. The one thing it must not be is 403.
	srv := serverAs(t, "admin-1", "admin")
	if got := do(t, srv, "GET", path, ""); got == http.StatusForbidden {
		t.Errorf("GET %s = 403 for an admin — the role gate should admit them", path)
	} else if got != http.StatusNotFound {
		t.Errorf("GET %s = %d for an admin on a run with no stored discovery, want 404", path, got)
	}

	noPrincipal := serverAs(t, "")
	if got := do(t, noPrincipal, "GET", path, ""); got != http.StatusUnauthorized {
		t.Errorf("GET %s = %d with no principal, want 401", path, got)
	}
}

// A request with no principal is unauthenticated, not forbidden — and the
// per-reader routes must not write a row nobody owns.
func TestInteg_RoleFloors_NoPrincipalIsUnauthorized(t *testing.T) {
	srv := serverAs(t, "")

	cases := []struct{ method, path, body string }{
		{"POST", "/api/v1/discoveries/disc-floor/feedback", `{"target_type":"insight","target_id":"i-1","rating":"like"}`},
		{"DELETE", "/api/v1/discoveries/disc-floor/feedback", `{"target_type":"insight","target_id":"i-1"}`},
		{"GET", "/api/v1/discoveries/disc-floor/feedback", ""},
		{"POST", "/api/v1/projects/proj-floor/reads", `{"target_type":"insight","target_id":"i-1"}`},
	}
	for _, tc := range cases {
		got := do(t, srv, tc.method, tc.path, tc.body)
		if got != http.StatusUnauthorized {
			t.Errorf("%s %s = %d with no principal, want 401", tc.method, tc.path, got)
		}
	}
}
