import { rbacApi, Role } from '@/lib/rbac-api';
import { hasPermission } from '@/lib/rbac';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

// The RBAC handler returns BARE objects (not the {data} envelope).
function mockBare<T>(body: T, status = 200) {
  mockFetch.mockResolvedValueOnce({ ok: true, status, json: async () => body });
}
function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({ ok: false, status, json: async () => ({ error }) });
}
function mockNoContent() {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => { throw new Error('no body'); } });
}

describe('rbacApi', () => {
  it('reads the permission catalog and the built-in defaults', async () => {
    const catalog = [
      { key: 'project.view', group: 'Projects', label: 'View projects', description: 'Open projects.' },
      { key: 'roles.manage', group: 'Administration', label: 'Manage roles', description: 'Change roles.' },
    ];
    mockBare({ permissions: ['project.view', 'roles.manage'], catalog, defaults: { viewer: ['project.view'] } });
    const got = await rbacApi.getCatalog();
    expect(got.permissions).toEqual(['project.view', 'roles.manage']);
    expect(got.catalog).toEqual(catalog);
    expect(got.defaults.viewer).toEqual(['project.view']);
    expect(mockFetch).toHaveBeenCalledWith('/api/rbac/permissions', expect.any(Object));
  });

  it('tolerates an older API without catalog or defaults', async () => {
    mockBare({ permissions: ['project.view'] });
    const got = await rbacApi.getCatalog();
    expect(got.catalog).toEqual([]);
    expect(got.defaults).toEqual({});
  });

  it('lists roles', async () => {
    const roles: Role[] = [
      { org_id: 'o', name: 'admin', builtin: true, permissions: ['roles.manage'] },
      { org_id: 'o', name: 'hr-analyst', builtin: false, permissions: ['project.view'] },
    ];
    mockBare({ roles });
    const got = await rbacApi.listRoles();
    expect(got).toHaveLength(2);
    expect(got[1].name).toBe('hr-analyst');
  });

  it('creates a custom role with a POST body', async () => {
    mockBare({ org_id: 'o', name: 'hr-analyst', builtin: false, permissions: ['project.view'] });
    await rbacApi.createRole({ name: 'hr-analyst', permissions: ['project.view'] });
    expect(mockFetch).toHaveBeenCalledWith('/api/rbac/roles', expect.objectContaining({ method: 'POST' }));
    const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({ name: 'hr-analyst', permissions: ['project.view'] });
  });

  it('deletes a role (204, no body)', async () => {
    mockNoContent();
    await expect(rbacApi.deleteRole('hr-analyst')).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenCalledWith('/api/rbac/roles/hr-analyst', expect.objectContaining({ method: 'DELETE' }));
  });

  it('reads project access', async () => {
    mockBare({ allowed_roles: ['hr-analyst'] });
    const roles = await rbacApi.getProjectAccess('p1');
    expect(roles).toEqual(['hr-analyst']);
    expect(mockFetch).toHaveBeenCalledWith('/api/rbac/projects/p1/access', expect.any(Object));
  });

  it('writes project access', async () => {
    mockBare({ allowed_roles: ['hr-analyst'] });
    const res = await rbacApi.setProjectAccess('p1', ['hr-analyst']);
    expect(res.allowed_roles).toEqual(['hr-analyst']);
    expect(mockFetch).toHaveBeenCalledWith('/api/rbac/projects/p1/access', expect.objectContaining({ method: 'PUT' }));
  });

  it('surfaces server errors', async () => {
    mockError(403, 'insufficient permissions');
    await expect(rbacApi.listRoles()).rejects.toThrow('insufficient permissions');
  });

  it('tolerates a missing seen_roles field', async () => {
    mockBare({});
    await expect(rbacApi.listSeenRoles()).resolves.toEqual([]);
  });
});

describe('hasPermission (overlay)', () => {
  it('gates purely on the resolved permission set (no admin short-circuit)', () => {
    // admin's /me resolves to the full set server-side, so it carries roles.manage.
    expect(hasPermission(['roles.manage'], ['admin'], 'roles.manage')).toBe(true);
    expect(hasPermission(['ask.query'], ['hr-analyst'], 'ask.query')).toBe(true);
    expect(hasPermission(['ask.query'], ['hr-analyst'], 'roles.manage')).toBe(false);
    // an admin whose /me omits the permission (edited built-in) is denied.
    expect(hasPermission(['project.view'], ['admin'], 'roles.manage')).toBe(false);
  });
});
