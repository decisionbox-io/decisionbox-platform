/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react';
import { useRole } from '@/lib/role';

const mockSession: { data: unknown; status: string } = { data: null, status: 'authenticated' };
const mockPerms: { effectiveRoles: string[]; resolved: boolean; loading: boolean } = {
  effectiveRoles: [],
  resolved: false,
  loading: false,
};

jest.mock('next-auth/react', () => ({ useSession: () => mockSession }));
jest.mock('@/components/PermissionProvider', () => ({ usePermissions: () => mockPerms }));

describe('useRole (advanced RBAC #321)', () => {
  it('uses the genuine session roles — not the provider fail-open admin — while /me is loading', () => {
    // PermissionProvider fails OPEN to ['admin'] until /me resolves; useRole must
    // not read that, or a viewer would be briefly classified admin.
    mockSession.data = { roles: ['viewer'] };
    mockSession.status = 'authenticated';
    mockPerms.effectiveRoles = ['admin'];
    mockPerms.resolved = false;
    mockPerms.loading = true;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(false);
    expect(result.current.isViewer).toBe(true);
    expect(result.current.loading).toBe(true);
  });

  it('does NOT treat a failed /me (fail-open admin) as a resolved admin — uses session roles', () => {
    // AUTH enabled, session says viewer, but /me failed (403/transient) so the
    // provider fell open to ['admin'] with resolved=false. useRole must classify
    // by the verified session roles, not the fail-open admin.
    mockSession.data = { roles: ['viewer'] };
    mockSession.status = 'authenticated';
    mockPerms.effectiveRoles = ['admin'];
    mockPerms.resolved = false;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(false);
    expect(result.current.isViewer).toBe(true);
  });

  it('prefers the resolved effective tiers once /me has resolved (custom role → member)', () => {
    mockSession.data = { roles: ['editor'] };
    mockSession.status = 'authenticated';
    mockPerms.effectiveRoles = ['editor', 'member'];
    mockPerms.resolved = true;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isMember).toBe(true);
    expect(result.current.isAdmin).toBe(false);
  });

  it('treats an unauthenticated session as the community admin default when /me does not answer', () => {
    mockSession.data = null;
    mockSession.status = 'unauthenticated';
    mockPerms.effectiveRoles = [];
    mockPerms.resolved = false;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(true);
  });

  it('auth disabled: /me answers admin, so everyone is admin', () => {
    mockSession.data = null;
    mockSession.status = 'unauthenticated';
    mockPerms.effectiveRoles = ['admin'];
    mockPerms.resolved = true;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(true);
  });

  it('cloud handoff sign-in (no NextAuth session): a member is NOT admin', () => {
    // The cloud tenant signs people in through the control-plane handoff — a
    // bearer cookie, no NextAuth session. /me carries their real role.
    mockSession.data = null;
    mockSession.status = 'unauthenticated';
    mockPerms.effectiveRoles = ['member'];
    mockPerms.resolved = true;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(false);
    expect(result.current.isMember).toBe(true);
  });

  it('cloud handoff sign-in: DecisionBox staff (owner) count as admin', () => {
    mockSession.data = null;
    mockSession.status = 'unauthenticated';
    mockPerms.effectiveRoles = ['owner', 'admin'];
    mockPerms.resolved = true;
    mockPerms.loading = false;

    const { result } = renderHook(() => useRole());
    expect(result.current.isAdmin).toBe(true);
  });

  it('no session and /me still loading: loading, nothing granted yet', () => {
    mockSession.data = null;
    mockSession.status = 'unauthenticated';
    mockPerms.effectiveRoles = ['admin'];
    mockPerms.resolved = false;
    mockPerms.loading = true;

    const { result } = renderHook(() => useRole());
    expect(result.current.loading).toBe(true);
    expect(result.current.isAdmin).toBe(false);
  });
});
