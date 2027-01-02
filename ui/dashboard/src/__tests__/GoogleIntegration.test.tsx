/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import GoogleIntegration from '@/components/integrations/GoogleIntegration';

jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: { getConfig: jest.fn(), saveConfig: jest.fn() },
}));
jest.mock('@/lib/datasource-oauth-api', () => ({
  ...jest.requireActual('@/lib/datasource-oauth-api'),
  datasourceOAuthApi: { getApp: jest.fn(), saveApp: jest.fn() },
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { connectorsApi } = require('@/lib/connectors-api');
const { datasourceOAuthApi } = require('@/lib/datasource-oauth-api');
/* eslint-enable @typescript-eslint/no-require-imports */

const REGISTERED = {
  provider: 'google', configured: true, client_id: 'cid',
  redirect_uri: 'https://dash.example', has_client_secret: true,
};

const DRIVE_READY = {
  kind: 'gdrive',
  configured: true,
  registration_complete: true,
  oauth_provider: 'google',
  config: { api_key: 'key', app_id: '123', client_id: 'cid' },
  has_client_secret: true,
  config_fields: [
    { key: 'api_key', label: 'API Key', description: '', required: true, type: 'string', placeholder: '', browser_safe: true },
    { key: 'app_id', label: 'App ID', description: '', required: true, type: 'string', placeholder: '', browser_safe: true },
  ],
};

function renderIt() {
  return render(<MantineProvider><GoogleIntegration /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  datasourceOAuthApi.getApp.mockResolvedValue(REGISTERED);
  connectorsApi.getConfig.mockResolvedValue(DRIVE_READY);
});

it('renders the shared registration and the Drive card', async () => {
  renderIt();
  expect(await screen.findByTestId('google-app-client-id')).toHaveValue('cid');
  expect(screen.getByTestId('google-registered-pill')).toBeInTheDocument();
  expect(screen.getByTestId('gdrive-field-api_key')).toHaveValue('key');
  expect(screen.getByTestId('gdrive-configured-pill')).toHaveTextContent('Ready');
});

// The registration's own fields are not Drive's. A deployment running only a
// data source has no Drive connector, and its absence is a card that does not
// render rather than a failure to report.
it('renders the registration alone when there is no Drive connector', async () => {
  connectorsApi.getConfig.mockRejectedValue(new Error('HTTP 404'));

  renderIt();
  expect(await screen.findByTestId('google-app-client-id')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByTestId('gdrive-field-api_key')).not.toBeInTheDocument());
  expect(screen.queryByText(/Failed to load configuration/i)).not.toBeInTheDocument();
});

// The two answers are separate on purpose: an admin who has registered the
// client has finished that job even while Drive still lacks a field of its own.
it('shows Drive as not ready while the registration is complete', async () => {
  connectorsApi.getConfig.mockResolvedValue({
    ...DRIVE_READY, configured: false, config: { api_key: '', app_id: '', client_id: 'cid' },
  });

  renderIt();
  expect(await screen.findByTestId('google-registered-pill')).toBeInTheDocument();
  expect(screen.getByTestId('gdrive-configured-pill')).toHaveTextContent('Not ready');
});

// Drive signs in with the shared client, so a missing registration is the first
// thing to fix and saying so beats an unexplained "not ready".
it('points at the registration when it is the missing half', async () => {
  datasourceOAuthApi.getApp.mockResolvedValue({ ...REGISTERED, configured: false, client_id: '', has_client_secret: false });
  connectorsApi.getConfig.mockResolvedValue({ ...DRIVE_READY, configured: false, registration_complete: false });

  renderIt();
  expect(await screen.findByText(/Register the Google app above first/i)).toBeInTheDocument();
  expect(screen.queryByTestId('google-registered-pill')).not.toBeInTheDocument();
});

// Drive's readiness depends on the registration, so saving one must not leave a
// stale pill next to the other.
it('re-reads Drive readiness after the registration is saved', async () => {
  datasourceOAuthApi.getApp.mockResolvedValue({ ...REGISTERED, configured: false, has_client_secret: false });
  connectorsApi.getConfig.mockResolvedValue({ ...DRIVE_READY, configured: false, registration_complete: false });
  datasourceOAuthApi.saveApp.mockResolvedValue(REGISTERED);

  renderIt();
  (await screen.findByTestId('google-save-app')).click();

  await waitFor(() => expect(datasourceOAuthApi.saveApp).toHaveBeenCalled());
  // Both are re-read, not just the one that was written.
  await waitFor(() => expect(connectorsApi.getConfig).toHaveBeenCalledTimes(2));
});

// A registration that cannot be read is a failure worth showing: the form would
// otherwise invite an admin to re-enter credentials that are already stored.
it('reports a registration it could not read', async () => {
  datasourceOAuthApi.getApp.mockRejectedValue(new Error('secret store unavailable'));

  renderIt();
  expect(await screen.findByText(/Failed to load configuration/i)).toBeInTheDocument();
});

// The GET body carries client_id — read from the shared registration, because
// Google Identity Services needs it in the browser. It is not Drive's to write,
// and the connector's PUT refuses it, so seeding the form from the whole body
// made every Drive save 400.
it('saves only the connector\'s own fields, never the shared client id', async () => {
  connectorsApi.saveConfig.mockResolvedValue({ configured: true, registration_complete: true });

  renderIt();
  (await screen.findByTestId('gdrive-save-config')).click();

  await waitFor(() => expect(connectorsApi.saveConfig).toHaveBeenCalled());
  const [kind, payload] = connectorsApi.saveConfig.mock.calls[0];
  expect(kind).toBe('gdrive');
  expect(Object.keys(payload).sort()).toEqual(['api_key', 'app_id']);
  expect(payload.client_id).toBeUndefined();
});
