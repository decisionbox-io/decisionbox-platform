/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import Shell from '@/components/layout/AppShell';

// Mutable route + context mocks so one file can render root vs project nav and
// on-prem vs cloud independently.
let mockPath = '/projects/p1';
let mockParams: { id?: string } = { id: 'p1' };
const mockReplace = jest.fn();
jest.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useParams: () => mockParams,
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
}));
jest.mock('@/lib/api', () => ({
  api: { getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme', domain: 'gaming' }) },
}));
jest.mock('@/lib/ingestion-api', () => ({ ingestionApi: { get: jest.fn().mockResolvedValue(null) } }));

let mockIsAdmin = true;
jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: mockIsAdmin }) }));

let mockCan: (perm: string) => boolean = () => true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => mockCan(perm) }),
}));

let mockMode: 'cloud' | 'onprem' = 'onprem';
jest.mock('@/lib/capabilities', () => ({
  ...jest.requireActual('@/lib/capabilities'),
  deploymentMode: () => mockMode,
}));

jest.mock('@/components/common/SpotlightSearch', () => ({ __esModule: true, default: () => <div data-testid="spotlight" /> }));
jest.mock('@/components/layout/UserMenu', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LicenseBanner', () => ({ LicenseBanner: () => null }));

let mockCaps: { enabled: Record<string, boolean>; loading: boolean; mode: string; upgradeUrl: string; contactUrl: string };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useCapabilities: () => mockCaps,
}));

function hrefOf(label: string): string | null {
  const el = screen.getByText(label).closest('a');
  return el ? el.getAttribute('href') : null;
}

function renderShell() {
  return render(
    <MantineProvider>
      <Shell>
        <div>content</div>
      </Shell>
    </MantineProvider>,
  );
}

// Reset to the common defaults before each test.
beforeEach(() => {
  mockPath = '/projects/p1';
  mockParams = { id: 'p1' };
  mockIsAdmin = true;
  mockCan = () => true;
  mockMode = 'onprem';
  mockCaps = { loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: {} };
});

describe('AppShell feature nav (#216 — show all, never hide)', () => {
  it('shows gated feature nav items regardless of entitlement, routing non-entitled ones to the upgrade page', () => {
    mockCaps = {
      loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '',
      // Knowledge Sources entitled; Executive Summaries not.
      enabled: { 'knowledge-sources': true, 'executive-summary': false },
    };
    renderShell();

    expect(screen.getByText('Knowledge Sources')).toBeInTheDocument();
    expect(screen.getByText('Executive Summaries')).toBeInTheDocument();
    expect(hrefOf('Knowledge Sources')).toBe('/projects/p1/sources');
    expect(hrefOf('Executive Summaries')).toBe('/projects/p1/features/executive-summary');
  });

  it('links optimistically to the real route while capabilities are still loading', () => {
    mockCaps = { loading: true, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: {} };
    renderShell();
    expect(hrefOf('Executive Summaries')).toBe('/projects/p1/exec-summaries');
  });

  it('shows the clarifying-questions review link under Discover', () => {
    renderShell();
    expect(hrefOf('Questions')).toBe('/projects/p1/questions');
  });
});

describe('AppShell root nav (#337 — categories + cloud-hide)', () => {
  beforeEach(() => {
    mockPath = '/';
    mockParams = {};
  });

  it('groups the root nav into Workspace + Administration on the enterprise (self-hosted) build', () => {
    renderShell();
    expect(screen.getByText('Workspace')).toBeInTheDocument();
    expect(screen.getByText('Administration')).toBeInTheDocument();
    // Self-hosted shows all admin items.
    expect(screen.getByText('Projects')).toBeInTheDocument();
    expect(screen.getByText('Playbooks')).toBeInTheDocument();
    expect(screen.getByText('Roles & Access')).toBeInTheDocument();
    expect(screen.getByText('Fine-Tuning')).toBeInTheDocument();
    expect(screen.getByText('System & License')).toBeInTheDocument();
    expect(screen.getByText('Support / Diagnostics')).toBeInTheDocument();
  });

  it('hides System & License, Fine-Tuning and Support / Diagnostics on the cloud build (client build flag)', () => {
    mockMode = 'cloud';
    renderShell();
    expect(screen.queryByText('System & License')).not.toBeInTheDocument();
    expect(screen.queryByText('Fine-Tuning')).not.toBeInTheDocument();
    expect(screen.queryByText('Support / Diagnostics')).not.toBeInTheDocument();
    // Cloud tenants still manage roles and see the workspace.
    expect(screen.getByText('Roles & Access')).toBeInTheDocument();
    expect(screen.getByText('Projects')).toBeInTheDocument();
    expect(screen.getByText('Administration')).toBeInTheDocument();
  });

  it('also hides on cloud when only the runtime capability mode reports cloud', () => {
    mockMode = 'onprem';
    mockCaps = { loading: false, mode: 'cloud', upgradeUrl: '', contactUrl: '', enabled: {} };
    renderShell();
    expect(screen.queryByText('System & License')).not.toBeInTheDocument();
    expect(screen.queryByText('Fine-Tuning')).not.toBeInTheDocument();
    expect(screen.queryByText('Support / Diagnostics')).not.toBeInTheDocument();
  });

  it('never shows a non-admin the full view: only admins may use it, so the shell sends them to the business view', () => {
    // On-prem and on cloud alike: the role comes from /me, so this holds where
    // the tenant's own middleware decides nothing.
    for (const mode of ['onprem', 'cloud'] as const) {
      mockMode = mode;
      mockIsAdmin = false;
      mockCan = () => false;
      mockReplace.mockClear();
      const { unmount } = renderShell();
      expect(screen.queryByText('Workspace')).not.toBeInTheDocument();
      expect(screen.queryByText('Administration')).not.toBeInTheDocument();
      expect(screen.queryByText('content')).not.toBeInTheDocument();
      expect(mockReplace).toHaveBeenCalledWith(expect.stringMatching(/^\/b/));
      unmount();
    }
  });
});

describe('AppShell Usage entry (#539)', () => {
  beforeEach(() => {
    mockPath = '/';
    mockParams = {};
  });

  it('shows Usage under Administration for an admin, on cloud too', () => {
    mockMode = 'cloud';
    mockCaps = { loading: false, mode: 'cloud', upgradeUrl: '', contactUrl: '', enabled: { 'usage-analytics': true } };
    renderShell();
    expect(hrefOf('Usage')).toBe('/settings/usage');
  });

  it('hides Usage from a role without usage.view', () => {
    mockCan = (perm) => perm !== 'usage.view';
    mockCaps = { loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: { 'usage-analytics': true } };
    renderShell();
    expect(screen.queryByText('Usage')).not.toBeInTheDocument();
  });

  it('hides Usage when an operator switched it off — there is nothing to upgrade to', () => {
    mockCaps = { loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: { 'usage-analytics': false } };
    renderShell();
    expect(screen.queryByText('Usage')).not.toBeInTheDocument();
  });

  it('shows Usage while capabilities are still loading', () => {
    mockCaps = { loading: true, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: {} };
    renderShell();
    expect(hrefOf('Usage')).toBe('/settings/usage');
  });
});

describe('AppShell project nav (#337 — cleanup + Project Access retained)', () => {
  it('no longer shows the global Roles & Access / Support / System & License in the project nav', () => {
    renderShell();
    expect(screen.queryByText('Roles & Access')).not.toBeInTheDocument();
    expect(screen.queryByText('Support / Diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByText('System & License')).not.toBeInTheDocument();
  });

  it('keeps the project-scoped Project Access under Access & Governance', () => {
    renderShell();
    expect(screen.getByText('Access & Governance')).toBeInTheDocument();
    expect(screen.getByText('Project Access')).toBeInTheDocument();
    expect(hrefOf('Project Access')).toBe('/projects/p1/access');
  });

  it('renders the folded Configure / Access & Governance items', () => {
    // These are all plan-gated; entitle them so they link to their real routes
    // (unentitled they'd correctly link to the upgrade page — covered by #216).
    mockCaps = {
      loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '',
      enabled: { schedules: true, integrations: true, governance: true, 'audit-log': true },
    };
    renderShell();
    // Configure absorbs the old Enterprise operational items.
    expect(hrefOf('Learning schedule')).toBe('/projects/p1/schedules');
    expect(hrefOf('Integrations')).toBe('/projects/p1/integrations');
    // Access & Governance holds the compliance items.
    expect(hrefOf('Governance')).toBe('/projects/p1/governance');
    expect(hrefOf('Audit Log')).toBe('/projects/p1/audit');
  });

  it('hides Knowledge Sources, Reports and Executive Summaries from a role without their permission', () => {
    mockCan = (perm) => !['knowledge.upload', 'reports.generate', 'execsummary.view'].includes(perm);
    renderShell();
    expect(screen.queryByText('Knowledge Sources')).not.toBeInTheDocument();
    expect(screen.queryByText('Reports')).not.toBeInTheDocument();
    expect(screen.queryByText('Executive Summaries')).not.toBeInTheDocument();
    // Asking itself is not gated by any of the three.
    expect(screen.getByText('Assistant')).toBeInTheDocument();
  });
});

describe('AppShell spotlight search visibility (#337)', () => {
  it('shows the search on a project page', () => {
    renderShell();
    expect(screen.getByTestId('spotlight')).toBeInTheDocument();
  });

  it('hides the search on the root page', () => {
    mockPath = '/';
    mockParams = {};
    renderShell();
    expect(screen.queryByTestId('spotlight')).not.toBeInTheDocument();
  });
});

// The `wide` prop is this overlay's, not the community shell's, and the pages
// that pass it -- both insight lists and the discovery run page -- are
// community files this overlay does NOT replace. So the prop crosses from a
// community caller into this file, and nothing else in CI can see that it
// still arrives: `tsc` is satisfied while it is declared on `ShellProps`
// whether or not the frame reads it, `overlaydrift` compares the routes and
// components a replaced page reaches rather than the props it passes, and no
// other test renders the shell with it. Dropping it is silent, and the symptom
// is both main list pages rendering at the 960px cap on every enterprise
// deployment while looking right in community.
//
// It has already come close once: a `main` merge rewrote this file's signature
// (the business-mode gate split `Shell` into a gate plus `FullShell`), and the
// community side of that rewrite had no `wide` to carry over.
describe('AppShell content cap (the overlay-only `wide` prop)', () => {
  // Takes the props rather than an element so the file needs no React type
  // import (this suite relies on the automatic JSX runtime).
  function capWith(props: { wide?: boolean; fullWidth?: boolean }): string {
    const { container } = render(
      <MantineProvider>
        <Shell {...props}><div>content</div></Shell>
      </MantineProvider>,
    );
    const el = container.querySelector('main');
    if (!el) throw new Error('no <main> rendered');
    return (el as HTMLElement).style.maxWidth;
  }

  it('caps at the normal measure by default', () => {
    expect(capWith({})).toBe('var(--db-content-max-width)');
  });

  it('caps at the wide measure when a table page asks for it', () => {
    expect(capWith({ wide: true })).toBe('var(--db-content-max-width-wide)');
  });

  it('lets fullWidth win over wide', () => {
    expect(capWith({ fullWidth: true, wide: true })).toBe('100%');
  });
});
