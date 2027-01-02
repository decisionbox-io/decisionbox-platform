/**
 * @jest-environment jsdom
 */
// "Stay in the full dashboard", then go to another page: the chooser must not
// come back. The answer is recorded without a reload, so only the page that
// asked knew about it, and the next page's shell asked again until a refresh.
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import Shell from '@/components/layout/AppShell';
import { ViewModeProvider } from '@/components/business/ViewModeProvider';

let mockPath = '/';
jest.mock('next/navigation', () => ({
  usePathname: () => mockPath,
  useParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('@/lib/api', () => ({ api: { getProject: jest.fn().mockResolvedValue(null) } }));
jest.mock('@/lib/ingestion-api', () => ({ ingestionApi: { get: jest.fn().mockResolvedValue(null) } }));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: true }) }));
jest.mock('@/components/PermissionProvider', () => ({ usePermissions: () => ({ can: () => true }) }));
jest.mock('@/components/common/SpotlightSearch', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/layout/UserMenu', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LicenseBanner', () => ({ LicenseBanner: () => null }));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useCapabilities: () => ({ loading: false, mode: 'onprem', upgradeUrl: '', contactUrl: '', enabled: {} }),
}));

const QUESTION = 'How would you like to use DecisionBox?';

function App({ page }: { page: string }) {
  // Each page renders its own shell, as the real pages do; the provider is
  // the root layout's and survives client-side navigation.
  return (
    <MantineProvider>
      <ViewModeProvider mode="full" chosen={false}>
        <Shell key={page}>
          <div>{page}</div>
        </Shell>
      </ViewModeProvider>
    </MantineProvider>
  );
}

beforeEach(() => {
  mockPath = '/';
  global.fetch = jest.fn().mockResolvedValue({ ok: true, type: 'basic', status: 200 }) as unknown as typeof fetch;
});

it('does not ask again on the next page after "stay in the full dashboard"', async () => {
  const { rerender } = render(<App page="projects" />);
  expect(screen.getByText(QUESTION)).toBeInTheDocument();

  fireEvent.click(screen.getByText('Stay in the full dashboard'));
  await waitFor(() => expect(screen.queryByText(QUESTION)).not.toBeInTheDocument());

  mockPath = '/domain-packs';
  await act(async () => {
    rerender(<App page="playbooks" />);
  });
  expect(screen.getByText('playbooks')).toBeInTheDocument();
  expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
});

it('still asks a reader who has not answered, on every page until they do', async () => {
  const { rerender } = render(<App page="projects" />);
  expect(screen.getByText(QUESTION)).toBeInTheDocument();
  mockPath = '/domain-packs';
  await act(async () => {
    rerender(<App page="playbooks" />);
  });
  expect(screen.getByText(QUESTION)).toBeInTheDocument();
});
