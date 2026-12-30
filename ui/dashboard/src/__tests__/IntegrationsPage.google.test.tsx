/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import IntegrationsPage from '@/app/projects/[id]/integrations/page';
import { connectorsApi } from '@/lib/connectors-api';

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'proj-1' }) }));
// Integrations is now plan/license-gated; render as available so the page shows
// its real content (the gating itself is covered by the capabilities tests).
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));

jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('@/components/integrations/EmailIntegration', () => ({
  __esModule: true,
  default: () => <div data-testid="email-panel" />,
}));

jest.mock('@/components/integrations/GoogleIntegration', () => ({
  __esModule: true,
  default: () => <div data-testid="google-panel" />,
}));

jest.mock('@/lib/api', () => ({
  api: { getProject: jest.fn().mockResolvedValue({ id: 'proj-1', name: 'Acme' }) },
}));

jest.mock('@/lib/slack-api', () => ({
  slackApi: {
    getConfig: jest.fn().mockResolvedValue(null),
    listChannels: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: { available: jest.fn() },
}));

const mockUseRole = jest.fn();
jest.mock('@/lib/role', () => ({ useRole: () => mockUseRole() }));

const mockConnectors = connectorsApi as unknown as { available: jest.Mock };

function renderPage() {
  return render(
    <MantineProvider>
      <IntegrationsPage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseRole.mockReturnValue({ isAdmin: true });
  mockConnectors.available.mockResolvedValue(true);
});

it('shows the Google tab to an admin when the deployment serves connections', async () => {
  renderPage();
  expect(await screen.findByRole('tab', { name: /^Google$/i })).toBeInTheDocument();
});

// Connectors are off by default: the routes 404 and the tab would open onto an
// error.
it('hides the Google tab when connections are not served', async () => {
  mockConnectors.available.mockResolvedValue(false);
  renderPage();

  await screen.findByRole('tab', { name: /Slack/i });
  await waitFor(() => expect(mockConnectors.available).toHaveBeenCalledWith('proj-1'));
  expect(screen.queryByRole('tab', { name: /^Google$/i })).not.toBeInTheDocument();
});

// The tab holds the deployment's Google app registration, which only an admin
// may read — the config route 403s for a member, so the tab must not be offered.
it('hides the Google tab from a non-admin and never probes for it', async () => {
  mockUseRole.mockReturnValue({ isAdmin: false });
  renderPage();

  await screen.findByRole('tab', { name: /Slack/i });
  expect(screen.queryByRole('tab', { name: /^Google$/i })).not.toBeInTheDocument();
  expect(mockConnectors.available).not.toHaveBeenCalled();
});
