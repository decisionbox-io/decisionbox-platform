/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import LicensePage from '@/app/settings/license/page';

// Grant admin so every tab renders; the System tab is non-admin but we
// also want to confirm it sits alongside the admin-only tabs.
jest.mock('@/lib/role', () => ({
  useRole: () => ({ isAdmin: true, loading: false }),
}));

// AppShell pulls in the whole layout chrome (nav, spotlight, license
// banner) — stub it to just render the page body.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// License status: a minimal active report with no claims keeps the
// Overview panel trivial — this test exercises the System tab.
jest.mock('@/lib/license-api', () => ({
  licenseApi: {
    get: jest.fn().mockResolvedValue({
      status: 'active',
      claims: null,
      days_until_expiry: 100,
      days_until_grace_end: 0,
    }),
    publicKeys: jest.fn().mockResolvedValue({ keys: [] }),
    install: jest.fn(),
  },
  statusColor: () => 'green',
  statusLabel: () => 'Active',
}));

// System inventory: the API reports its own component + the two
// separate-image workers via the heartbeat source.
const getSystemInfo = jest.fn().mockResolvedValue({
  components: [
    { name: 'API', kind: 'service', version: '0.11.0' },
    { name: 'Fine-tuning worker', kind: 'service', version: 'finetuning-worker:0.11.0', note: 'separate-image worker; self-reports version + last-seen heartbeat; last seen 2026-06-02T10:00:00Z (job abc123)' },
    { name: 'Knowledge sources worker', kind: 'service', version: '0.11.0', note: 'separate-image worker; self-reports version + last-seen heartbeat; last seen 2026-06-02T10:00:00Z' },
    { name: 'Agentic Ask', kind: 'worker', runs_in: 'API', version: '0.11.0', note: 'runs in-process inside the API service; shares its image version' },
  ],
});
jest.mock('@/lib/api', () => ({
  api: { getSystemInfo: () => getSystemInfo() },
}));

function renderPage() {
  return render(
    <MantineProvider>
      <LicensePage />
    </MantineProvider>,
  );
}

describe('System & License page — System tab', () => {
  it('renders the System tab and its component inventory', async () => {
    renderPage();

    // The System tab is present (alongside Overview) for all roles.
    const systemTab = await screen.findByRole('tab', { name: 'System' });
    expect(systemTab).toBeInTheDocument();

    // Inactive Mantine panels aren't mounted until selected — activate it.
    fireEvent.click(systemTab);

    // Both separate-image workers and the in-process plugin render,
    // plus the dashboard self-component prepended by withDashboardSelf.
    await waitFor(() => {
      expect(screen.getByText('Fine-tuning worker')).toBeInTheDocument();
    });
    expect(screen.getByText('Knowledge sources worker')).toBeInTheDocument();
    expect(screen.getByText('Agentic Ask')).toBeInTheDocument();
    // withDashboardSelf prepends the dashboard's own build.
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
    // The API's own component renders too — getAllByText because the
    // in-process plugin card also shows a "Runs in: API" field.
    expect(screen.getAllByText('API').length).toBeGreaterThanOrEqual(1);
    // The worker heartbeat note (last-seen) is surfaced.
    expect(screen.getByText(/last seen 2026-06-02T10:00:00Z \(job abc123\)/)).toBeInTheDocument();
  });

  it('groups the inventory into Services and Workers', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: 'System' }));

    await waitFor(() => {
      expect(screen.getByText('Services')).toBeInTheDocument();
    });
    // The in-process plugin is a worker (rides the API image).
    expect(screen.getByText('Workers')).toBeInTheDocument();
  });
});
