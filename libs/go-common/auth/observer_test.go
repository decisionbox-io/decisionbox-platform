package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

type observerFunc func(context.Context, *UserPrincipal)

func (f observerFunc) ObservePrincipal(ctx context.Context, p *UserPrincipal) { f(ctx, p) }

func TestObservePrincipal(t *testing.T) {
	t.Cleanup(func() { RegisterPrincipalObserver(nil) })

	var seen []string
	RegisterPrincipalObserver(observerFunc(func(_ context.Context, p *UserPrincipal) {
		seen = append(seen, p.Sub+"|"+p.Email)
	}))

	ObservePrincipal(context.Background(), &UserPrincipal{Sub: "u1", Email: "a@example.com"})
	ObservePrincipal(context.Background(), &UserPrincipal{Sub: ""}) // no subject: nothing to learn
	ObservePrincipal(context.Background(), nil)

	if len(seen) != 1 || seen[0] != "u1|a@example.com" {
		t.Fatalf("observed %v, want [u1|a@example.com]", seen)
	}

	RegisterPrincipalObserver(nil)
	ObservePrincipal(context.Background(), &UserPrincipal{Sub: "u2"})
	if len(seen) != 1 {
		t.Fatalf("observed after clearing: %v", seen)
	}
}

func TestResolvePermissionsMiddlewareObservesPrincipal(t *testing.T) {
	t.Cleanup(func() {
		RegisterPrincipalObserver(nil)
		RegisterPermissionResolver(nil)
	})
	// A failing resolver must not stop the request being observed: who made it
	// does not depend on what their roles grant.
	RegisterPermissionResolver(resolverFunc(func(context.Context, *UserPrincipal) ([]string, []string, error) {
		return nil, nil, errors.New("resolver down")
	}))

	var seen []string
	RegisterPrincipalObserver(observerFunc(func(_ context.Context, p *UserPrincipal) {
		seen = append(seen, p.Sub)
	}))

	reached := 0
	h := ResolvePermissionsMiddleware()(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached++ }))

	req := httptest.NewRequest("GET", "/x", nil)
	h.ServeHTTP(httptest.NewRecorder(), req.WithContext(WithUser(req.Context(), &UserPrincipal{Sub: "u1"})))
	// Off the auth chain: no principal, nothing observed, request still served.
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/health", nil))

	if reached != 2 {
		t.Errorf("handler reached %d times, want 2", reached)
	}
	if len(seen) != 1 || seen[0] != "u1" {
		t.Errorf("observed %v, want [u1]", seen)
	}
}
