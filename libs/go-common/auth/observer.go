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
	addedPrincipalObservers     []PrincipalObserver
)

// RegisterPrincipalObserver registers the observer of authenticated principals.
// The last registration wins; passing nil clears it.
func RegisterPrincipalObserver(o PrincipalObserver) {
	principalObserverMu.Lock()
	defer principalObserverMu.Unlock()
	registeredPrincipalObserver = o
}

// AddPrincipalObserver adds an observer beside the registered one, for a
// second plugin that needs to know who is signed in. Unlike
// RegisterPrincipalObserver it never replaces anything: every added observer
// hears every authenticated request. Nil is ignored.
func AddPrincipalObserver(o PrincipalObserver) {
	if o == nil {
		return
	}
	principalObserverMu.Lock()
	defer principalObserverMu.Unlock()
	addedPrincipalObservers = append(addedPrincipalObservers, o)
}

// ResetPrincipalObserversForTest clears the registered and added observers.
// Test-only.
func ResetPrincipalObserversForTest() {
	principalObserverMu.Lock()
	defer principalObserverMu.Unlock()
	registeredPrincipalObserver = nil
	addedPrincipalObservers = nil
}

// ObservePrincipal hands the principal to the registered observer and every
// added one. No-op when there are none or the principal carries no subject.
func ObservePrincipal(ctx context.Context, p *UserPrincipal) {
	if p == nil || p.Sub == "" {
		return
	}
	principalObserverMu.RLock()
	o := registeredPrincipalObserver
	added := addedPrincipalObservers
	principalObserverMu.RUnlock()
	if o != nil {
		o.ObservePrincipal(ctx, p)
	}
	for _, a := range added {
		a.ObservePrincipal(ctx, p)
	}
}
