package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func permissionGate(t *testing.T, perm, fallback string, user *UserPrincipal) int {
	t.Helper()
	h := RequirePermission(perm, fallback)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	if user != nil {
		req = req.WithContext(WithUser(req.Context(), user))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w.Code
}

// withResolver registers a resolver for the test and clears it afterwards.
// The resolver itself is never called here — RequirePermission reads the
// principal's already-resolved Permissions — only its presence matters.
func withResolver(t *testing.T) {
	t.Helper()
	RegisterPermissionResolver(resolverFunc(func(_ context.Context, p *UserPrincipal) ([]string, []string, error) {
		return p.Permissions, nil, nil
	}))
	t.Cleanup(func() { RegisterPermissionResolver(nil) })
}

func TestRequirePermission_NoResolver_FallsBackToTier(t *testing.T) {
	RegisterPermissionResolver(nil)

	cases := []struct {
		name     string
		roles    []string
		perms    []string
		fallback string
		want     int
	}{
		{"viewer below a member route", []string{"viewer"}, nil, "member", http.StatusForbidden},
		{"member at a member route", []string{"member"}, nil, "member", http.StatusOK},
		{"admin above a member route", []string{"admin"}, nil, "member", http.StatusOK},
		// Without a resolver a permission on the principal is not an authority:
		// whatever set it, the tier still decides.
		{"permission without the tier", []string{"viewer"}, []string{PermProjectEdit}, "member", http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := permissionGate(t, PermProjectEdit, tc.fallback, &UserPrincipal{Sub: "u", Roles: tc.roles, Permissions: tc.perms})
			if got != tc.want {
				t.Errorf("got %d, want %d", got, tc.want)
			}
		})
	}
}

func TestRequirePermission_WithResolver_PermissionDecides(t *testing.T) {
	withResolver(t)

	cases := []struct {
		name  string
		roles []string
		perms []string
		want  int
	}{
		{"viewer granted the permission", []string{"viewer"}, []string{PermProjectEdit}, http.StatusOK},
		{"admin without the permission", []string{"admin"}, []string{PermProjectView}, http.StatusForbidden},
		{"member whose permission was revoked", []string{"member"}, []string{PermProjectView, PermDiscoveryRun}, http.StatusForbidden},
		{"no permissions at all", []string{"member"}, nil, http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := permissionGate(t, PermProjectEdit, "member", &UserPrincipal{Sub: "u", Roles: tc.roles, Permissions: tc.perms})
			if got != tc.want {
				t.Errorf("got %d, want %d", got, tc.want)
			}
		})
	}
}

func TestRequirePermission_NoPrincipal_Unauthorized(t *testing.T) {
	t.Run("no resolver", func(t *testing.T) {
		RegisterPermissionResolver(nil)
		if got := permissionGate(t, PermProjectView, "viewer", nil); got != http.StatusUnauthorized {
			t.Errorf("got %d, want 401", got)
		}
	})
	t.Run("with resolver", func(t *testing.T) {
		withResolver(t)
		if got := permissionGate(t, PermProjectView, "viewer", nil); got != http.StatusUnauthorized {
			t.Errorf("got %d, want 401", got)
		}
	})
	t.Run("typed nil principal", func(t *testing.T) {
		withResolver(t)
		h := RequirePermission(PermProjectView, "viewer")(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		req := httptest.NewRequest(http.MethodGet, "/x", nil)
		req = req.WithContext(WithUser(req.Context(), nil))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("got %d, want 401", w.Code)
		}
	})
}

func TestRequirePermission_UnknownFallbackPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected a panic for an unknown fallback role")
		}
	}()
	RequirePermission(PermProjectView, "superuser")
}

func TestHasPermissionResolver(t *testing.T) {
	RegisterPermissionResolver(nil)
	if HasPermissionResolver() {
		t.Fatal("no resolver registered, got true")
	}
	withResolver(t)
	if !HasPermissionResolver() {
		t.Fatal("resolver registered, got false")
	}
}

func TestUserPrincipal_HasPermission(t *testing.T) {
	var nilUser *UserPrincipal
	if nilUser.HasPermission(PermProjectView) {
		t.Error("nil principal must hold no permission")
	}
	u := &UserPrincipal{Permissions: []string{PermProjectView, PermAskQuery}}
	if !u.HasPermission(PermAskQuery) {
		t.Error("granted permission not found")
	}
	if u.HasPermission(PermProjectEdit) {
		t.Error("ungranted permission reported as held")
	}
}

func TestAllows(t *testing.T) {
	member := &UserPrincipal{Sub: "u", Roles: []string{"member"}, Permissions: []string{PermProjectView}}

	RegisterPermissionResolver(nil)
	if !Allows(member, PermProjectEdit, "member") {
		t.Error("no resolver: member at a member fallback must be allowed")
	}
	if Allows(member, PermProjectEdit, "admin") {
		t.Error("no resolver: member below an admin fallback must be refused")
	}
	if Allows(member, PermProjectEdit, "superuser") {
		t.Error("no resolver: an unknown fallback role must be refused, not treated as the lowest tier")
	}
	if Allows(nil, PermProjectView, "viewer") {
		t.Error("a nil principal must be refused")
	}

	withResolver(t)
	if Allows(member, PermProjectEdit, "viewer") {
		t.Error("resolver: a missing permission must be refused whatever the tier")
	}
	if !Allows(member, PermProjectView, "admin") {
		t.Error("resolver: a held permission must be allowed whatever the tier")
	}
}
