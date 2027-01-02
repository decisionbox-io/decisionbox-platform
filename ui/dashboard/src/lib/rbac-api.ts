// Advanced RBAC (#321) admin API client. Mirrors the enterprise HTTP handler
// mounted at /api/rbac. Lives in the enterprise overlay — the role→permission
// matrix, custom-role management, seen-roles helper, and per-project access
// editor are enterprise-only. All calls use relative paths; the dashboard
// proxies /api/* to the API server, which wraps payloads in {data|error}.

// Role is a role definition + its permission grants for the current org.
export interface Role {
  org_id: string;
  name: string;
  builtin: boolean;
  description?: string;
  permissions: string[];
  updated_at?: string;
}

// PermissionInfo is one action in the permission catalog: the area it belongs
// to, its name and what it lets a role do. The roles screen renders from it.
export interface PermissionInfo {
  key: string;
  group: string;
  label: string;
  description: string;
  // Permissions this one is useless without (e.g. reports need data query).
  requires?: string[];
}

// PermissionCatalog is GET /api/rbac/permissions: the ordered catalog and each
// built-in role's default grants (what "Reset to defaults" restores).
export interface PermissionCatalog {
  permissions: string[];
  catalog: PermissionInfo[];
  defaults: Record<string, string[]>;
}

// SeenRole is a role string observed on a recent login (self-hosted helper).
export interface SeenRole {
  org_id: string;
  role: string;
  count: number;
  last_seen: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  // 204 No Content (delete) — nothing to parse.
  if (res.status === 204) {
    return undefined as unknown as T;
  }
  let json: { data?: unknown; error?: string } = {};
  try {
    json = await res.json();
  } catch {
    // fall through to the status check
  }
  if (!res.ok) {
    throw new Error(json.error || `request failed: ${res.status}`);
  }
  // The RBAC handler returns bare objects (not the {data} envelope), so prefer
  // the raw body and fall back to .data if a future wrapper is added.
  return (json as { data?: T }).data ?? (json as unknown as T);
}

export const rbacApi = {
  // The permission catalog (areas, names, descriptions) and the built-in
  // roles' default grants.
  getCatalog: () =>
    request<PermissionCatalog>('/api/rbac/permissions').then((r) => ({
      permissions: r.permissions ?? [],
      catalog: r.catalog ?? [],
      defaults: r.defaults ?? {},
    })),

  // All roles (built-in + custom) with their grants.
  listRoles: () => request<{ roles: Role[] }>('/api/rbac/roles').then((r) => r.roles),

  // Create a custom role.
  createRole: (body: { name: string; description?: string; permissions: string[] }) =>
    request<Role>('/api/rbac/roles', { method: 'POST', body: JSON.stringify(body) }),

  // Edit a role's grants (custom role, or a built-in's permission override).
  updateRole: (name: string, body: { description?: string; permissions: string[] }) =>
    request<Role>(`/api/rbac/roles/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  // Delete a custom role (built-ins are rejected server-side).
  deleteRole: (name: string) =>
    request<void>(`/api/rbac/roles/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // Role strings observed on recent logins (self-hosted registration helper).
  listSeenRoles: () =>
    request<{ seen_roles: SeenRole[] }>('/api/rbac/seen-roles').then((r) => r.seen_roles ?? []),

  // Read a project's allowed-roles ACL. Served by the RBAC API (roles.manage-
  // gated) rather than the community project GET, which is behind the project
  // ACL and would 404 for a manager not on a restricted project's ACL.
  getProjectAccess: (projectId: string) =>
    request<{ allowed_roles: string[] }>(
      `/api/rbac/projects/${encodeURIComponent(projectId)}/access`,
    ).then((r) => r.allowed_roles ?? []),

  // Write a project's allowed-roles ACL. An empty list re-opens the project.
  setProjectAccess: (projectId: string, allowedRoles: string[]) =>
    request<{ allowed_roles: string[] }>(
      `/api/rbac/projects/${encodeURIComponent(projectId)}/access`,
      { method: 'PUT', body: JSON.stringify({ allowed_roles: allowedRoles }) },
    ),
};
