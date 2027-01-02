/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import DataSourceAuthorization from '@/components/projects/DataSourceAuthorization';
import type { AuthMethod } from '@/lib/api';
import type { Warehouse } from '@/lib/warehouses-api';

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
  warehousesApi: { edit: jest.fn() },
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
    created_by: 'admin',
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...over,
  };
}

function warehouse(config: Record<string, string> = {}): Warehouse {
  return {
    id: 'wh_a', provider: 'ga4', project_id: '', datasets: [],
    location: '', filter_field: '', filter_value: '',
    config: { auth_method: 'oauth_user', ...config },
  };
}

function renderIt(wh: Warehouse = warehouse()) {
  return render(
    <MantineProvider>
      <DataSourceAuthorization projectId="p1" warehouseId="wh_a" warehouse={wh} method={method} />
    </MantineProvider>,
  );
}

beforeEach(() => {
  adminFlag = true;
  jest.clearAllMocks();
  connectorsApi.listConnections.mockResolvedValue({ connections: [] });
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: true, client_id: 'cid', redirect_uri: 'https://dash.example', has_client_secret: true,
  });
  requestGoogleCode.mockResolvedValue('the-code');
  warehousesApi.edit.mockResolvedValue({ warehouses: [], primary_warehouse_id: '' });
});

// A grant covers the scopes its consent asked for. A connection made for
// something else would authenticate and read nothing, so it must not be on offer
// as if it would work.
it('offers only connections made for this data source', async () => {
  connectorsApi.listConnections.mockResolvedValue({
    connections: [connection(), connection({ id: 'conn-drive', consumer: 'gdrive', display_name: 'drive@acme.example' })],
  });

  renderIt();
  const select = await screen.findByTestId('datasource-connection-select');
  select.focus();
  select.click();

  await waitFor(() => expect(screen.queryByText('alice@acme.example')).toBeInTheDocument());
  expect(screen.queryByText('drive@acme.example')).not.toBeInTheDocument();
});

// Connecting is one popup, one connection, and one data-source write. The
// credential reference itself is derived server-side — this only names the
// connection.
it('turns a consent into a connection and attaches it', async () => {
  connectorsApi.createConnection.mockResolvedValue({ connection: connection({ id: 'conn-new' }) });

  renderIt();
  const button = await screen.findByTestId('datasource-connect');
  button.click();

  await waitFor(() => expect(connectorsApi.createConnection).toHaveBeenCalledWith('p1', {
    consumer: 'ga4', code: 'the-code',
  }));
  // The scopes come from the provider's declared method, not from this
  // component — the required ones and the identity ones together, because a
  // consent that was never asked for an email address cannot supply one and
  // every connection would end up labelled with the source's name.
  expect(requestGoogleCode).toHaveBeenCalledWith(
    'cid',
    'https://www.googleapis.com/auth/analytics.readonly openid https://www.googleapis.com/auth/userinfo.email',
  );
  await waitFor(() => expect(warehousesApi.edit).toHaveBeenCalled());
  const [, , body] = warehousesApi.edit.mock.calls[0];
  // The reference is the connection's id: the agent composes the secret slot
  // from it, so nothing here names a key.
  expect(body.config.credential_ref).toBe('conn-new');
});

// The card is no longer the only thing that writes this reference — the
// add/edit form saves one too, and the page reuses this component for the same
// warehouse afterwards. Seeded once, it would go on showing the connection
// that was there before the edit.
it('follows the connection the data source was saved with', async () => {
  connectorsApi.listConnections.mockResolvedValue({
    connections: [connection(), connection({ id: 'conn-2', display_name: 'bob@acme.example' })],
  });

  const { rerender } = renderIt(warehouse({ credential_ref: 'conn-1' }));
  await waitFor(() => expect(screen.getByTestId('datasource-connection-select')).toHaveValue('alice@acme.example'));

  // What the page does after the modal saves: same component, new config.
  rerender(
    <MantineProvider>
      <DataSourceAuthorization
        projectId="p1"
        warehouseId="wh_a"
        warehouse={warehouse({ credential_ref: 'conn-2' })}
        method={method}
      />
    </MantineProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('datasource-connection-select')).toHaveValue('bob@acme.example'));
});

// The form can make a connection this card's list predates. Following the
// reference is not enough on its own: with no option for that id the Select
// shows nothing, and a data source reads as unconnected the moment it was
// connected.
it('fetches the connection the form made after this list was loaded', async () => {
  connectorsApi.listConnections
    .mockResolvedValueOnce({ connections: [connection()] })
    .mockResolvedValue({
      connections: [connection(), connection({ id: 'conn-new', display_name: 'carol@acme.example' })],
    });

  const { rerender } = renderIt(warehouse({ credential_ref: 'conn-1' }));
  await waitFor(() => expect(screen.getByTestId('datasource-connection-select')).toHaveValue('alice@acme.example'));

  rerender(
    <MantineProvider>
      <DataSourceAuthorization
        projectId="p1"
        warehouseId="wh_a"
        warehouse={warehouse({ credential_ref: 'conn-new' })}
        method={method}
      />
    </MantineProvider>,
  );

  await waitFor(() => expect(screen.getByTestId('datasource-connection-select')).toHaveValue('carol@acme.example'));
});

// Two different providers, and mixing them up is a 404. The registration is
// keyed by the OAuth provider the method declares (google), not by the data
// source (ga4) — which is the whole reason one registration serves several.
it('reads the registration by OAuth provider and connects as the data source', async () => {
  connectorsApi.createConnection.mockResolvedValue({ connection: connection({ id: 'conn-new' }) });

  renderIt();
  (await screen.findByTestId('datasource-connect')).click();

  await waitFor(() => expect(datasourceOAuthApi.getApp).toHaveBeenCalledWith('google'));
  expect(connectorsApi.createConnection).toHaveBeenCalledWith('p1', { consumer: 'ga4', code: 'the-code' });
});

// Without a declared OAuth provider there is no registration to look up, so the
// consent cannot start — and it must say that rather than 404 against the data
// source's own slug.
it('refuses to start a consent when the method declares no OAuth provider', async () => {
  const bare: AuthMethod = { ...method, authorization: { ...method.authorization!, provider: '' } };

  render(
    <MantineProvider>
      <DataSourceAuthorization projectId="p1" warehouseId="wh_a" warehouse={warehouse()} method={bare} />
    </MantineProvider>,
  );
  (await screen.findByTestId('datasource-connect')).click();

  await waitFor(() => expect(datasourceOAuthApi.getApp).not.toHaveBeenCalled());
  expect(requestGoogleCode).not.toHaveBeenCalled();
});

// The client id is an admin-only read, so a member cannot start a consent —
// but they can point the data source at a connection the project already has.
it('offers a member no way to authorize a new account', async () => {
  adminFlag = false;
  connectorsApi.listConnections.mockResolvedValue({ connections: [connection()] });

  renderIt();
  await screen.findByTestId('datasource-connection-select');
  expect(screen.queryByTestId('datasource-connect')).not.toBeInTheDocument();
});

// A data source with no connection cannot authenticate, and the prompt has to
// name who can fix it.
it('says a data source with no connection cannot authenticate', async () => {
  renderIt();
  expect(await screen.findByText(/cannot authenticate/i)).toBeInTheDocument();
  expect(screen.getByText(/Authorize an account above/i)).toBeInTheDocument();
});

it('tells a member to ask an administrator', async () => {
  adminFlag = false;
  renderIt();
  expect(await screen.findByText(/Ask an administrator/i)).toBeInTheDocument();
});

// Without a registered client there is nothing to consent to, and that is an
// administrator's job rather than a failure to repeat.
it('refuses to start a consent with no registered client', async () => {
  datasourceOAuthApi.getApp.mockResolvedValue({
    provider: 'google', configured: false, client_id: '', redirect_uri: '', has_client_secret: false,
  });

  renderIt();
  (await screen.findByTestId('datasource-connect')).click();

  await waitFor(() => expect(requestGoogleCode).not.toHaveBeenCalled());
  expect(connectorsApi.createConnection).not.toHaveBeenCalled();
});
