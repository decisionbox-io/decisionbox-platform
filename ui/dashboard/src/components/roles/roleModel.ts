// Pure helpers behind the Roles & access screen. Everything the screen shows
// about an action comes from the server's catalog (GET /api/rbac/permissions),
// so these only group, compare and check — they name no permission except the
// one the server itself refuses to take away (see isLocked).

import { PermissionInfo, Role } from '@/lib/rbac-api';

export interface ActionGroup {
  group: string;
  items: PermissionInfo[];
}

// groupCatalog keeps the catalog's order: areas appear in the order their
// first action does, actions in catalog order within an area.
export function groupCatalog(catalog: PermissionInfo[]): ActionGroup[] {
  const out: ActionGroup[] = [];
  const byGroup = new Map<string, ActionGroup>();
  for (const p of catalog) {
    let g = byGroup.get(p.group);
    if (!g) {
      g = { group: p.group, items: [] };
      byGroup.set(p.group, g);
      out.push(g);
    }
    g.items.push(p);
  }
  return out;
}

// filterGroups narrows the groups to actions whose name, description, area or
// key contains the query (case-insensitive). Empty areas are dropped.
export function filterGroups(groups: ActionGroup[], query: string): ActionGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  return groups
    .map((g) => ({
      group: g.group,
      items: g.items.filter((p) =>
        [p.label, p.description, p.group, p.key].some((s) => s.toLowerCase().includes(q)),
      ),
    }))
    .filter((g) => g.items.length > 0);
}

export function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}

// changedCount is how many catalog actions differ between two grant sets.
export function changedCount(a: string[], b: string[], catalog: PermissionInfo[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  return catalog.filter((p) => sa.has(p.key) !== sb.has(p.key)).length;
}

// differsFromDefault reports whether a built-in role's grants are not its
// defaults. Custom roles have no default.
export function differsFromDefault(role: Role, grants: string[], defaults: Record<string, string[]>): boolean {
  const d = defaults[role.name];
  if (!role.builtin || !d) return false;
  return !sameSet(grants, d);
}

// isLocked mirrors the server's refusal to take "Manage roles" from admin or
// owner — without it nobody could ever change roles again.
export function isLocked(roleName: string, key: string): boolean {
  return key === 'roles.manage' && (roleName === 'admin' || roleName === 'owner');
}

// missingRequirements returns, for each held action, the actions it needs that
// the grant set lacks — e.g. reports without data query do nothing.
export function missingRequirements(grants: string[], catalog: PermissionInfo[]): Record<string, PermissionInfo[]> {
  const held = new Set(grants);
  const byKey = new Map(catalog.map((p) => [p.key, p]));
  const out: Record<string, PermissionInfo[]> = {};
  for (const p of catalog) {
    if (!held.has(p.key) || !p.requires) continue;
    const missing = p.requires
      .filter((k) => !held.has(k))
      .map((k) => byKey.get(k))
      .filter((x): x is PermissionInfo => !!x);
    if (missing.length > 0) out[p.key] = missing;
  }
  return out;
}
