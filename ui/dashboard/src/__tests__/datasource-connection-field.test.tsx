/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { act, StrictMode } from 'react';
import { MantineProvider } from '@mantine/core';
import DataSourceConnectionField from '@/components/projects/DataSourceConnectionField';
import type { AuthMethod } from '@/lib/api';

jest.mock('@/lib/role', () => ({ useRole: () => ({ isAdmin: mockIsAdmin() }) }));
let adminFlag = true;
function mockIsAdmin() { return adminFlag; }

jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: {
    listConnections: jest.fn(),
    createConnection: jest.fn(),
  },
}));
jest.mock('@/lib/datasource-oauth-api', () => ({
  ...jest.requireActual('@/lib/datasource-oauth-api'),
  datasourceOAuthApi: { getApp: jest.fn() },
}));
jest.mock('@/lib/google-signin', () => ({
  ...jest.requireActual('@/lib/google-signin'),
  requestGoogleCode: jest.fn(),
}));
jest.mock('@/lib/warehouses-api', () => ({
  ...jest.requireActual('@/lib/warehouses-api'),
  warehousesApi: { add: jest.fn(), edit: jest.fn() },
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { connectorsApi } = require('@/lib/connectors-api');
const { datasourceOAuthApi } = require('@/lib/datasource-oauth-api');
const { requestGoogleCode } = require('@/lib/google-signin');
const { warehousesApi } = require('@/lib/warehouses-api');
/* eslint-enable @typescript-eslint/no-require-imports */

const method: AuthMethod = {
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
    identity_scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email'],
  },
};

function connection(over: Partial<{ id: string; consumer: string; display_name: string; status: string }> = {}) {
  return {
    id: 'conn-1',
    project_id: 'p1',
    provider: 'google',
    consumer: 'ga4',
    display_name: 'alice@acme.example',
    status: 'connected',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

const onChange = jest.fn();

function renderIt(value = '') {
  return render(
    <MantineProvider>
      <DataSourceConnectionField
        projectId="p1"
        provider="ga4"
        method={method}
        value={value}
        onChange={onChange}
      />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  adminFlag = true;
  connectorsApi.listConnections.mockResolvedValue({ connections: [connection()] });
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: true, client_id: 'cid',
    redirect_uri: 'https://dash.example/oauth', has_client_secret: true,
  });
  requestGoogleCode.mockResolvedValue('the-code');
});

// The whole point of collecting this on the form: there is no data source yet
// to attach anything to, so choosing records the id and Save carries it.
it('records the chosen connection without writing a data source', async () => {
  renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('alice@acme.example')).click();

  await waitFor(() => expect(onChange).toHaveBeenCalledWith('conn-1'));
  expect(warehousesApi.add).not.toHaveBeenCalled();
  expect(warehousesApi.edit).not.toHaveBeenCalled();
});

// A grant covers the scopes its consent asked for. One obtained for Drive
// would authenticate against Analytics and read nothing.
it('offers only the connections made for this data source', async () => {
  connectorsApi.listConnections.mockResolvedValue({
    connections: [connection(), connection({ id: 'drive-1', consumer: 'gdrive', display_name: 'bob@acme.example' })],
  });

  renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();

  expect(await screen.findByText('alice@acme.example')).toBeInTheDocument();
  expect(screen.queryByText('bob@acme.example')).not.toBeInTheDocument();
});

// A connection does not need a data source to exist, which is what lets the
// consent happen before the source is saved.
it('turns a consent into a connection and selects it', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  connectorsApi.createConnection.mockResolvedValue({
    connection: connection({ id: 'conn-new', display_name: 'carol@acme.example' }),
  });

  renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();

  await waitFor(() => expect(connectorsApi.createConnection).toHaveBeenCalledWith('p1', {
    consumer: 'ga4', code: 'the-code',
  }));
  // Required and identity scopes together, or the connection arrives unlabelled.
  expect(requestGoogleCode).toHaveBeenCalledWith(
    'cid',
    'https://www.googleapis.com/auth/analytics.readonly openid https://www.googleapis.com/auth/userinfo.email',
  );
  await waitFor(() => expect(onChange).toHaveBeenCalledWith('conn-new'));
  expect(warehousesApi.add).not.toHaveBeenCalled();
});

// Making a connection reads the deployment's OAuth client, which is admin-only.
// A member can still add a data source and pick a connection the project has.
it('offers a member the existing connections but no consent', async () => {
  adminFlag = false;

  renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();

  expect(await screen.findByText('alice@acme.example')).toBeInTheDocument();
  expect(screen.queryByText('Sign in with Google…')).not.toBeInTheDocument();
});

// A cancelled or failed consent must leave the form as it was, not record a
// connection that does not exist.
it('records nothing when the consent fails', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  requestGoogleCode.mockRejectedValue(new Error('Google sign-in was cancelled'));

  renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();

  await waitFor(() => expect(requestGoogleCode).toHaveBeenCalled());
  expect(connectorsApi.createConnection).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
});

// React's development mode mounts, unmounts and remounts to probe for state
// that survives teardown. A guard that is only ever cleared stays cleared, and
// every consent after that is discarded as stale — the feature works in the
// tests and in production and not at all for anyone running the dev server.
it('records a consent under development-mode double mounting', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  connectorsApi.createConnection.mockResolvedValue({ connection: connection({ id: 'conn-strict' }) });

  render(
    <StrictMode>
      <MantineProvider>
        <DataSourceConnectionField
          projectId="p1" provider="ga4" method={method} value="" onChange={onChange}
        />
      </MantineProvider>
    </StrictMode>,
  );

  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();

  await waitFor(() => expect(onChange).toHaveBeenCalledWith('conn-strict'));
});

// A consent outlives the field easily — the popup is open for as long as
// choosing an account takes. One that completes after the form has moved on is
// answering a question nobody is asking, and writing its id into whatever form
// is there now would attach a connection the customer never chose for it.
it('records nothing from a consent that completes after the field is gone', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  connectorsApi.createConnection.mockResolvedValue({ connection: connection({ id: 'conn-late' }) });
  let answer: (code: string) => void = () => {};
  requestGoogleCode.mockReturnValue(new Promise<string>((resolve) => { answer = resolve; }));

  const { unmount } = renderIt();
  const select = await screen.findByTestId('datasource-connection-field');
  select.click();
  (await screen.findByText('Sign in with Google…')).click();
  await waitFor(() => expect(requestGoogleCode).toHaveBeenCalled());

  unmount();
  await act(async () => { answer('the-code'); });

  expect(onChange).not.toHaveBeenCalled();
});

// A form can change which data source it is for while a list request is in
// flight. The older response is not merely late — it was filtered for the
// source the customer moved off, and choosing from it would name a connection
// this source cannot use.
it('ignores a connection list that arrives after the source has changed', async () => {
  let answerFirst: (v: unknown) => void = () => {};
  connectorsApi.listConnections
    .mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }))
    .mockResolvedValue({ connections: [connection({ id: 'conn-b', consumer: 'other', display_name: 'bob@acme.example' })] });

  const { rerender } = render(
    <MantineProvider>
      <DataSourceConnectionField projectId="p1" provider="ga4" method={method} value="" onChange={onChange} />
    </MantineProvider>,
  );
  rerender(
    <MantineProvider>
      <DataSourceConnectionField projectId="p1" provider="other" method={method} value="" onChange={onChange} />
    </MantineProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('datasource-connection-field')).toBeInTheDocument());

  // The first request answers last, with a connection for the source that is
  // no longer selected.
  await act(async () => {
    answerFirst({ connections: [connection({ id: 'conn-a', display_name: 'alice@acme.example' })] });
  });

  const select = screen.getByTestId('datasource-connection-field');
  select.click();
  expect(await screen.findByText('bob@acme.example')).toBeInTheDocument();
  expect(screen.queryByText('alice@acme.example')).not.toBeInTheDocument();
});

// The source is savable without one: the server records the missing
// authorization and its provider reports it when a run reaches it, which beats
// a save the customer cannot yet complete.
it('says a source can be saved before it has a connection', async () => {
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });

  renderIt();
  expect(await screen.findByText(/can save without one/i)).toBeInTheDocument();
  expect(screen.getByTestId('datasource-connection-field')).not.toBeRequired();
});
