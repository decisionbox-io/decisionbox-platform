/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import FileIngestionPanel from '@/components/projects/FileIngestionPanel';
import { ingestionApi, IngestionSession } from '@/lib/ingestion-api';

jest.mock('@/lib/ingestion-api', () => ({
  ingestionApi: { get: jest.fn(), run: jest.fn(), uploadFile: jest.fn(), removeFile: jest.fn(), undo: jest.fn(), loads: jest.fn() },
  PROCESSING_STATES: ['queued', 'reading', 'loading', 'verifying', 'indexing'],
}));
// The panel reads exec-summary availability from the shared capability map to
// point the post-discovery "View report" link at the report or the upgrade
// page; mock it unavailable so the test is deterministic.
// What the reader's role grants: loading files is project.edit, starting a
// run from here is discovery.run.
let mockPerms = ['project.edit', 'discovery.run'];
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => mockPerms.includes(perm) }),
}));

jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: false, loading: false }),
}));

const mockGet = ingestionApi.get as jest.Mock;
const mockRun = ingestionApi.run as jest.Mock;
const mockUpload = ingestionApi.uploadFile as jest.Mock;
const mockUndo = ingestionApi.undo as jest.Mock;
const mockLoads = ingestionApi.loads as jest.Mock;

const liveLoad = {
  id: 'l1',
  status: 'ready',
  files: [{ id: 'f1', name: 'sales.xlsm', new: true }],
  rows: 12,
  started_at: '2026-11-30T10:00:00Z',
  result: { summary: 'Monthly sales.', tables: [], checks: [], assumptions: [], model: 'm' },
};

beforeEach(() => {
  mockLoads.mockResolvedValue([]);
  mockPerms = ['project.edit', 'discovery.run'];
});

function renderPanel(props: Partial<React.ComponentProps<typeof FileIngestionPanel>> = {}) {
  return render(
    <MantineProvider>
      <FileIngestionPanel projectId="proj-1" variant="page" {...props} />
    </MantineProvider>,
  );
}

const readySession: IngestionSession = {
  id: 's1',
  project_id: 'proj-1',
  schema: 'proj_proj-1',
  state: 'ready',
  files: [
    {
      id: 'f1',
      name: 'sales.xlsm',
      type: 'xlsm',
      size_bytes: 10,
      content_hash: 'sha256:x',
      uploaded_by: 'u',
      status: 'loaded',
      uploaded_at: '',
      notes: ['It contains macros. They were not run.'],
      load_id: 'l1',
    },
  ],
  result: {
    summary: 'Monthly sales per region and product.',
    tables: [{ name: 'fact_sales', role: 'fact', description: 'Sales per region and month, in euros.', rows: 12 }],
    checks: [
      { description: 'Grand total for January', file: 'sales.xlsm', sheet: 'Sales', cell: 'C10', expected: '1335.66789012', actual: '1335.66789012', ok: true },
    ],
    assumptions: ['Figures are in thousands of euros, as the sheet title says.'],
    review: { ok: true },
    model: 'm',
  },
  rows_loaded: 12,
  created_at: '',
  updated_at: '',
};

afterEach(() => jest.clearAllMocks());

it('shows what was built, the totals it ties to and the assumptions', async () => {
  mockGet.mockResolvedValue(readySession);
  mockLoads.mockResolvedValue([liveLoad]);
  const onReadyChange = jest.fn();
  renderPanel({ onReadyChange });

  await waitFor(() => expect(screen.getByText('What was built')).toBeInTheDocument());
  expect(onReadyChange).toHaveBeenCalledWith(true);
  expect(screen.getByText('Monthly sales per region and product.')).toBeInTheDocument();
  expect(screen.getByText('fact_sales')).toBeInTheDocument();
  expect(screen.getByText('Grand total for January')).toBeInTheDocument();
  expect(screen.getByText('sales.xlsm · Sales!C10')).toBeInTheDocument();
  expect(screen.getByText('ties')).toBeInTheDocument();
  expect(screen.getByText('Figures are in thousands of euros, as the sheet title says.')).toBeInTheDocument();
  expect(screen.getByText('It contains macros. They were not run.')).toBeInTheDocument();
  // Everything uploaded is loaded: nothing new to load, a rebuild is offered.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Load new files' })).toBeDisabled());
  expect(screen.getByRole('button', { name: 'Rebuild from all files' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Undo the last load' })).not.toBeInTheDocument();
  // page variant shows the discovery shortcut once ready
  expect(screen.getByText('Warehouse ready')).toBeInTheDocument();
});

it('offers Build warehouse and reports not-ready when no session exists yet', async () => {
  mockGet.mockResolvedValue(null);
  const onReadyChange = jest.fn();
  renderPanel({ onReadyChange });

  await waitFor(() => expect(screen.getByRole('button', { name: 'Add files' })).toBeInTheDocument());
  expect(onReadyChange).toHaveBeenCalledWith(false);
  expect(screen.getByRole('button', { name: 'Build warehouse' })).toBeInTheDocument();
});

it('hides the discovery shortcut in the wizard variant', async () => {
  mockGet.mockResolvedValue(readySession);
  renderPanel({ variant: 'wizard' });

  await waitFor(() => expect(screen.getByText('What was built')).toBeInTheDocument());
  expect(screen.queryByText('Warehouse ready')).not.toBeInTheDocument();
});

it('shows what did not tie when a load fails the checks', async () => {
  mockGet.mockResolvedValue({
    ...readySession,
    state: 'failed',
    error: 'The new warehouse did not pass its checks, so it was not loaded. Your current data is unchanged.',
    rows_loaded: 0,
    result: {
      ...readySession.result!,
      checks: [
        {
          description: 'Grand total for January',
          file: 'sales.xlsm',
          sheet: 'Sales',
          cell: 'C10',
          expected: '1335.66789012',
          actual: '4007.00367036',
          ok: false,
          problem: 'the file says 1335.66789012; the loaded rows add up to 4007.00367036',
        },
      ],
    },
  } as IngestionSession);
  renderPanel();

  await waitFor(() => expect(screen.getByText('What the last attempt built')).toBeInTheDocument());
  expect(screen.getByText(/did not pass its checks/)).toBeInTheDocument();
  expect(screen.getByText('does not tie')).toBeInTheDocument();
  expect(screen.getByText('the file says 1335.66789012; the loaded rows add up to 4007.00367036')).toBeInTheDocument();
  expect(screen.queryByText('Warehouse ready')).not.toBeInTheDocument();
});

it('shows the review problems when the review blocked the load', async () => {
  mockGet.mockResolvedValue({
    ...readySession,
    state: 'failed',
    result: { ...readySession.result!, review: { ok: false, problems: ['The year-to-date block is stored next to the months.'] } },
  } as IngestionSession);
  renderPanel();

  await waitFor(() => expect(screen.getByText('The review found')).toBeInTheDocument());
  expect(screen.getByText('The year-to-date block is stored next to the months.')).toBeInTheDocument();
});

it('shows the stage while a load runs and hides file removal', async () => {
  mockGet.mockResolvedValue({ ...readySession, state: 'verifying', result: undefined });
  renderPanel();

  await waitFor(() => expect(screen.getByText('Checking against your totals')).toBeInTheDocument());
  expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Build warehouse' })).toBeDisabled();
});

it('builds the warehouse', async () => {
  const uploading = { ...readySession, state: 'uploading' as const, result: undefined, rows_loaded: 0 };
  mockGet.mockResolvedValue(uploading);
  mockRun.mockResolvedValue({ ...uploading, state: 'queued' });
  renderPanel();

  await waitFor(() => expect(screen.getByRole('button', { name: 'Build warehouse' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Build warehouse' }));
  await waitFor(() => expect(mockRun).toHaveBeenCalledWith('proj-1', { rebuild: false }));
  await waitFor(() => expect(screen.getByText('Queued')).toBeInTheDocument());
});

// Each upload answers with a snapshot of the whole session; sent one at a
// time, a slower one cannot land last with an older snapshot.
it('sends uploads one at a time', async () => {
  const uploading = { ...readySession, state: 'uploading' as const, result: undefined };
  mockGet.mockResolvedValue(uploading);
  const finishers: ((s: IngestionSession) => void)[] = [];
  mockUpload.mockImplementation(() => new Promise<IngestionSession>((resolve) => finishers.push(resolve)));
  const { container } = renderPanel();

  await waitFor(() => expect(screen.getByRole('button', { name: 'Add files' })).toBeInTheDocument());
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(['a'], 'one.csv', { type: 'text/csv' }), new File(['b'], 'two.csv', { type: 'text/csv' })] },
  });
  await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 30));
  expect(mockUpload).toHaveBeenCalledTimes(1);
  finishers[0](uploading);
  await waitFor(() => expect(mockUpload).toHaveBeenCalledTimes(2));
  finishers[1](uploading);
});

it('loads a new file into the live warehouse, and offers undo and history', async () => {
  const appended: IngestionSession = {
    ...readySession,
    undo_load_id: 'l2',
    files: [...readySession.files, { ...readySession.files[0], id: 'f2', name: 'sales-apr.xlsx', type: 'xlsx', load_id: 'l2', notes: [] }],
    result: { ...readySession.result!, verdict: { kind: 'append', explanation: 'Adds April 2026; nothing else changes.' } },
  };
  mockGet.mockResolvedValue(appended);
  mockLoads.mockResolvedValue([
    { ...liveLoad, id: 'l2', files: [{ id: 'f2', name: 'sales-apr.xlsx', new: true }], result: appended.result },
    // A load that failed before it knew its files has none.
    { ...liveLoad, id: 'l1x', status: 'failed', files: null, error: 'The new warehouse did not pass its checks.', result: undefined },
    liveLoad,
  ]);
  mockUndo.mockResolvedValue({ ...appended, state: 'queued', undo_load_id: undefined });
  renderPanel();

  await waitFor(() => expect(screen.getByText('Appended')).toBeInTheDocument());
  expect(screen.getAllByText('Adds April 2026; nothing else changes.').length).toBeGreaterThan(0);
  await waitFor(() => expect(screen.getByText('Load history')).toBeInTheDocument());
  expect(screen.getByText('not loaded')).toBeInTheDocument();
  // Only the newest load that went live is live; the first one was replaced.
  expect(screen.getByText('live')).toBeInTheDocument();
  expect(screen.getByText('replaced')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Undo the last load' }));
  await waitFor(() => expect(mockUndo).toHaveBeenCalledWith('proj-1'));
  await waitFor(() => expect(screen.getByText('Queued')).toBeInTheDocument());
});

it('rebuilds from all files on request', async () => {
  mockGet.mockResolvedValue(readySession);
  mockLoads.mockResolvedValue([liveLoad]);
  mockRun.mockResolvedValue({ ...readySession, state: 'queued' });
  renderPanel();

  await waitFor(() => expect(screen.getByRole('button', { name: 'Rebuild from all files' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild from all files' }));
  await waitFor(() => expect(mockRun).toHaveBeenCalledWith('proj-1', { rebuild: true }));
});

it('shows a reader the files but no controls the API would refuse', async () => {
  mockPerms = [];
  mockGet.mockResolvedValue(readySession);
  renderPanel();
  await waitFor(() => expect(screen.getByText('sales.xlsm')).toBeInTheDocument());
  expect(screen.queryByRole('button', { name: 'Add files' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Load|Build warehouse|Rebuild/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run discovery' })).not.toBeInTheDocument();
});
