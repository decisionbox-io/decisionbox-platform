/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import KnowledgeSourcesPanel from '@/components/projects/KnowledgeSourcesPanel';
import { sourcesApi, Source, SourceStatus } from '@/lib/sources-api';
import { connectorsApi } from '@/lib/connectors-api';

jest.mock('@/lib/sources-api', () => ({
  ...jest.requireActual('@/lib/sources-api'),
  sourcesApi: {
    list: jest.fn(),
    get: jest.fn(),
    sync: jest.fn(),
    delete: jest.fn(),
    blobURL: jest.fn(() => '/blob'),
  },
}));

// The Drive modal opens Google's SDKs; the panel only needs to know it mounted.
jest.mock('@/components/connectors/AddExternalSourceModal', () => ({
  __esModule: true,
  default: () => <div data-testid="add-external-modal" />,
}));

jest.mock('@/lib/connectors-api', () => ({
  ...jest.requireActual('@/lib/connectors-api'),
  connectorsApi: { available: jest.fn() },
}));

const mockUseRole = jest.fn();
jest.mock('@/lib/role', () => ({ useRole: () => mockUseRole() }));

const mockConnectors = connectorsApi as unknown as { available: jest.Mock };

const mockSources = sourcesApi as unknown as {
  list: jest.Mock; get: jest.Mock; sync: jest.Mock; delete: jest.Mock; blobURL: jest.Mock;
};

function groupSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'grp-1',
    project_id: 'proj-1',
    uploaded_by: 'admin',
    name: 'Marketing',
    type: 'gdrive',
    size_bytes: 0,
    mime_type: '',
    content_hash: '',
    status: 'ready',
    chunk_count: 0,
    char_count: 0,
    origin: 'gdrive',
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    connection_id: 'conn-1',
    selections: [
      { external_id: 'folder-1', is_folder: true, name: 'Marketing', mime_type: 'application/vnd.google-apps.folder' },
    ],
    file_count: 4,
    sync_counters: { added: 3, updated: 0, deleted: 0, skipped: 1, failed: 0 },
    ...overrides,
  };
}

function docSource(): Source {
  return {
    id: 'doc-1', project_id: 'proj-1', uploaded_by: 'u', name: 'manual.docx', type: 'docx',
    size_bytes: 1024, mime_type: '', content_hash: '', status: 'ready',
    chunk_count: 3, char_count: 100, origin: 'ui',
    created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-01T00:00:00Z',
  };
}

function renderPanel(sources: Source[]) {
  mockSources.list.mockResolvedValue({
    sources, limit: 50, offset: 0, used_bytes: 0, max_bytes: 100 * 1024 * 1024,
  });
  return render(
    <MantineProvider>
      <KnowledgeSourcesPanel projectId="proj-1" variant="page" />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseRole.mockReturnValue({ isAdmin: true });
  mockConnectors.available.mockResolvedValue(true);
});

it('renders a group source with its Drive badge and file count, not bytes', async () => {
  renderPanel([groupSource()]);

  const row = await screen.findByTestId('source-row-drive');
  expect(within(row).getByTestId('origin-gdrive-badge')).toHaveTextContent('Google Drive');
  expect(within(row).getByTestId('drive-file-count')).toHaveTextContent('4 files');
  // A group holds no blob, so it must offer no download.
  expect(within(row).queryByLabelText('Download')).not.toBeInTheDocument();
});

it.each([
  ['syncing', 'syncing'],
  ['partial', 'partial'],
] as [SourceStatus, string][])('renders the %s status badge', async (status, label) => {
  renderPanel([groupSource({ status })]);
  const row = await screen.findByTestId('source-row-drive');
  expect(within(row).getByText(label)).toBeInTheDocument();
});

it('enables Sync now from a terminal status and disables it mid-sync', async () => {
  const { unmount } = renderPanel([groupSource({ status: 'ready' })]);
  expect(await screen.findByTestId('drive-sync-button')).toBeEnabled();
  unmount();

  renderPanel([groupSource({ status: 'syncing' })]);
  await waitFor(() => expect(screen.getByTestId('drive-sync-button')).toBeDisabled());
});

it('posts a sync and reflects the returned status', async () => {
  const user = userEvent.setup();
  mockSources.sync.mockResolvedValue(groupSource({ status: 'pending' }));

  renderPanel([groupSource({ status: 'partial' })]);
  await user.click(await screen.findByTestId('drive-sync-button'));

  await waitFor(() => expect(mockSources.sync).toHaveBeenCalledWith('proj-1', 'grp-1'));
  const row = await screen.findByTestId('source-row-drive');
  await waitFor(() => expect(within(row).getByText('pending')).toBeInTheDocument());
});

it('surfaces a 409 from an overlapping sync without changing the row', async () => {
  const user = userEvent.setup();
  mockSources.sync.mockRejectedValue(new Error('a sync is already in progress for this source'));

  renderPanel([groupSource({ status: 'ready' })]);
  await user.click(await screen.findByTestId('drive-sync-button'));

  await waitFor(() => expect(mockSources.sync).toHaveBeenCalled());
  const row = await screen.findByTestId('source-row-drive');
  expect(within(row).getByText('ready')).toBeInTheDocument();
});

it('hides the Drive entry points from non-admins', async () => {
  mockUseRole.mockReturnValue({ isAdmin: false });
  renderPanel([groupSource()]);

  await screen.findByTestId('source-row-drive');
  expect(screen.queryByTestId('add-drive-button')).not.toBeInTheDocument();
  expect(screen.queryByTestId('drive-sync-button')).not.toBeInTheDocument();
  expect(screen.queryByTestId('add-external-modal')).not.toBeInTheDocument();
});

// Connectors are off by default, so this is the out-of-the-box experience: an
// admin must not be offered a Drive flow whose every request would 404.
it('hides the Drive button when connectors are not served by this deployment', async () => {
  mockConnectors.available.mockResolvedValue(false);
  renderPanel([]);

  await screen.findByTestId('add-note-button');
  await waitFor(() => expect(mockConnectors.available).toHaveBeenCalledWith('proj-1'));
  expect(screen.queryByTestId('add-drive-button')).not.toBeInTheDocument();
  expect(screen.queryByTestId('add-external-modal')).not.toBeInTheDocument();
});

// Sources already ingested from Drive survive the feature being switched off,
// but the sync route goes with it — so the row stays and the action must not.
it('hides Sync now when connectors are no longer served', async () => {
  mockConnectors.available.mockResolvedValue(false);
  renderPanel([groupSource({ status: 'ready' })]);

  await screen.findByTestId('source-row-drive');
  await waitFor(() => expect(mockConnectors.available).toHaveBeenCalled());
  expect(screen.queryByTestId('drive-sync-button')).not.toBeInTheDocument();
});

it('offers the Drive button once the deployment serves connectors', async () => {
  renderPanel([]);
  expect(await screen.findByTestId('add-drive-button')).toBeInTheDocument();
});

// A non-admin never reaches an admin-only route, so the panel must not spend a
// request asking whether it could.
it('does not probe for connectors as a non-admin', async () => {
  mockUseRole.mockReturnValue({ isAdmin: false });
  renderPanel([]);

  await screen.findByTestId('add-note-button');
  expect(mockConnectors.available).not.toHaveBeenCalled();
});

it('offers a Google Drive filter only when a Drive source exists', async () => {
  const { unmount } = renderPanel([docSource()]);
  await screen.findByTestId('source-row-document');
  expect(screen.queryByTestId('filter-drive')).not.toBeInTheDocument();
  unmount();

  renderPanel([docSource(), groupSource()]);
  expect(await screen.findByTestId('filter-drive')).toBeInTheDocument();
});

it('excludes group sources from the Documents filter', async () => {
  const user = userEvent.setup();
  renderPanel([docSource(), groupSource()]);

  await screen.findByTestId('source-row-drive');
  await user.click(screen.getByTestId('filter-documents'));

  await waitFor(() => expect(screen.queryByTestId('source-row-drive')).not.toBeInTheDocument());
  expect(screen.getByTestId('source-row-document')).toBeInTheDocument();
});

it('shows the picked selections and skip reasons in the detail drawer', async () => {
  const user = userEvent.setup();
  mockSources.get.mockResolvedValue({
    source: groupSource({
      last_synced_at: '2026-07-02T00:00:00Z',
      last_sync_errors: [{ external_id: 'f9', name: 'scan.pdf', reason: 'unsupported type: application/pdf' }],
    }),
    preview: '',
    preview_truncated: false,
    preview_max_chars: 5000,
  });

  renderPanel([groupSource()]);
  const row = await screen.findByTestId('source-row-drive');
  await user.click(within(row).getByLabelText('Preview'));

  expect(await screen.findByText('Picked in Google Drive')).toBeInTheDocument();
  const errors = await screen.findByTestId('sync-errors-table');
  expect(within(errors).getByText('scan.pdf')).toBeInTheDocument();
  expect(within(errors).getByText(/unsupported type/)).toBeInTheDocument();
});
