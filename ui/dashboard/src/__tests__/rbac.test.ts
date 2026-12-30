import { hasMinRole, hasPermission, shouldBlockByRole } from '@/lib/rbac';

describe('hasMinRole', () => {
  it('accepts a role at or above the minimum', () => {
    expect(hasMinRole(['admin'], 'member')).toBe(true);
    expect(hasMinRole(['member'], 'member')).toBe(true);
    expect(hasMinRole(['owner'], 'admin')).toBe(true);
  });
  it('rejects a role below the minimum', () => {
    expect(hasMinRole(['viewer'], 'member')).toBe(false);
  });
  it('ignores unknown custom roles (they carry no built-in level)', () => {
    expect(hasMinRole(['hr-analyst'], 'member')).toBe(false);
  });
});

describe('hasPermission', () => {
  it('gates purely on the resolved permission set (no admin short-circuit)', () => {
    expect(hasPermission(['project.edit'], ['admin'], 'project.edit')).toBe(true);
    expect(hasPermission(['project.view'], ['admin'], 'roles.manage')).toBe(false);
    expect(hasPermission(undefined, ['admin'], 'project.view')).toBe(false);
  });
});

describe('shouldBlockByRole (advanced RBAC #321)', () => {
  it('does not block a role that clearly meets the minimum', () => {
    expect(shouldBlockByRole(['admin'], 'member')).toBe(false);
    expect(shouldBlockByRole(['member'], 'member')).toBe(false);
  });
  it('blocks a known built-in that is clearly below the minimum', () => {
    expect(shouldBlockByRole(['viewer'], 'member')).toBe(true);
    expect(shouldBlockByRole(['viewer'], 'admin')).toBe(true);
  });
  it('blocks a caller with no roles at all', () => {
    expect(shouldBlockByRole([], 'member')).toBe(true);
  });
  it('does NOT block a custom role — it may resolve server-side to a sufficient tier', () => {
    // The edge middleware can't call /me; a custom "editor" might map to member.
    expect(shouldBlockByRole(['editor'], 'member')).toBe(false);
    // Even when mixed with a known-insufficient built-in, the unknown role wins
    // the benefit of the doubt (defer to /me + the API).
    expect(shouldBlockByRole(['viewer', 'hr-analyst'], 'admin')).toBe(false);
  });
});
