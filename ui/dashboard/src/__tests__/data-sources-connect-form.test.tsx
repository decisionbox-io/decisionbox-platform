/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { MantineProvider } from '@mantine/core';
import DataSourcesPage from '@/app/projects/[id]/data-sources/page';

// The seam this covers is the wiring: the picker exists and the form fields
// accept a slot, but nothing else proves the two were connected. That is the
// whole of the bug — a connection picker that was never on the add form.

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'p1' }) }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/projects/FileIngestionPanel', () => ({
  __esModule: true, default: () => <div />,
}));
jest.mock('@/components/projects/CorrelationSummary', () => ({
  __esModule: true, default: () => <div />,
}));
jest.mock('@/components/projects/WarehousePackGenModal', () => ({
  __esModule: true, default: () => <div />,
}));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: true }) }));

const signInProvider = {
  id: 'ga4',
  name: 'Google Analytics 4',
  description: '',
  // Cube-shaped, like the real one. It also keeps the form otherwise valid:
  // a table-shaped source demands a dataset, and Save would be disabled for
  // that reason instead of the one under test.
  shape: 'cube',
  config_fields: [],
  auth_methods: [
    {
      id: 'oauth_user',
      name: 'Sign in with Google',
      description: '',
      fields: [],
      flow: 'authorization_code',
      authorization: {
        provider: 'google',
        auth_url: 'https://accounts.example/auth',
        token_url: 'https://oauth.example/token',
        scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
        identity_scopes: ['openid'],
      },
    },
    { id: 'sa_key', name: 'Service Account Key', description: '', fields: [
      { key: 'credentials_json', label: 'Credentials JSON', type: 'credential', required: true },
    ] },
  ],
};

// A second source that signs in. The registration is keyed by the OAuth
// provider, so one Google client serves both — which is the point of the
// design, and what makes a consent opened for one able to land on the other.
const otherSignInProvider = {
  id: 'other_cube',
  name: 'Other Cube',
  description: '',
  shape: 'cube',
  config_fields: [],
  auth_methods: [
    {
      id: 'oauth_user',
      name: 'Sign in with Google',
      description: '',
      fields: [],
      flow: 'authorization_code',
      authorization: {
        provider: 'google',
        auth_url: 'https://accounts.example/auth',
        token_url: 'https://oauth.example/token',
        scopes: ['https://www.googleapis.com/auth/other.readonly'],
      },
    },
  ],
};

jest.mock('@/lib/api', () => ({
  api: {
    getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme' }),
    listWarehouseProviders: jest.fn(),
  },
}));
jest.mock('@/lib/warehouses-api', () => ({
  ...jest.requireActual('@/lib/warehouses-api'),
  warehousesApi: {
    list: jest.fn().mockResolvedValue({ warehouses: [], primary_warehouse_id: '' }),
    add: jest.fn(), edit: jest.fn(), remove: jest.fn(),
    setPrimary: jest.fn(), test: jest.fn(),
  },
}));
jest.mock('@/lib/ingestion-api', () => ({
  ingestionApi: { get: jest.fn().mockResolvedValue(null) },
}));
jest.mock('@/lib/packgen-api', () => ({
  ...jest.requireActual('@/lib/packgen-api'),
  packGenApi: {
    getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'Acme', warehouses: [] }),
  },
}));
jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: { listConnections: jest.fn(), createConnection: jest.fn() },
}));
jest.mock('@/lib/datasource-oauth-api', () => ({
  ...jest.requireActual('@/lib/datasource-oauth-api'),
  datasourceOAuthApi: { getApp: jest.fn() },
}));
jest.mock('@/lib/google-signin', () => ({
  ...jest.requireActual('@/lib/google-signin'),
  requestGoogleCode: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { api } = require('@/lib/api');
const { connectorsApi } = require('@/lib/connectors-api');
const { datasourceOAuthApi } = require('@/lib/datasource-oauth-api');
const { requestGoogleCode } = require('@/lib/google-signin');
/* eslint-enable @typescript-eslint/no-require-imports */

beforeEach(() => {
  jest.clearAllMocks();
  api.listWarehouseProviders.mockResolvedValue([signInProvider]);
  connectorsApi.listConnections.mockResolvedValue({
    connections: [{
      id: 'conn-1', project_id: 'p1', provider: 'google', consumer: 'ga4',
      display_name: 'alice@acme.example', status: 'connected',
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    }],
  });
});

async function openAddForm() {
  render(<MantineProvider><DataSourcesPage /></MantineProvider>);
  const add = await screen.findByRole('button', { name: 'Add data source' });
  add.click();
}

// The bug, stated as a test: adding a source that signs in offered no way to
// say which account, only a notice saying to come back after saving.
it('offers the connection picker while adding a source that signs in', async () => {
  await openAddForm();

  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Sign in with Google')).click();

  await waitFor(() => expect(screen.getByTestId('datasource-connection-field')).toBeInTheDocument());
  expect(screen.queryByText(/no credential to enter/i)).not.toBeInTheDocument();
});

// The consent popup can stay open for as long as it takes someone to choose an
// account. Saving under it writes the data source without the connection and
// then closes over the answer, leaving a live grant attached to nothing.
it('refuses to save while a consent is in flight', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: true, client_id: 'cid',
    redirect_uri: 'https://dash.example/oauth', has_client_secret: true,
  });
  // A consent nobody has answered yet.
  requestGoogleCode.mockReturnValue(new Promise(() => {}));

  await openAddForm();
  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Sign in with Google')).click();

  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();

  await waitFor(() => expect(requestGoogleCode).toHaveBeenCalled());
  // Scoped to the modal: the page header has a button of the same name, and
  // Mantine portals the dialog ahead of the page content.
  const save = within(screen.getByRole('dialog')).getByRole('button', { name: 'Add data source' });
  await waitFor(() => expect(save).toBeDisabled());
});

// The form stays interactive while the popup is open, so the customer can
// change their mind about the method. That unmounts the picker with a consent
// still pending, and a busy flag nobody clears leaves Save disabled on a form
// with nothing to wait for.
it('stops waiting on a consent the form has moved away from', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: true, client_id: 'cid',
    redirect_uri: 'https://dash.example/oauth', has_client_secret: true,
  });
  requestGoogleCode.mockReturnValue(new Promise(() => {}));

  await openAddForm();
  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Sign in with Google')).click();

  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();

  const save = within(screen.getByRole('dialog')).getByRole('button', { name: 'Add data source' });
  await waitFor(() => expect(save).toBeDisabled());

  // Change to the method that takes a key: the picker goes, and so must the
  // wait.
  method.click();
  (await screen.findByText('Service Account Key')).click();

  await waitFor(() => expect(screen.queryByTestId('datasource-connection-field')).not.toBeInTheDocument());
  await waitFor(() => expect(save).toBeEnabled());
});

// One OAuth client serves every source that signs in, so a consent opened for
// one source can finish while the form is showing another. Its connection was
// made for the first, and naming it here would save a source pointing at a
// grant scoped to something else.
it('does not apply a consent to the source that replaced it', async () => {
  api.listWarehouseProviders.mockResolvedValue([signInProvider, otherSignInProvider]);
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: true, client_id: 'cid',
    redirect_uri: 'https://dash.example/oauth', has_client_secret: true,
  });
  connectorsApi.createConnection.mockResolvedValue({
    connection: {
      id: 'conn-ga4', project_id: 'p1', provider: 'google', consumer: 'ga4',
      display_name: 'alice@acme.example', status: 'connected',
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    },
  });
  let answer: (code: string) => void = () => {};
  requestGoogleCode.mockReturnValue(new Promise<string>((resolve) => { answer = resolve; }));

  await openAddForm();
  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Sign in with Google')).click();

  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();
  await waitFor(() => expect(requestGoogleCode).toHaveBeenCalled());

  // Change the source while the popup is still open. The replacement declares
  // one method, so the form selects it and the picker comes back for it.
  const [providerSelect] = await screen.findAllByLabelText(/Warehouse Provider/);
  providerSelect.click();
  (await screen.findByText('Other Cube')).click();
  await waitFor(() => expect(screen.getByTestId('datasource-connection-field')).toBeInTheDocument());

  await act(async () => { answer('the-code'); });

  // The connection was made for the source that asked for it. This form is for
  // a different one, and must not be left naming it.
  const picker = screen.getByTestId('datasource-connection-field') as HTMLInputElement;
  expect(picker.value).toBe('');
  // Nor may the form be stuck waiting on a consent that has already landed
  // somewhere else.
  const save = within(screen.getByRole('dialog')).getByRole('button', { name: 'Add data source' });
  await waitFor(() => expect(save).toBeEnabled());
});

// "Signs in" means the endpoints are declared, not merely that the flow name
// is. A method with the flow and no authorization block has nothing to consent
// against, so the picker would offer a button that throws and record a
// reference the save discards — the notice is the honest answer there.
it('does not offer the picker for a flow with no endpoints declared', async () => {
  const half = {
    ...signInProvider,
    auth_methods: [
      { ...signInProvider.auth_methods[0], authorization: undefined },
      signInProvider.auth_methods[1],
    ],
  };
  api.listWarehouseProviders.mockResolvedValue([half]);

  await openAddForm();
  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Sign in with Google')).click();

  await waitFor(() => expect(screen.getByText(/no credential to enter/i)).toBeInTheDocument());
  expect(screen.queryByTestId('datasource-connection-field')).not.toBeInTheDocument();
});

// The picker belongs to the chosen method, not to the provider. A provider
// offering both must still render the key form for the one that takes a key.
it('shows the credential field, not the picker, for the key method', async () => {
  await openAddForm();

  const [method] = await screen.findAllByLabelText(/Authentication/);
  method.click();
  (await screen.findByText('Service Account Key')).click();

  await waitFor(() => expect(screen.getByLabelText(/Credentials JSON/)).toBeInTheDocument());
  expect(screen.queryByTestId('datasource-connection-field')).not.toBeInTheDocument();
});
