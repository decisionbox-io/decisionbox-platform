'use client';

import { useSession } from 'next-auth/react';
import { ROLE_HIERARCHY, hasMinRole } from '@/lib/rbac';
import { usePermissions } from '@/components/PermissionProvider';

/**
 * Returns role-checking helpers based on the current session.
 *
 * With no NextAuth session it reads the roles from GET /api/v1/me: admin when
 * auth is disabled (the community NoAuth default), the person's real roles on
 * the cloud tenant's handoff sign-in.
 *
 * Advanced RBAC (#321): tier checks read the RESOLVED roles from GET
 * /api/v1/me (the PermissionProvider) rather than the raw session `roles`
 * claim. A custom role resolves server-side to a built-in-equivalent tier
 * (member/admin) that the session claim doesn't carry — reading the raw claim
 * would hide member-only controls from a custom-role user the API allows.
 */
export function useRole() {
  const { data: session, status } = useSession();
  const { effectiveRoles, resolved, loading: permsLoading } = usePermissions();

  // Session still loading — return loading state to avoid "Access denied" flash
  if (status === 'loading') {
    return { loading: true, roles: [] as string[], isAdmin: false, isMember: false, isViewer: false, hasRole: () => false };
  }

  // No NextAuth session. Two very different deployments look like this: auth
  // switched off (everyone is admin, the community default), and the managed
  // cloud tenant, where people sign in through the control-plane handoff and
  // carry a bearer cookie but no NextAuth session at all. Only /me can tell
  // them apart — it answers admin for the first and the person's real roles
  // for the second — so read it, and fall back to the community default only
  // when /me did not answer. Reading "no session" as admin unconditionally
  // showed every cloud member the admin-only pages (the API still refused
  // them, with errors instead of a clean "no access").
  if (status === 'unauthenticated' || !session) {
    if (permsLoading) {
      return { loading: true, roles: [] as string[], isAdmin: false, isMember: false, isViewer: false, hasRole: () => false };
    }
    const resolvedRoles = resolved && effectiveRoles && effectiveRoles.length ? effectiveRoles : ['admin'];
    return {
      loading: false,
      roles: resolvedRoles,
      isAdmin: hasMinRole(resolvedRoles, 'admin'),
      isMember: hasMinRole(resolvedRoles, 'member'),
      isViewer: hasMinRole(resolvedRoles, 'viewer'),
      hasRole: (role: string) => hasMinRole(resolvedRoles, role),
    };
  }

  // Use the RESOLVED effective tiers ONLY when GET /api/v1/me actually returned
  // (advanced RBAC #321). While it is loading, or if it FAILED, PermissionProvider
  // fails open to ['admin'] — reading that for an authenticated session would
  // classify a viewer/unknown role as admin (and callers that don't honour
  // `loading`, like AppShell, would flash admin-only controls). The verified
  // session JWT roles are always the safe baseline in those cases; the reached-
  // here path is only for an authenticated session (the no-auth case returns
  // above), so falling back to session roles never over-grants.
  const roles = resolved && effectiveRoles && effectiveRoles.length
    ? effectiveRoles
    : (session?.roles || []);

  return {
    // Stay "loading" until /me resolves, so a custom-role user isn't briefly
    // shown an "Access denied" state computed from the raw session roles.
    loading: permsLoading,
    roles,
    isAdmin: hasMinRole(roles, 'admin'),
    isMember: hasMinRole(roles, 'member'),
    isViewer: hasMinRole(roles, 'viewer'),
    hasRole: (role: string) => hasMinRole(roles, role),
  };
}

// Re-export for convenience
export { ROLE_HIERARCHY };
