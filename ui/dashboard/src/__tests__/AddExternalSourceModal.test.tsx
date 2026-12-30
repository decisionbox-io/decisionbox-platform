/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import AddExternalSourceModal from '@/components/connectors/AddExternalSourceModal';
import { connectorsApi } from '@/lib/connectors-api';
import { sourcesApi, PickedItem } from '@/lib/sources-api';
import { createGoogleDrivePicker } from '@/components/connectors/google-drive-picker';

jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: {
    getConfig: jest.fn(),
    listConnections: jest.fn(),
    createConnection: jest.fn(),
    pickerToken: jest.fn(),
  },
}));

jest.mock('@/lib/sources-api', () => ({
  ...jest.requireActual('@/lib/sources-api'),
  sourcesApi: { createExternal: jest.fn() },
}));

jest.mock('@/components/connectors/google-drive-picker', () => ({
  ...jest.requireActual('@/components/connectors/google-drive-picker'),
  createGoogleDrivePicker: jest.fn(),
}));

const mockConnectors = connectorsApi as jest.Mocked<typeof connectorsApi>;
const mockSources = sourcesApi as unknown as { createExternal: jest.Mock };
const mockPicker = createGoogleDrivePicker as jest.Mock;

const CONFIGURED = {
  kind: 'gdrive',
  configured: true,
  registration_complete: true,
  config: { client_id: 'cid', api_key: 'key', app_id: '123' },
  has_client_secret: true,
  config_fields: [],
};

const CONNECTION = {
  id: 'conn-1',
  project_id: 'proj-1',
  provider: 'google',
  consumer: 'gdrive',
  display_name: 'alice@acme.example',
  status: 'connected' as const,
  created_by: 'admin',
  created_at: '2026-07-01T00:00:00Z',
  updated_at: '2026-07-01T00:00:00Z',
};

// A data source that signs in holds a connection through the same routes, for
// the same OAuth provider. It is not Drive's, and its grant reads Analytics.
const GA4_CONNECTION = {
  ...CONNECTION,
  id: 'conn-ga4',
  consumer: 'ga4',
  display_name: 'analytics@acme.example',
};

const PICKED: PickedItem[] = [
  { external_id: 'folder-1', is_folder: true, name: 'Marketing', mime_type: 'application/vnd.google-apps.folder' },
];

function renderModal(overrides: Partial<React.ComponentProps<typeof AddExternalSourceModal>> = {}) {
  const onCreated = jest.fn();
  const onClose = jest.fn();
  const utils = render(
    <MantineProvider>
      <AddExternalSourceModal
        opened
        onClose={onClose}
        projectId="proj-1"
        onCreated={onCreated}
        {...overrides}
      />
    </MantineProvider>,
  );
  return { ...utils, onCreated, onClose };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockConnectors.getConfig.mockResolvedValue(CONFIGURED);
  mockConnectors.listConnections.mockResolvedValue({ connections: [CONNECTION] });
  mockConnectors.pickerToken.mockResolvedValue({ access_token: 'picker-at' });
  mockPicker.mockReturnValue({
    kind: 'gdrive',
    signIn: jest.fn(),
    pick: jest.fn().mockResolvedValue(PICKED),
  });
});

it('tells the user to ask an admin when the deployment has no app registration', async () => {
  mockConnectors.getConfig.mockResolvedValue({ ...CONFIGURED, configured: false, has_client_secret: false });

  renderModal();

  expect(await screen.findByText(/Google Drive is not configured/i)).toBeInTheDocument();
  expect(screen.queryByTestId('open-picker-button')).not.toBeInTheDocument();
});

// If the config load itself fails, the modal must show the error and NOT the
// picker controls — the "choose files" button would need config to do anything
// and would otherwise silently no-op.
it('shows only the error, not the picker, when the config load fails', async () => {
  mockConnectors.getConfig.mockRejectedValue(new Error('API is unreachable'));

  renderModal();

  expect(await screen.findByTestId('external-source-error')).toHaveTextContent('API is unreachable');
  expect(screen.queryByTestId('open-picker-button')).not.toBeInTheDocument();
  expect(screen.queryByTestId('connection-select')).not.toBeInTheDocument();
});

it('cannot submit before anything is picked', async () => {
  renderModal();
  await screen.findByTestId('open-picker-button');
  expect(screen.getByTestId('create-external-source')).toBeDisabled();
});

it('requires consent even once a selection and name are present', async () => {
  const user = userEvent.setup();
  renderModal();

  await user.click(await screen.findByTestId('open-picker-button'));
  await screen.findByTestId('selection-summary');

  // A name is auto-filled from the selection, so only consent is missing.
  expect(screen.getByTestId('create-external-source')).toBeDisabled();

  await user.click(screen.getByTestId('consent-checkbox'));
  await waitFor(() => expect(screen.getByTestId('create-external-source')).toBeEnabled());
});

it('mints a picker token for the chosen connection and summarizes the selection', async () => {
  const user = userEvent.setup();
  renderModal();

  await user.click(await screen.findByTestId('open-picker-button'));

  await waitFor(() => expect(mockConnectors.pickerToken).toHaveBeenCalledWith('proj-1', 'conn-1'));
  expect(await screen.findByTestId('selection-summary')).toHaveTextContent('1 folder selected');
  // Signing in again is not needed for an existing connection.
  expect(mockConnectors.createConnection).not.toHaveBeenCalled();
});

// Re-picking a different set of files must clear a prior consent — the admin has
// to acknowledge the new set, or the submit could vouch for files they never saw.
it('resets consent when the selection changes', async () => {
  const user = userEvent.setup();
  renderModal();

  await user.click(await screen.findByTestId('open-picker-button'));
  await screen.findByTestId('selection-summary');
  await user.click(screen.getByTestId('consent-checkbox'));
  await waitFor(() => expect(screen.getByTestId('create-external-source')).toBeEnabled());

  // Pick again — a new selection. Consent must drop and the submit disable.
  await user.click(screen.getByTestId('open-picker-button'));
  await waitFor(() => expect(screen.getByTestId('consent-checkbox')).not.toBeChecked());
  expect(screen.getByTestId('create-external-source')).toBeDisabled();
});

it('creates the source with consent and the picked selection', async () => {
  const user = userEvent.setup();
  mockSources.createExternal.mockResolvedValue({ id: 'src-1', name: 'Marketing' });

  const { onCreated, onClose } = renderModal();

  await user.click(await screen.findByTestId('open-picker-button'));
  await screen.findByTestId('selection-summary');
  await user.click(screen.getByTestId('consent-checkbox'));
  await user.click(screen.getByTestId('create-external-source'));

  await waitFor(() => expect(mockSources.createExternal).toHaveBeenCalledWith('proj-1', {
    connection_id: 'conn-1',
    name: 'Marketing',
    selections: PICKED,
    consent: true,
  }));
  expect(onCreated).toHaveBeenCalledWith({ id: 'src-1', name: 'Marketing' });
  expect(onClose).toHaveBeenCalled();
});

it('signs in and creates a connection when the user picks a new account', async () => {
  const user = userEvent.setup();
  mockConnectors.listConnections.mockResolvedValue({ connections: [] });
  mockConnectors.createConnection.mockResolvedValue({
    connection: CONNECTION,
    picker_token: { access_token: 'fresh-at' },
  });
  const pick = jest.fn().mockResolvedValue(PICKED);
  mockPicker.mockReturnValue({
    kind: 'gdrive',
    signIn: jest.fn().mockResolvedValue({ code: 'abc' }),
    pick,
  });

  renderModal();
  await user.click(await screen.findByTestId('open-picker-button'));

  // Only the code is sent — the redirect URI is backend config, not client input.
  await waitFor(() => expect(mockConnectors.createConnection).toHaveBeenCalledWith('proj-1', {
    consumer: 'gdrive', code: 'abc',
  }));
  // The picker token from the create response is reused — no extra round-trip.
  expect(mockConnectors.pickerToken).not.toHaveBeenCalled();
  expect(pick).toHaveBeenCalledWith('fresh-at');
});

it('falls back to minting a token when the create response carried none', async () => {
  const user = userEvent.setup();
  mockConnectors.listConnections.mockResolvedValue({ connections: [] });
  mockConnectors.createConnection.mockResolvedValue({ connection: CONNECTION });
  const pick = jest.fn().mockResolvedValue(PICKED);
  mockPicker.mockReturnValue({
    kind: 'gdrive',
    signIn: jest.fn().mockResolvedValue({ code: 'abc' }),
    pick,
  });

  renderModal();
  await user.click(await screen.findByTestId('open-picker-button'));

  await waitFor(() => expect(mockConnectors.pickerToken).toHaveBeenCalledWith('proj-1', 'conn-1'));
  expect(pick).toHaveBeenCalledWith('picker-at');
});

it('leaves the form untouched when the picker is cancelled', async () => {
  const user = userEvent.setup();
  mockPicker.mockReturnValue({ kind: 'gdrive', signIn: jest.fn(), pick: jest.fn().mockResolvedValue([]) });

  renderModal();
  await user.click(await screen.findByTestId('open-picker-button'));

  await waitFor(() => expect(mockConnectors.pickerToken).toHaveBeenCalled());
  expect(screen.queryByTestId('selection-summary')).not.toBeInTheDocument();
  expect(screen.getByTestId('create-external-source')).toBeDisabled();
});

it('surfaces a sign-in failure without creating anything', async () => {
  const user = userEvent.setup();
  mockConnectors.listConnections.mockResolvedValue({ connections: [] });
  mockPicker.mockReturnValue({
    kind: 'gdrive',
    signIn: jest.fn().mockRejectedValue(new Error('Google sign-in was cancelled')),
    pick: jest.fn(),
  });

  renderModal();
  await user.click(await screen.findByTestId('open-picker-button'));

  expect(await screen.findByTestId('external-source-error')).toHaveTextContent('Google sign-in was cancelled');
  expect(mockConnectors.createConnection).not.toHaveBeenCalled();
});

it('surfaces a create failure and keeps the modal open', async () => {
  const user = userEvent.setup();
  mockSources.createExternal.mockRejectedValue(new Error('project storage cap exceeded'));

  const { onClose } = renderModal();

  await user.click(await screen.findByTestId('open-picker-button'));
  await screen.findByTestId('selection-summary');
  await user.click(screen.getByTestId('consent-checkbox'));
  await user.click(screen.getByTestId('create-external-source'));

  expect(await screen.findByTestId('external-source-error')).toHaveTextContent('project storage cap exceeded');
  expect(onClose).not.toHaveBeenCalled();
});

// A project's connections are not all Drive's. Offering a data source's
// connection here hands the picker one no connector can be built for: choosing
// it used to fail with `connector unavailable: unknown connector "ga4"`.
it('offers only the connections made for Drive', async () => {
  mockConnectors.listConnections.mockResolvedValue({
    connections: [GA4_CONNECTION, CONNECTION],
  });

  renderModal();

  const select = await screen.findByTestId('connection-select');
  // The default selection is a Drive connection, not whatever came back first.
  await waitFor(() => expect(select).toHaveValue('alice@acme.example'));

  await userEvent.click(select);
  expect(await screen.findByText('alice@acme.example')).toBeInTheDocument();
  expect(screen.queryByText('analytics@acme.example')).not.toBeInTheDocument();
});
