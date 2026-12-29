/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import SchemaIndexHistory from '@/components/projects/SchemaIndexHistory';
import { api, SchemaIndexRun } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { listSchemaIndexRuns: jest.fn(), getSchemaIndexStatus: jest.fn() },
  objectNoun: (k: string | undefined) => (k && k.trim() ? k : 'objects'),
}));

const mockedApi = api as jest.Mocked<typeof api>;

function mount(datasourceId?: string, datasourceName?: string) {
  return render(
    <MantineProvider>
      <SchemaIndexHistory projectId="p1" datasourceId={datasourceId} datasourceName={datasourceName} />
    </MantineProvider>
  );
}

const readyRun: SchemaIndexRun = {
  datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r2', kind: 'tables',
  objects_indexed: 42, blurbs_generated: 40, status: 'ready',
  started_at: '2026-09-01T14:19:40Z', finished_at: '2026-09-01T14:20:00Z',
};
const olderRun: SchemaIndexRun = {
  datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r1', kind: 'tables',
  objects_indexed: 30, blurbs_generated: 30, status: 'failed', error: 'connect: timeout',
  started_at: '2026-08-01T10:00:00Z', finished_at: '2026-08-01T10:00:12Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  // Default: project is ready. Individual tests override for other states.
  (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready' });
});

describe('SchemaIndexHistory', () => {
  it('shows the latest run as the current-status line when ready', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun, olderRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/42 tables indexed/)).toBeInTheDocument());
    // View-history toggle reflects the total count.
    expect(screen.getByRole('button', { name: /View history \(2\)/i })).toBeInTheDocument();
  });

  it('renders the empty state when never indexed', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: '' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [] });
    mount(undefined, 'bigquery');
    await waitFor(() => expect(screen.getByText(/Not indexed yet for bigquery/)).toBeInTheDocument());
    // No toggle when there's nothing to expand.
    expect(screen.queryByRole('button', { name: /View history/i })).not.toBeInTheDocument();
  });

  it('shows "re-index required" (not stale Ready) after the cache is cleared', async () => {
    // needs_reindex: the index was dropped but run rows are retained. The
    // current-status line must reflect the live state, not the last run.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'needs_reindex' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/Re-index required/i)).toBeInTheDocument());
    // The stale success count must NOT be presented as current status.
    expect(screen.queryByText(/42 tables indexed/)).not.toBeInTheDocument();
    // …but the durable record is still available in the history table.
    expect(screen.getByRole('button', { name: /View history/i })).toBeInTheDocument();
  });

  it('says the cache is gone instead of a green Ready with a count', async () => {
    // The link directly below this line goes to the schema editor, whose page
    // says "No indexed tables for this data source yet". Reporting "42 tables
    // indexed" here was the other half of that contradiction.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready', cached: false });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun, olderRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/No cached schema matches this data source's current configuration/i)).toBeInTheDocument());
    expect(screen.getByText(/Ready, no usable cache/i)).toBeInTheDocument();
    expect(screen.getByText(/expired, was cleared, or the configuration changed/i)).toBeInTheDocument();
    expect(screen.getByText(/The next discovery run reads it from the\s+warehouse again/i)).toBeInTheDocument();
    // The stale count is what read as current.
    expect(screen.queryByText(/42 tables indexed/)).not.toBeInTheDocument();
    // The durable history is still legitimately a history — those runs
    // happened — so the toggle stays.
    expect(screen.getByRole('button', { name: /View history \(2\)/i })).toBeInTheDocument();
  });

  it('asks about its own datasource, not the project', async () => {
    // The run history beside this line is filtered to one datasource; the
    // cache question has to be too. A multi-warehouse project indexed at
    // different times has a recent project-wide answer over an expired
    // primary, which is exactly the case that would keep a green Ready here.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready', cached: false });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount('wh_primary', 'Redshift');
    await waitFor(() => expect(screen.getByText(/No cached schema matches/i)).toBeInTheDocument());
    expect(mockedApi.getSchemaIndexStatus).toHaveBeenCalledWith('p1', 'wh_primary');
  });

  it('keeps the plain Ready line when the API does not report `cached`', async () => {
    // Only an explicit false counts: an API older than the field omits it, and
    // reading a missing field as "gone" would warn on every ready project of a
    // mixed-version deployment.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/42 tables indexed/)).toBeInTheDocument());
    expect(screen.queryByText(/no usable cache/i)).not.toBeInTheDocument();
  });

  it('reports Ready (not "not indexed") for a pre-feature index with no run rows', async () => {
    // Projects indexed before project_schema_index_runs existed are ready with
    // an empty run list — the index is usable, so don't claim it's absent.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [] });
    mount(undefined, 'bigquery');
    await waitFor(() => expect(screen.getByText(/no run history recorded yet/i)).toBeInTheDocument());
    expect(screen.queryByText(/Not indexed yet/i)).not.toBeInTheDocument();
  });

  it('reflects a live failed status in the current-status line', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'failed', error: 'qdrant unreachable' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/qdrant unreachable/)).toBeInTheDocument());
  });

  it('shows "indexing in progress" while a run is active', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'indexing' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/Indexing in progress/i)).toBeInTheDocument());
    // Stale prior count isn't presented as current while indexing.
    expect(screen.queryByText(/42 tables indexed/)).not.toBeInTheDocument();
  });

  it('notes a cancelled run in the current-status line', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'cancelled' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/cancelled/i)).toBeInTheDocument());
  });

  it('expands to a history table with a row per run, surfacing the error', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun, olderRun] });
    mount();
    const toggle = await screen.findByRole('button', { name: /View history/i });
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole('table')).toBeInTheDocument());
    // Column headers present.
    expect(screen.getByText('Tables')).toBeInTheDocument();
    expect(screen.getByText('Blurbs')).toBeInTheDocument();
    expect(screen.getByText('Duration')).toBeInTheDocument();
    // The failed run's error is shown in its row.
    expect(screen.getByText(/connect: timeout/)).toBeInTheDocument();
  });

  it('passes the datasourceId filter through to the API', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [] });
    mount('wh_b', 'Snowflake');
    await waitFor(() => expect(mockedApi.listSchemaIndexRuns).toHaveBeenCalledWith('p1', 'wh_b'));
  });

  it('refetches live status on window focus (reflects an out-of-band cache clear)', async () => {
    // Kept mounted on the Settings page; a one-shot fetch would go stale after
    // the cache is cleared elsewhere. Focus should re-pull the live status.
    (mockedApi.getSchemaIndexStatus as jest.Mock)
      .mockResolvedValueOnce({ status: 'ready' })
      .mockResolvedValue({ status: 'needs_reindex' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount();
    await waitFor(() => expect(screen.getByText(/42 tables indexed/)).toBeInTheDocument());
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByText(/Re-index required/i)).toBeInTheDocument());
    expect(screen.queryByText(/42 tables indexed/)).not.toBeInTheDocument();
  });

  it('keeps polling once settled so a same-page cache clear is reflected', async () => {
    // The Clear-cache action lives in a sibling Mantine tab (kept mounted, no
    // remount, no window focus), so the settled-state slow poll is the only
    // refresh path for it. Ready first, then needs_reindex on the next poll.
    jest.useFakeTimers();
    try {
      (mockedApi.getSchemaIndexStatus as jest.Mock)
        .mockResolvedValueOnce({ status: 'ready' })
        .mockResolvedValue({ status: 'needs_reindex' });
      (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
      mount();
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(/42 tables indexed/)).toBeInTheDocument();
      // Advance past the settled cadence → next poll observes the cleared cache.
      await act(async () => { await jest.advanceTimersByTimeAsync(15000); });
      expect(screen.getByText(/Re-index required/i)).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows an error message if the history fails to load', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockRejectedValue(new Error('mongo down'));
    mount();
    await waitFor(() => expect(screen.getByText(/Couldn't load indexing status: mongo down/)).toBeInTheDocument());
  });
});

// ---------------------------------------------------------------------------
// What a run DID, as opposed to how it ended
// ---------------------------------------------------------------------------
//
// Both questions used to collapse into one answer here: a run that kept the
// existing index and one that rebuilt it both showed `ready`, the same object
// count and a timestamp, and the only hint was a zero in the Blurbs column.
describe('SchemaIndexHistory — reused vs rebuilt', () => {
  const reusedRun: SchemaIndexRun = {
    ...readyRun, run_id: 'r3', outcome: 'reused', blurbs_generated: 0,
  };

  it('says the index was kept, in the status line', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [reusedRun] });
    mount('wh_a', 'Redshift');
    await waitFor(() =>
      expect(screen.getByText(/nothing to rebuild — the structure had not changed/i)).toBeInTheDocument());
  });

  it('says nothing of the sort when the run rebuilt', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [{ ...readyRun, outcome: 'rebuilt' as const }],
    });
    mount('wh_a', 'Redshift');
    await waitFor(() => expect(screen.getByText(/42 tables indexed/)).toBeInTheDocument());
    expect(screen.queryByText(/nothing to rebuild/i)).not.toBeInTheDocument();
  });

  it('labels each run in the history table', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [reusedRun, { ...readyRun, outcome: 'rebuilt' as const }, olderRun],
    });
    mount('wh_a', 'Redshift');
    fireEvent.click(await screen.findByRole('button', { name: /View history/i }));

    await waitFor(() => expect(screen.getByText('No change')).toBeInTheDocument());
    expect(screen.getByText('Rebuilt')).toBeInTheDocument();
    // A failed run did neither, so it gets no result label — "rebuilt" would be
    // a claim about work that did not finish.
    const resultCells = screen.getAllByText('—');
    expect(resultCells.length).toBeGreaterThan(0);
  });

  // A record written before outcomes existed means rebuilt: that was the only
  // thing a run could do.
  it('treats a record with no outcome as a rebuild', async () => {
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [readyRun] });
    mount('wh_a', 'Redshift');
    fireEvent.click(await screen.findByRole('button', { name: /View history/i }));
    await waitFor(() => expect(screen.getByText('Rebuilt')).toBeInTheDocument());
    expect(screen.queryByText('No change')).not.toBeInTheDocument();
  });
});
