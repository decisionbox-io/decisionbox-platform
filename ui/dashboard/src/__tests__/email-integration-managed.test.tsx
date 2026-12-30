/**
 * @jest-environment jsdom
 */
// On cloud DecisionBox sends a workspace's email, so its settings show no
// provider, sender or credentials — only who gets what (Can, 27 Dec 2026).
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import EmailIntegration from '@/components/integrations/EmailIntegration';

const getConfig = jest.fn();

jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/lib/email-api', () => ({
  emailApi: {
    listProviders: () => Promise.resolve([{ id: 'smtp', name: 'SMTP', description: '', config_fields: [] }]),
    getConfig: () => getConfig(),
    listCategories: () => Promise.resolve([{ id: 'discovery_failed', label: 'Discovery failed', description: '', supports_severity: false }]),
    listRecipients: () => Promise.resolve([]),
  },
}));

const view = () =>
  render(
    <MantineProvider>
      <EmailIntegration projectId="p1" projectName="Store sales" isAdmin />
    </MantineProvider>,
  );

it('hides the provider on a workspace whose email DecisionBox sends', async () => {
  getConfig.mockResolvedValue({ managed: true, configured: true });
  view();
  expect(await screen.findByTestId('email-managed-note')).toHaveTextContent('DecisionBox sends this workspace');
  expect(screen.queryByText('Email Provider')).not.toBeInTheDocument();
  expect(screen.queryByText('Email is not configured yet.', { exact: false })).not.toBeInTheDocument();
  expect(screen.getByText('Project Notifications')).toBeInTheDocument();
});

it('keeps the provider for an admin who sets email up themselves', async () => {
  getConfig.mockResolvedValue({ provider: 'smtp', config: {}, from_address: '', dashboard_url: '', configured: false, has_credentials: {} });
  view();
  expect(await screen.findByText('Email Provider')).toBeInTheDocument();
  expect(screen.queryByTestId('email-managed-note')).not.toBeInTheDocument();
});
