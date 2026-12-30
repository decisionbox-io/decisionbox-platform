/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ExecutiveSummaryPage from '@/app/projects/[id]/discoveries/[runId]/executive-summary/page';
import { execSummaryApi } from '@/lib/exec-summary-api';

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1', runId: 'r1' }),
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null, toString: () => '' }),
}));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: false }) }));
// Whether the reader's role may read executive summaries (execsummary.view).
let mockMayView = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ loading: false, can: (perm: string) => perm !== 'execsummary.view' || mockMayView }),
}));
// Keep the shell + heavy renderer out of the way.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/execsummary/Newspaper', () => ({
  __esModule: true,
  default: () => <div>newspaper</div>,
  LEAD_PAGE: 'lead',
}));
jest.mock('@/components/features/FeatureUpgrade', () => ({
  __esModule: true,
  default: ({ featureKey }: { featureKey: string }) => <div>upgrade:{featureKey}</div>,
}));
jest.mock('@/lib/api', () => ({ api: { getDiscoveryById: jest.fn().mockResolvedValue(null) } }));
jest.mock('@/lib/exec-summary-api', () => ({ execSummaryApi: { get: jest.fn(), versions: jest.fn() } }));

// Drive entitlement through the capability hook.
let mockFeat: { enabled: boolean; loading: boolean };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => mockFeat,
}));

const mGet = execSummaryApi.get as jest.Mock;
const mVersions = execSummaryApi.versions as jest.Mock;

function renderPage() {
  return render(
    <MantineProvider>
      <ExecutiveSummaryPage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockMayView = true;
  mVersions.mockResolvedValue([]);
});

describe('ExecutiveSummaryPage entitlement gate (#216)', () => {
  it('not entitled → renders the upgrade page and never fetches the summary', async () => {
    mockFeat = { enabled: false, loading: false };
    renderPage();
    expect(await screen.findByText('upgrade:executive-summary')).toBeInTheDocument();
    expect(mGet).not.toHaveBeenCalled();
  });

  it('entitled → fetches the summary (existing behaviour)', async () => {
    mockFeat = { enabled: true, loading: false };
    mGet.mockResolvedValue({
      data: { status: 'ready', issue: {}, lead: { sidebar: {} }, action: {}, about: {} },
      status: 200,
    });
    renderPage();
    await waitFor(() => expect(mGet).toHaveBeenCalledWith('r1', undefined));
    expect(screen.queryByText('upgrade:executive-summary')).not.toBeInTheDocument();
  });
});

describe('ExecutiveSummaryPage permission gate', () => {
  it('a role without execsummary.view sees a plain no-access state and nothing is fetched', async () => {
    mockFeat = { enabled: true, loading: false };
    mockMayView = false;
    renderPage();
    expect(await screen.findByTestId('exec-summary-no-access')).toHaveTextContent('cannot view executive summaries');
    expect(mGet).not.toHaveBeenCalled();
  });
});
