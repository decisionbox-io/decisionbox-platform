// Shared RBAC utilities used by both middleware (server) and components (client).

export const ROLE_HIERARCHY: Record<string, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  // owner (cloud top tier) outranks admin; treat it as admin-equivalent so an
  // owner-only session isn't hidden from member/admin pages by hasMinRole.
  owner: 3,
};

export function hasMinRole(userRoles: string[], minRole: string): boolean {
  const minLevel = ROLE_HIERARCHY[minRole] || 0;
  return userRoles.some((r) => (ROLE_HIERARCHY[r] || 0) >= minLevel);
}

// shouldBlockByRole decides whether the edge middleware should hard-redirect a
// request away from a role-gated page. The middleware only has the raw session
// roles (it can't call /api/v1/me per navigation), and a custom role resolves
// server-side to a built-in tier those raw roles don't name (advanced RBAC
// #321). So it blocks ONLY when it is certain the user is under-privileged —
// every role is a KNOWN built-in below the threshold. A custom (unknown) role
// might resolve to a sufficient tier, so we defer to the page's /me-based gate
// and the API's own enforcement rather than wrongly redirecting it.
export function shouldBlockByRole(userRoles: string[], minRole: string): boolean {
  if (hasMinRole(userRoles, minRole)) return false; // clearly sufficient
  if (userRoles.some((r) => !(r in ROLE_HIERARCHY))) return false; // unknown tier — let /me + API decide
  return true; // all known built-ins, none meets the minimum
}

// hasPermission gates on the RESOLVED permission set from GET /api/v1/me
// (advanced RBAC, #321). It does not short-circuit on the admin/owner role:
// the server resolves admin/owner to the full permission set (so /me already
// carries every permission), and if an org edits a built-in's grants to remove
// one, honoring the resolved set keeps the UI consistent with what the API
// enforces instead of showing controls the server would deny. `roles` is
// currently unused but kept in the signature for call-site symmetry with
// hasMinRole.
export function hasPermission(
  permissions: string[] | undefined,
  _roles: string[] | undefined,
  perm: string,
): boolean {
  return !!permissions && permissions.includes(perm);
}

// canPerform answers "may this principal do X" the way the API decides it.
// When the server enforces permissions (`permissions_enforced` on /me — a
// permission resolver is registered), the resolved permission set is the
// authority. Otherwise the API gates the action on a role tier, so the UI
// checks the same tier: `fallbackRole` is that tier. Mirrors the community
// lib/rbac.ts, which this overlay replaces.
export function canPerform(
  enforced: boolean,
  permissions: string[] | undefined,
  effectiveRoles: string[] | undefined,
  perm: string,
  fallbackRole: string,
): boolean {
  if (enforced) return hasPermission(permissions, effectiveRoles, perm);
  return hasMinRole(effectiveRoles ?? [], fallbackRole);
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return {};
    const payload = Buffer.from(parts[1], 'base64url').toString('utf-8');
    return JSON.parse(payload);
  } catch {
    return {};
  }
}

export function extractRolesFromToken(token: string, claimName = 'roles'): string[] {
  const claims = decodeJwtPayload(token);
  const value = claims[claimName];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return [value];
  return [];
}
