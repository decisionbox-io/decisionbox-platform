/**
 * @jest-environment jsdom
 */

/**
 * The business view's Settings (24 Dec 2026): for an admin, the full view's
 * admin pages beside a column of grouped links; for anyone else, the personal
 * page they had and nothing more. The pages are the full view's own, so what
 * is tested here is the frame: who gets it, what it lists, and that a page
 * rendered in it loses the full view's frame and keeps everything else.
 */

import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import SettingsFrame from '@/components/business/settings/SettingsFrame';
import Shell from '@/components/layout/AppShell';

let mockPath = '/b/settings';
let mockParams: { id?: string } = {};
jest.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useParams: () => mockParams,
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));

let mockCaps = { enabled: {} as Record<string, boolean>, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useCapabilities: () => ({ ...mockCaps, mode: 'onprem', upgradeUrl: '', contactUrl: '' }),
}));

const mockSelect = jest.fn();
const mockReload = jest.fn();
let mockProjectId = 'p1';
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: mockProjectId,
    project: { id: mockProjectId, name: 'Acme' },
    projects: [{ id: mockProjectId, name: 'Acme' }],
    projectsLoading: false,
    selectProject: mockSelect,
    reloadProjects: mockReload,
  }),
}));

let mockDark = false;
jest.mock('@/components/business/BusinessTheme', () => ({
  useBusinessTheme: () => ({ theme: mockDark ? 'dark' : 'light', dark: mockDark, setTheme: jest.fn() }),
}));

let mockRole = { loading: false, isAdmin: true };
jest.mock('@/lib/role', () => ({ useRole: () => mockRole }));

let mockRevoked: string[] = [];
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => !mockRevoked.includes(perm) }),
}));

// AppShell's own dependencies, which this file is not testing.
jest.mock('@/lib/api', () => ({ api: { getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme' }) } }));
jest.mock('@/lib/ingestion-api', () => ({ ingestionApi: { get: jest.fn().mockResolvedValue(null) } }));
jest.mock('@/components/common/SpotlightSearch', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LicenseBanner', () => ({ LicenseBanner: () => null }));

/** A full-view page: content inside the full view's Shell, with an action. */
function FullViewPage() {
  return (
    <Shell breadcrumb={[{ label: 'Governance' }]} actions={<button type="button">Add policy</button>}>
      <div data-testid="page-content">Policies</div>
    </Shell>
  );
}

function renderAt(path: string, page = <FullViewPage />) {
  mockPath = path;
  const parts = path.split('/').filter(Boolean);
  mockParams = parts[2] === 'projects' ? { id: parts[3] } : {};
  window.history.replaceState({}, '', path);
  // No MantineProvider: the app's is at the root and set its colour scheme
  // long before Settings opens, while a test's would set it after.
  return render(
    <div className="dbx-b">
      <SettingsFrame>{page}</SettingsFrame>
    </div>,
  );
}

beforeEach(() => {
  mockRole = { loading: false, isAdmin: true };
  mockRevoked = [];
  mockCaps = { enabled: { governance: true, 'audit-log': true, integrations: true, schedules: true, 'discovery-scope': true, 'knowledge-sources': true, 'usage-analytics': true }, loading: false };
  mockDark = false;
  mockProjectId = 'p1';
  mockSelect.mockClear();
  mockReload.mockClear();
});

describe('Settings for someone who is not an admin', () => {
  beforeEach(() => {
    mockRole = { loading: false, isAdmin: false };
  });

  it('is the personal page they had, with only Preferences in the column', () => {
    renderAt('/b/settings', <div data-testid="preferences">Appearance</div>);
    expect(screen.getByTestId('preferences')).toBeInTheDocument();
    const nav = screen.getByTestId('b-settings-nav');
    expect(nav.querySelectorAll('a')).toHaveLength(1);
    expect(within(nav).getByText('Preferences')).toBeInTheDocument();
    expect(screen.queryByTestId('b-project-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-settings-exit')).toHaveTextContent('Back to DecisionBox');
  });

  it('can open Preferences at its own address too', () => {
    renderAt('/b/settings/preferences', <div data-testid="preferences">Appearance</div>);
    expect(screen.getByTestId('preferences')).toBeInTheDocument();
    expect(screen.queryByTestId('b-settings-admins-only')).not.toBeInTheDocument();
  });

  it('never mounts an admin page', () => {
    renderAt('/b/settings/projects/p1/governance');
    expect(screen.queryByTestId('page-content')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-settings-admins-only')).toHaveTextContent('Only an admin');
  });
});

describe('the way back to DecisionBox', () => {
  beforeEach(() => sessionStorage.clear());

  it('returns to the page the reader left', () => {
    sessionStorage.setItem('dbx-b-before-settings', JSON.stringify({ url: '/b/threads/t1', projectId: 'p1' }));
    renderAt('/b/settings/projects/p1/governance');
    expect(screen.getByTestId('b-settings-exit')).toHaveAttribute('href', '/b/threads/t1');
  });

  it('returns to the Feed when the project was changed in Settings, or nothing was left', () => {
    sessionStorage.setItem('dbx-b-before-settings', JSON.stringify({ url: '/b/threads/t1', projectId: 'p0' }));
    const { unmount } = renderAt('/b/settings/roles');
    expect(screen.getByTestId('b-settings-exit')).toHaveAttribute('href', '/b');
    unmount();
    sessionStorage.clear();
    renderAt('/b/settings', <div />);
    expect(screen.getByTestId('b-settings-exit')).toHaveAttribute('href', '/b');
  });
});

describe('Settings for an admin', () => {
  it('lists the groups beside the personal page, Preferences current', () => {
    renderAt('/b/settings', <div data-testid="preferences">Appearance</div>);
    const nav = screen.getByTestId('b-settings-nav');
    for (const group of ['You', 'Project', 'Project activity', 'Organisation']) {
      expect(within(nav).getByText(group)).toBeInTheDocument();
    }
    expect(screen.getByTestId('b-settings-link-preferences')).toHaveAttribute('aria-current', 'page');
    // Its own address, which a phone needs: there /b/settings is the links.
    expect(screen.getByTestId('b-settings-link-preferences')).toHaveAttribute('href', '/b/settings/preferences');
    expect(screen.getByTestId('b-settings-link-governance')).toHaveAttribute('href', '/b/settings/projects/p1/governance');
    expect(screen.getByTestId('b-settings-link-roles')).toHaveAttribute('href', '/b/settings/roles');
    expect(screen.getByTestId('preferences')).toBeInTheDocument();
    // The project picker the sidebar had, since the project pages follow it.
    expect(within(screen.getByTestId('b-settings-rail')).getByTestId('b-project-card')).toHaveTextContent('Acme');
    expect(screen.getByTestId('b-settings-exit')).toHaveTextContent('Back to DecisionBox');
  });

  it('shows a full-view page without the full view around it', () => {
    renderAt('/b/settings/projects/p1/governance');
    expect(screen.getByTestId('page-content')).toBeInTheDocument();
    // The page's own action is kept; the full view's sidebar and top bar are not.
    expect(screen.getByRole('button', { name: 'Add policy' })).toBeInTheDocument();
    expect(screen.queryByText('Learning sessions')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-needs-full-view')).not.toBeInTheDocument();
    const head = screen.getByTestId('b-settings-head');
    expect(within(head).getByRole('heading', { level: 1 })).toHaveTextContent('Governance');
    expect(head).toHaveTextContent('Settings · Acme');
    expect(screen.getByTestId('b-settings-link-governance')).toHaveAttribute('aria-current', 'page');
  });

  it('keeps each entry’s own gates: a permission taken away hides it', () => {
    mockRevoked = ['roles.manage'];
    renderAt('/b/settings', <div />);
    expect(screen.queryByTestId('b-settings-link-project-access')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-settings-link-roles')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-settings-link-governance')).toBeInTheDocument();
  });

  it('sends a feature the licence does not include to its upgrade page, marked', () => {
    mockCaps = { enabled: { ...mockCaps.enabled, governance: false }, loading: false };
    renderAt('/b/settings', <div />);
    const link = screen.getByTestId('b-settings-link-governance');
    expect(link).toHaveAttribute('href', '/b/settings/projects/p1/features/governance');
    expect(within(link).getByLabelText('Not in your plan')).toBeInTheDocument();
  });

  it('puts a page under an entry back under it, with no second title', () => {
    renderAt('/b/settings/projects/p1/settings/web-tools');
    expect(screen.getByTestId('b-settings-link-settings')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('b-settings-up')).toHaveAttribute('href', '/b/settings/projects/p1/settings');
    expect(within(screen.getByTestId('b-settings-head')).queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('counts the playbook’s chat as the Playbook', () => {
    renderAt('/b/settings/projects/p1/ask');
    expect(screen.getByTestId('b-settings-link-playbook')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('b-settings-up')).toHaveTextContent('Playbook');
  });

  it('shows Preferences at its own address, current, with the way back on a phone', () => {
    renderAt('/b/settings/preferences', <div data-testid="preferences">Appearance</div>);
    expect(screen.getByTestId('b-settings-link-preferences')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('b-settings-back')).toHaveAttribute('href', '/b/settings');
    expect(screen.getByTestId('preferences')).toBeInTheDocument();
  });

  it('reads the project list again when a page closes, for a name changed there', () => {
    const { unmount } = renderAt('/b/settings/projects/p1/settings');
    expect(mockReload).not.toHaveBeenCalled();
    unmount();
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('opens the project a link names, so the sidebar and the page agree', () => {
    renderAt('/b/settings/projects/p2/audit');
    expect(mockSelect).toHaveBeenCalledWith('p2');
  });

  it('turns the pages dark with the view, and back when they close', () => {
    mockDark = true;
    const { unmount } = renderAt('/b/settings/projects/p1/governance');
    expect(document.documentElement).toHaveAttribute('data-mantine-color-scheme', 'dark');
    unmount();
    expect(document.documentElement).toHaveAttribute('data-mantine-color-scheme', 'light');
  });
});
