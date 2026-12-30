/**
 * @jest-environment jsdom
 */

/**
 * The business view's navigation, the gate that keeps a business-mode reader
 * out of the full dashboard, and the switch that gets them in (#519).
 *
 * The denylist assertion is the one that matters as the product grows: it is
 * what keeps "no write, admin or configuration action is reachable in business
 * mode" true when somebody adds a destination.
 */

import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import BusinessNav from '@/components/business/BusinessNav';
import FindingsTabs from '@/components/business/findings/FindingsTabs';
import { NewChatAnchor } from '@/components/business/kit';
import Shell from '@/components/layout/AppShell';
import UserMenu from '@/components/layout/UserMenu';
import { ViewModeProvider } from '@/components/business/ViewModeProvider';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding } from '@/lib/business/finding';

let mockPath = '/b';
let mockParams: { id?: string } = {};
const mockReplace = jest.fn();
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useParams: () => mockParams,
  useRouter: () => ({ replace: mockReplace, push: (...args: unknown[]) => mockPush(...args) }),
}));

let mockCaps = { enabled: {} as Record<string, boolean>, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useCapabilities: () => ({ ...mockCaps, mode: 'onprem', upgradeUrl: '', contactUrl: '' }),
  useFeatureEnabled: (key: string) => ({
    enabled: Boolean(mockCaps.enabled[key]),
    loading: mockCaps.loading,
  }),
}));

let mockBusiness = businessValue([], []);
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => mockBusiness,
}));

// AppShell's own dependencies, which this file is not testing.
jest.mock('@/lib/api', () => ({
  api: { getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme' }) },
}));
jest.mock('@/lib/ingestion-api', () => ({ ingestionApi: { get: jest.fn().mockResolvedValue(null) } }));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: true }) }));
// Permissions the org has taken from this reader's role.
let mockRevoked: string[] = [];
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => !mockRevoked.includes(perm) }),
}));
jest.mock('@/components/common/SpotlightSearch', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LicenseBanner', () => ({ LicenseBanner: () => null }));

function finding(id: string, severity: BusinessFinding['severity']): BusinessFinding {
  return {
    id,
    kind: 'insight',
    headline: id,
    description: '',
    severity,
    actions: [],
    relatedInsightIds: [],
  };
}

function businessValue(insights: BusinessFinding[], recommendations: BusinessFinding[], complete = true) {
  const set = (items: BusinessFinding[]) =>
    followedBy(EMPTY_SET, items, { complete, consumed: items.length, unreadable: 0 });
  return {
    projectId: 'p1',
    project: null,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    selectProject: jest.fn(),
    reloadProjects: jest.fn(),
    insights: set(insights),
    recommendations: set(recommendations),
    findingsLoading: false,
    findingsError: null,
    loadMore: jest.fn(),
    reloadFindings: jest.fn(),
    threads: [],
    threadsError: null,
    reloadThreads: jest.fn(),
    me: null,
    identityResolved: true,
    signedIn: false,
  };
}

/** The identity /me answers with, which the real UserMenu fetches on mount. */
function stubMe(principal: Record<string, unknown> | null) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ data: principal }),
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  mockPath = '/b';
  mockParams = {};
  mockCaps = { enabled: {}, loading: false };
  mockBusiness = businessValue([], []);
  mockReplace.mockClear();
  // The full view's shell renders the real UserMenu, which asks /me.
  stubMe({ sub: 'alice', email: 'alice@acme.test', org_id: 'o1', roles: ['admin'] });
});

function renderNav() {
  return render(<BusinessNav pathname={mockPath} />);
}

/** Findings' tabs, where the summary and reports live (Can, 21 Dec). */
function renderTabs() {
  mockPath = '/b/insights';
  return render(<FindingsTabs />);
}

describe('the business view’s destinations', () => {
  it('is Feed, Chat, Findings and Lists, in Can’s order (21 and 22 Dec)', () => {
    mockCaps.enabled = { 'executive-summary': true };
    renderNav();
    const labels = screen
      .getAllByRole('link')
      .map((a) => a.textContent?.replace(/\d+\+?$/, '').trim());
    expect(labels).toEqual(['Feed', 'Chat', 'Findings', 'Lists']);
  });

  it('lists the latest conversations, the open one marked (Can, 22 Dec)', () => {
    mockBusiness = {
      ...businessValue([], []),
      threads: [
        { id: 's1', title: 'Which stores are hit hardest?', messages: [] },
        { id: 's2', title: '', messages: [{ question: 'Why did November dip?' }] },
      ],
    } as unknown as typeof mockBusiness;
    mockPath = '/b/threads/s2';
    renderNav();
    const rows = screen.getAllByTestId('b-nav-recent');
    expect(rows.map((r) => r.textContent)).toEqual(['Which stores are hit hardest?', 'Why did November dip?']);
    expect(rows[0]).toHaveAttribute('href', expect.stringContaining('/b/threads/s1'));
    expect(rows[1]).toHaveAttribute('aria-current', 'page');
    // The open conversation is marked there, not on Chat as well.
    expect(screen.getByTestId('b-nav-assistant')).not.toHaveStyle({ fontWeight: 600 });
    expect(screen.getByTestId('b-nav-recent-all')).toHaveAttribute('href', '/b/threads');
  });

  it('puts the insights, recommendations, summary and reports in Findings’ tabs', () => {
    mockCaps.enabled = { 'executive-summary': true };
    renderTabs();
    const labels = screen.getAllByRole('link').map((a) => a.textContent);
    expect(labels).toEqual(['Insights', 'Recommendations', 'Executive summary', 'Reports']);
    expect(screen.getByTestId('b-tab-insights')).toHaveAttribute('aria-current', 'page');
  });

  it('reaches no admin, configuration or write surface', () => {
    // The nav is data, and this is what keeps it honest when a destination is
    // added: anything that configures a project or administers a deployment
    // must stay in the full view.
    mockCaps.enabled = { 'executive-summary': true };
    renderNav();
    renderTabs();
    const hrefs = screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '');
    const forbidden = [
      'prompts',
      'domain-packs',
      'discovery-scope',
      'data-sources',
      'schema-editor',
      'settings/roles',
      'settings/license',
      'settings/diagnostics',
      'governance',
      'audit',
      'access',
      'schedules',
      'integrations',
      'finetuning',
      'features/',
      'projects/new',
      'sources',
      'generate',
      'ledger',
      'questions',
    ];
    for (const href of hrefs) {
      expect(href.startsWith('/b')).toBe(true);
      for (const segment of forbidden) {
        expect(href).not.toContain(segment);
      }
    }
  });

  describe('capability gating', () => {
    it('drops Summaries when the deployment does not have them', () => {
      mockCaps.enabled = {};
      renderTabs();
      // Absent from the tabs, not a broken page.
      expect(screen.queryByTestId('b-tab-summaries')).not.toBeInTheDocument();
    });

    it('shows Summaries when it does', () => {
      mockCaps.enabled = { 'executive-summary': true };
      renderTabs();
      expect(screen.getByTestId('b-tab-summaries')).toHaveAttribute('href', '/b/summaries');
    });

    it('keeps Reports either way', () => {
      // The capability says whether documents can still be PRODUCED. The
      // library of ones already written stays readable, and hiding it would
      // take away documents that still work.
      mockCaps.enabled = {};
      renderTabs();
      expect(screen.getByTestId('b-tab-reports')).toBeInTheDocument();
      mockCaps.enabled = { reports: true };
      renderTabs();
      expect(screen.getAllByTestId('b-tab-reports').length).toBeGreaterThan(0);
    });

    it('keeps Lists either way', () => {
      renderNav();
      expect(screen.getByTestId('b-nav-lists')).toBeInTheDocument();
    });
  });

  describe('permission gating', () => {
    afterEach(() => { mockRevoked = []; });

    it('drops Summaries for a role without execsummary.view', () => {
      mockCaps.enabled = { 'executive-summary': true };
      mockRevoked = ['execsummary.view'];
      renderTabs();
      expect(screen.queryByTestId('b-tab-summaries')).not.toBeInTheDocument();
    });

    it('drops Reports for a role without reports.generate or ask.data_query', () => {
      mockRevoked = ['reports.generate'];
      renderTabs();
      expect(screen.queryByTestId('b-tab-reports')).not.toBeInTheDocument();
      mockRevoked = ['ask.data_query'];
      renderTabs();
      expect(screen.queryByTestId('b-tab-reports')).not.toBeInTheDocument();
    });
  });

  describe('the badges', () => {
    it('counts the insights that need attention, not all of them', () => {
      mockBusiness = businessValue(
        [finding('a', 'critical'), finding('b', 'high'), finding('c', 'low'), finding('d', 'medium')],
        [],
      );
      renderNav();
      expect(within(screen.getByTestId('b-nav-findings')).getByText('2')).toBeInTheDocument();
    });

    it('says "+" while the count is only a floor', () => {
      // A first page that filled: at least this many need attention, and the
      // badge must not read as the project's total.
      mockBusiness = businessValue([finding('a', 'critical')], [], false);
      renderNav();
      expect(within(screen.getByTestId('b-nav-findings')).getByText('1+')).toBeInTheDocument();
    });

    it('carries no badge when nothing needs attention', () => {
      mockBusiness = businessValue([finding('a', 'low')], []);
      renderNav();
      expect(within(screen.getByTestId('b-nav-findings')).queryByText(/\d/)).not.toBeInTheDocument();
    });
  });
});

describe('the full view’s shell in business mode', () => {
  function renderShell(mode: 'business' | 'full') {
    return render(
      <MantineProvider>
        <ViewModeProvider mode={mode}>
          <Shell>
            <div data-testid="full-view-content">the dashboard</div>
          </Shell>
        </ViewModeProvider>
      </MantineProvider>,
    );
  }

  it('renders the dashboard as it always did in full mode', () => {
    renderShell('full');
    expect(screen.getByTestId('full-view-content')).toBeInTheDocument();
    expect(screen.queryByTestId('b-needs-full-view')).not.toBeInTheDocument();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('never renders the dashboard in business mode', () => {
    // Not hidden afterwards — never rendered. The mode is resolved on the
    // server and handed down, so this decision is already made during SSR.
    mockPath = '/projects/p1/discoveries/r1';
    renderShell('business');
    expect(screen.queryByTestId('full-view-content')).not.toBeInTheDocument();
  });

  it('explains a route the business view does not serve, and offers the way in', () => {
    mockPath = '/projects/p1/discoveries/r1';
    renderShell('business');
    expect(screen.getByTestId('b-needs-full-view')).toBeInTheDocument();
    const form = screen.getByTestId('b-full-view-switch').closest('form');
    expect(form).toHaveAttribute('action', '/view-mode');
    expect(form?.querySelector('input[name="mode"]')).toHaveValue('full');
    // The page they actually asked for, so one click lands them on it.
    expect(form?.querySelector('input[name="to"]')).toHaveValue('/projects/p1/discoveries/r1');
  });

  it('sends an admin page to its place in Settings, project and query with it', () => {
    mockPath = '/projects/p1/settings';
    renderShell('business');
    expect(mockReplace).toHaveBeenCalledWith('/b/settings/projects/p1/settings?p=p1');
    expect(screen.queryByTestId('full-view-content')).not.toBeInTheDocument();
  });

  it('sends a mirrored route to the business screen that answers it', () => {
    mockPath = '/projects/p1/insights';
    renderShell('business');
    // Carrying the project the path named — the cloud path has no
    // middleware to put it in the cookie's place.
    expect(mockReplace).toHaveBeenCalledWith('/b/insights?p=p1');
    expect(screen.queryByTestId('full-view-content')).not.toBeInTheDocument();
  });
});

describe('the switch into the business view', () => {
  it('is in the user menu, as a form post', async () => {
    mockParams = { id: '6a8f4e5c3ac07d0f268a2bc1' };
    render(<UserMenu />);
    const button = await screen.findByTestId('business-view-switch');
    const form = button.closest('form');
    expect(form).toHaveAttribute('action', '/view-mode');
    expect(form).toHaveAttribute('method', 'post');
    expect(form?.querySelector('input[name="mode"]')).toHaveValue('business');
    expect(form?.querySelector('input[name="to"]')).toHaveValue('/b');
    // Switching from a project page opens the business view on that project.
    expect(form?.querySelector('input[name="project"]')).toHaveValue('6a8f4e5c3ac07d0f268a2bc1');
  });

  it('carries no project when the route names none', async () => {
    mockParams = {};
    render(<UserMenu />);
    const form = (await screen.findByTestId('business-view-switch')).closest('form');
    expect(form?.querySelector('input[name="project"]')).toBeNull();
  });

  it('is offered to the anonymous principal a no-auth deployment returns', async () => {
    // There is no name to show and nothing to sign out of — but there is
    // still a reader who may want this view, and the preference is a cookie
    // that needs no identity to belong to.
    stubMe({ sub: 'anonymous', email: '', org_id: '', roles: [] });
    render(<UserMenu />);
    expect(await screen.findByTestId('business-view-switch')).toBeInTheDocument();
    expect(screen.queryByTitle('Sign out')).not.toBeInTheDocument();
  });
});

describe('starting another conversation', () => {
  it('mints its nonce when it is clicked, not when it is rendered', () => {
    // A reader sitting on a blank chat typing a draft does not re-render the
    // sidebar. A nonce from the first render would be the address they are
    // already on, so New chat would navigate nowhere and hand them back the
    // draft they wanted gone.
    mockPush.mockClear();
    render(<NewChatAnchor testId="new-chat">New chat</NewChatAnchor>);
    const link = screen.getByTestId('new-chat');
    link.click();
    link.click();
    expect(mockPush).toHaveBeenCalledTimes(2);
    const [[first], [second]] = mockPush.mock.calls as [string][];
    expect(first).toMatch(/^\/b\/threads\/new\?n=\d+$/);
    // Two clicks, two conversations — even inside the same millisecond the
    // reader is owed a different address than the one they are on.
    expect(second).toMatch(/^\/b\/threads\/new\?n=\d+$/);
  });

  it('is still a real link, for a middle click', () => {
    render(<NewChatAnchor testId="new-chat">New chat</NewChatAnchor>);
    expect(screen.getByTestId('new-chat')).toHaveAttribute('href', '/b/threads/new');
  });
});
