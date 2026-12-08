package auth

import (
	"context"
	"sync"
)

// PrincipalObserver is told who is behind each authenticated request, so a
// plugin can keep a directory of the people using the deployment — a login id
// with the email it signs in with — including people who never open a page
// that reports it itself: a mobile app, a script, an API client.
//
// ObservePrincipal runs on the request path of every authenticated request. It
// must return at once (do any slow work in the background) and must not modify
// the principal. The community platform registers none.
type PrincipalObserver interface {
	ObservePrincipal(ctx context.Context, p *UserPrincipal)
}

var (
	principalObserverMu         sync.RWMutex
	registeredPrincipalObserver PrincipalObserver
)

// RegisterPrincipalObserver registers the observer of authenticated principals.
// The last registration wins; passing nil clears it.
func RegisterPrincipalObserver(o PrincipalObserver) {
	principalObserverMu.Lock()
	defer principalObserverMu.Unlock()
	registeredPrincipalObserver = o
}

// ObservePrincipal hands the principal to the registered observer. No-op when
// none is registered or the principal carries no subject.
func ObservePrincipal(ctx context.Context, p *UserPrincipal) {
	if p == nil || p.Sub == "" {
		return
	}
	principalObserverMu.RLock()
	o := registeredPrincipalObserver
	principalObserverMu.RUnlock()
	if o == nil {
		return
	}
	o.ObservePrincipal(ctx, p)
}
