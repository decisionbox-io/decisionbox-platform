package auth

import "net/http"

// Permission names the community routes are gated on. A registered
// PermissionResolver grants these strings; RequirePermission checks them.
// Without a resolver, each route keeps the role tier it is registered with.
const (
	PermProjectView    = "project.view"
	PermProjectCreate  = "project.create"
	PermProjectEdit    = "project.edit"
	PermProjectDelete  = "project.delete"
	PermDiscoveryRun   = "discovery.run"
	PermPlaybookEdit   = "playbook.edit"
	PermAskQuery       = "ask.query"
	PermSettingsManage = "settings.manage"
	PermFeedbackGive   = "feedback.give"
)

// HasPermission reports whether the principal's resolved permissions include
// perm.
func (u *UserPrincipal) HasPermission(perm string) bool {
	if u == nil {
		return false
	}
	for _, p := range u.Permissions {
		if p == perm {
			return true
		}
	}
	return false
}

// RequirePermission returns HTTP middleware that gates a route on one
// permission.
//
// When a PermissionResolver is registered, the request is admitted only if the
// principal's resolved permissions include perm — the role tier plays no part,
// so a grant or a revocation made through the resolver takes effect on the
// route. When none is registered, it behaves exactly as RequireRole(fallbackRole),
// so a deployment without a resolver keeps the viewer/member/admin behaviour.
//
// It panics on an unknown fallbackRole, like RequireRole: the route table is
// built at startup, so that is a programmer error.
func RequirePermission(perm, fallbackRole string) func(http.Handler) http.Handler {
	byRole := RequireRole(fallbackRole)
	return func(next http.Handler) http.Handler {
		roleGated := byRole(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !HasPermissionResolver() {
				roleGated.ServeHTTP(w, r)
				return
			}
			user, ok := FromContext(r.Context())
			if !ok || user == nil {
				WriteJSONError(w, http.StatusUnauthorized, "unauthorized")
				return
			}
			if !Allows(user, perm, fallbackRole) {
				WriteJSONError(w, http.StatusForbidden, "insufficient permissions")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// Allows makes RequirePermission's decision for one principal: the permission
// when a PermissionResolver is registered, else the fallbackRole tier. It is
// for a handler that learns which permission applies only after reading the
// request. A nil principal, or an unknown fallbackRole, is refused.
func Allows(u *UserPrincipal, perm, fallbackRole string) bool {
	if u == nil {
		return false
	}
	if HasPermissionResolver() {
		return u.HasPermission(perm)
	}
	level, ok := roleHierarchy[fallbackRole]
	if !ok {
		return false
	}
	return hasMinRole(u.HierarchyRoles(), level)
}
