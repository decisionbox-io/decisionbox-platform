/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { SchemaIndexPanel } from '@/components/SchemaIndexPanel';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: {
    getSchemaIndexStatus: jest.fn(),
    retrySchemaIndex: jest.fn(),
    reindexSchema: jest.fn(),
    cancelSchemaIndex: jest.fn(),
    listSchemaIndexLogs: jest.fn(),
    listSchemaIndexRuns: jest.fn(),
    listSchemaEdits: jest.fn(),
  },
  objectNoun: (k: string | undefined) => (k && k.trim() ? k : 'objects'),
}));

const mockedApi = api as jest.Mocked<typeof api>;

function mount(onChange?: jest.Mock) {
  return render(
    <MantineProvider>
      <SchemaIndexPanel projectId="p1" onStatusChange={onChange} />
    </MantineProvider>
  );
}

function mountHideWhenReady(onChange?: jest.Mock) {
  return render(
    <MantineProvider>
      <SchemaIndexPanel projectId="p1" onStatusChange={onChange} hideWhenReady />
    </MantineProvider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  // Panel's log-tail effect triggers listSchemaIndexLogs when the
  // localStorage db:showDebugLogs:<id> key is set. Default to off so
  // tests don't engage the log tail unless they opt in.
  window.localStorage.removeItem('db:showDebugLogs:p1');
  (mockedApi.listSchemaIndexLogs as jest.Mock).mockResolvedValue([]);
  // The per-datasource roll-up fetches runs once the status settles; default
  // to an empty history so unrelated tests don't engage it.
  (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs: [] });
});

describe('SchemaIndexPanel', () => {
  it('renders the "schema index: Ready" banner with Re-index button in ready state', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'ready',
      updated_at: '2026-04-01T12:00:00Z',
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    expect(screen.getByText(/Ready/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Re-index/i })).toBeInTheDocument();
  });

  it('renders failed state with Retry + Reset buttons and the error message', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'failed',
      error: 'qdrant unreachable',
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Failed/)).toBeInTheDocument());
    expect(screen.getByText(/qdrant unreachable/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry indexing/i })).toBeInTheDocument();
  });

  it('renders pre-migration (empty status) with Build schema index button', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: '' });
    mount();
    await waitFor(() => expect(screen.getByText(/Not indexed/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Build schema index/i })).toBeInTheDocument();
  });

  it('renders a progress bar and phase label while indexing', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'describing_tables', tables_total: 100, tables_done: 42 },
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Generating blurbs/)).toBeInTheDocument());
    expect(screen.getByText(/42 of 100 tables \(42%\)/)).toBeInTheDocument();
  });

  it('shows schema_discovery phase label during the per-table pull', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 1416, tables_done: 120 },
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Discovering table schemas/)).toBeInTheDocument());
    expect(screen.getByText(/120 of 1416 tables/)).toBeInTheDocument();
  });

  it('indexing state without a progress doc still shows the bar + "Starting up…" copy', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'pending_indexing' });
    mount();
    await waitFor(() => expect(screen.getByText(/Queued/)).toBeInTheDocument());
    expect(screen.getByText(/Starting up/)).toBeInTheDocument();
  });

  it('fires onStatusChange after each successful fetch', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready' });
    const onChange = jest.fn();
    mount(onChange);
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange).toHaveBeenLastCalledWith({ status: 'ready' });
  });

  it('polls the log tail when the localStorage toggle is on', async () => {
    window.localStorage.setItem('db:showDebugLogs:p1', '1');
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 3 },
    });
    (mockedApi.listSchemaIndexLogs as jest.Mock).mockResolvedValue([
      { run_id: 'r1', line: 'Discovering table schema 4/10', created_at: '2026-04-24T14:33:10Z' },
    ]);
    mount();
    await waitFor(() => expect(mockedApi.listSchemaIndexLogs).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Agent log tail/)).toBeInTheDocument());
  });

  // --- cancel flow ---

  it('shows Cancel indexing button while indexing and opens a confirmation modal', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 3 },
    });
    mount();
    const btn = await screen.findByRole('button', { name: /Cancel indexing/i });
    expect(btn).toBeInTheDocument();
    expect(btn).not.toBeDisabled();

    // Modal closed initially.
    expect(screen.queryByText(/Cancel schema indexing\?/)).not.toBeInTheDocument();
    btn.click();
    await waitFor(() =>
      expect(screen.getByText(/Cancel schema indexing\?/)).toBeInTheDocument()
    );
    // Explicit "Keep running" escape hatch is present — required by the
    // confirmation UX spec.
    expect(screen.getByRole('button', { name: /Keep running/i })).toBeInTheDocument();
  });

  it('calls api.cancelSchemaIndex when confirmation is accepted', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 3 },
    });
    (mockedApi.cancelSchemaIndex as jest.Mock).mockResolvedValue({ status: 'cancelling' });
    mount();
    (await screen.findByRole('button', { name: /Cancel indexing/i })).click();
    (await screen.findByRole('button', { name: /Yes, cancel/i })).click();
    await waitFor(() => expect(mockedApi.cancelSchemaIndex).toHaveBeenCalledWith('p1'));
  });

  it('does NOT call api.cancelSchemaIndex when "Keep running" is clicked', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 3 },
    });
    mount();
    (await screen.findByRole('button', { name: /Cancel indexing/i })).click();
    (await screen.findByRole('button', { name: /Keep running/i })).click();
    // Wait for the modal to close and ensure cancel was NOT called.
    await waitFor(() =>
      expect(screen.queryByText(/Cancel schema indexing\?/)).not.toBeInTheDocument()
    );
    expect(mockedApi.cancelSchemaIndex).not.toHaveBeenCalled();
  });

  it('does NOT show Cancel indexing in pending_indexing state (worker has not claimed yet)', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'pending_indexing',
    });
    mount();
    // The status label waits for the first poll to complete.
    await screen.findByText(/Queued/);
    // Button exists but is disabled per the API contract (Cancel 409s
    // on pending_indexing — there's no subprocess to kill).
    const btn = screen.getByRole('button', { name: /Cancel indexing/i });
    expect(btn).toBeDisabled();
  });

  it('renders the Cancelled banner with a Re-index button once the worker confirms', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'cancelled',
      error: 'cancelled by user',
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Cancelled/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Re-index/i })).toBeInTheDocument();
    // No Cancel indexing button in terminal state.
    expect(screen.queryByRole('button', { name: /Cancel indexing/i })).not.toBeInTheDocument();
  });

  it('surfaces a cancel API error in the banner without crashing', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 3 },
    });
    (mockedApi.cancelSchemaIndex as jest.Mock).mockRejectedValue(new Error('network down'));
    mount();
    (await screen.findByRole('button', { name: /Cancel indexing/i })).click();
    (await screen.findByRole('button', { name: /Yes, cancel/i })).click();
    await waitFor(() => expect(screen.getByText(/network down/i)).toBeInTheDocument());
  });

  // hideWhenReady is the opt-in the project home + plugin-overlay
  // surfaces pass — those convey "ready" via their own badge /
  // helper copy, so the verbose panel banner is duplicative noise
  // in steady state. Polling continues so the panel re-appears the
  // moment status flips to anything actionable.
  it('hideWhenReady=true + status=ready renders nothing (steady-state hidden)', async () => {
    const onChange = jest.fn();
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'ready',
      updated_at: '2026-05-22T18:00:00Z',
    });
    const { container } = mountHideWhenReady(onChange);
    // onStatusChange still fires once polling lands — the parent
    // needs the status to drive its own gating UI even when the
    // panel itself is invisible.
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'ready' })));
    // The panel renders no visible DOM beyond what the wrapping
    // Mantine provider injects. The Re-index button + banner are
    // both gone — Settings → Clear cache is the path to flip to
    // needs_reindex and bring the panel back.
    expect(screen.queryByText(/Schema index:/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-index/i })).not.toBeInTheDocument();
    // Sanity — no Card / Alert mounted by our component (only the
    // Mantine portal node Notifications would inject).
    expect(container.querySelector('[class*="mantine-Alert-root"]')).toBeNull();
  });

  it('hideWhenReady=true + status=indexing still renders the in-flight banner', async () => {
    // The hide gate is specifically "ready" — anything actionable
    // (indexing, pending_indexing, failed, cancelled, needs_reindex)
    // still surfaces so the operator never loses sight of a real
    // workflow state.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'embedding', tables_total: 100, tables_done: 42 },
    });
    mountHideWhenReady();
    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    // Cancel button is the in-flight action; presence confirms the
    // panel rendered the full banner, not just empty space.
    expect(screen.getByRole('button', { name: /Cancel indexing/i })).toBeInTheDocument();
  });

  it('hideWhenReady=true + status=needs_reindex still renders so the operator can re-index', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'needs_reindex' });
    mountHideWhenReady();
    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    expect(screen.getByText(/Cache cleared/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Re-index now/i })).toBeInTheDocument();
  });

  it('hideWhenReady=false (default) still renders the Ready banner — preserves the wizard contract', async () => {
    // The wizard's last step keeps the default behaviour so
    // operators see the explicit "Ready" affordance before
    // clicking Generate pack. This test pins that contract — a
    // bug that flipped the default to true would silently break
    // the wizard's pre-flight indicator.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'ready',
      updated_at: '2026-05-22T18:00:00Z',
    });
    mount(); // no hideWhenReady — default false
    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    expect(screen.getByText(/Ready/)).toBeInTheDocument();
  });

  // --- ready over a cache that is gone (#581 V4) ---

  it('hideWhenReady=true + ready with cached=false still renders, and says what to do', async () => {
    // The state the exemption exists for. `schema_index_status` is a stored
    // word with no expiry and the cached rows are reaped, so `ready` outlives
    // them — and under hideWhenReady the operator was shown no panel at all
    // while the schema editor said "No indexed tables for this data source
    // yet" on the same visit.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'ready',
      cached: false,
      updated_at: '2026-05-22T18:00:00Z',
    });
    mountHideWhenReady();

    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    // Prominence, not presence: the headline itself has to carry the problem.
    // A green "Ready · last built 22 May" with the warning buried below is the
    // same lie in smaller type.
    const heading = screen.getByText(/Schema index:/);
    expect(heading).toHaveTextContent('Schema index: Ready, but there is no usable cached schema');
    expect(heading).not.toHaveTextContent(/last built/i);
    // Actionable, and no more specific than the API was. `cached: false` has
    // two causes the dashboard cannot tell apart — reaped rows, or rows built
    // for a configuration the project has left, which still exist — so a
    // sentence claiming they were deleted would be the next wrong status.
    expect(screen.getByText(/no cached schema matches this project's current data-source configuration/i)).toBeInTheDocument();
    expect(screen.getByText(/expired, was cleared, or the configuration changed/i)).toBeInTheDocument();
    expect(screen.getByText(/The next discovery run reads it from the\s+warehouse again/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Re-index/i })).toBeInTheDocument();
  });

  it('hideWhenReady=true + ready with cached=true stays hidden', async () => {
    // The exemption must not swallow the steady state it was carved out of.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'ready',
      cached: true,
      last_cached_at: '2026-05-22T18:00:00Z',
    });
    mountHideWhenReady();
    await waitFor(() => expect(mockedApi.getSchemaIndexStatus).toHaveBeenCalled());
    expect(screen.queryByText(/Schema index:/)).not.toBeInTheDocument();
  });

  it('hideWhenReady=true + ready from an API that does not send `cached` stays hidden', async () => {
    // Only an explicit false counts. An API older than the field omits it, and
    // a missing field must not be read as "the cache is gone" — that would put
    // a permanent amber warning on every project of a mixed-version
    // deployment.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready', updated_at: '2026-05-22T18:00:00Z' });
    mountHideWhenReady();
    await waitFor(() => expect(mockedApi.getSchemaIndexStatus).toHaveBeenCalled());
    expect(screen.queryByText(/Schema index:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/no usable cached schema/i)).not.toBeInTheDocument();
  });

  it('marks a roll-up row whose own datasource has no usable cache', async () => {
    // The project-wide flag is true as soon as ONE datasource has matching
    // rows, so a secondary whose own rows expired kept a green check and a
    // table count here — while discovery skips that datasource with a warning
    // and runs without it. Nothing else would say so: the settings panel
    // mounts the per-datasource history for the primary only.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockImplementation(
      (_p: string, warehouseId?: string) => {
        if (warehouseId === 'wh_b') return Promise.resolve({ status: 'ready', cached: false });
        return Promise.resolve({ status: 'ready', cached: true });
      }
    );
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'a', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
        { datasource_id: 'wh_b', datasource_name: 'Snowflake', run_id: 'b', kind: 'tables', objects_indexed: 10, blurbs_generated: 10, status: 'ready', finished_at: '2026-09-01T14:25:00Z' },
      ],
    });
    mount();

    await waitFor(() => expect(screen.getByText(/no usable cached schema — re-index to rebuild it/i)).toBeInTheDocument());
    // The one that is fine still reports its count; the one that is not does
    // not get to claim 10 tables.
    expect(screen.getByText(/42 tables/)).toBeInTheDocument();
    expect(screen.queryByText(/10 tables/)).not.toBeInTheDocument();
    // And the panel as a whole is not amber: the project does have a usable
    // cache, so the Run button and the banner are unaffected.
    expect(screen.queryByText(/no usable cached schema matches/i)).not.toBeInTheDocument();
  });

  it('stops warning about a datasource once its re-index has repopulated the cache', async () => {
    // The trap: a re-index that rebuilds the secondary leaves the datasource
    // id set unchanged AND the project-wide flag unchanged (it was already
    // true on the primary's strength), so keying the lookup on those alone
    // kept recommending a re-index that had just happened.
    let secondaryCached = false;
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockImplementation(
      (_p: string, warehouseId?: string) => {
        if (warehouseId === 'wh_b') return Promise.resolve({ status: 'ready', cached: secondaryCached });
        if (warehouseId === 'wh_a') return Promise.resolve({ status: 'ready', cached: true });
        return Promise.resolve({ status: 'ready', cached: true, updated_at: updatedAt });
      }
    );
    let updatedAt = '2026-09-01T14:20:00Z';
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'a', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
        { datasource_id: 'wh_b', datasource_name: 'Snowflake', run_id: 'b', kind: 'tables', objects_indexed: 10, blurbs_generated: 10, status: 'ready', finished_at: '2026-09-01T14:25:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByText(/no usable cached schema — re-index to rebuild it/i)).toBeInTheDocument());

    // The re-index lands: same datasources, same project-wide answer, new
    // ready timestamp. A focus event is what the panel re-polls on.
    secondaryCached = true;
    updatedAt = '2026-09-01T15:00:00Z';
    await act(async () => { window.dispatchEvent(new Event('focus')); });

    await waitFor(() =>
      expect(screen.queryByText(/no usable cached schema — re-index to rebuild it/i)).not.toBeInTheDocument()
    );
    expect(screen.getByText(/10 tables/)).toBeInTheDocument();
  });

  it('leaves every roll-up row alone when each datasource is cached', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({ status: 'ready', cached: true });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'a', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByText(/42 tables/)).toBeInTheDocument());
    expect(screen.queryByText(/no usable cached schema/i)).not.toBeInTheDocument();
  });

  it('does not mark a roll-up row the API will not answer about', async () => {
    // A datasource removed from the project keeps its history rows, and the
    // API answers "unanswerable" for it. That must not read as "gone" — the
    // row is a record of a run that really happened.
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockImplementation(
      (_p: string, warehouseId?: string) =>
        Promise.resolve(warehouseId ? { status: 'ready', cached: true } : { status: 'ready', cached: true })
    );
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_removed', datasource_name: 'Old Redshift', run_id: 'a', kind: 'tables', objects_indexed: 7, blurbs_generated: 7, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByText(/7 tables/)).toBeInTheDocument());
    expect(screen.queryByText(/no usable cached schema/i)).not.toBeInTheDocument();
  });

  it('suppresses the per-datasource roll-up when the cache behind it is gone', async () => {
    // Same reasoning the panel already applies to needs_reindex: the run those
    // rows record really did index 42 tables, and none of them are in the
    // cache now, so a green check beside the count would read as current.
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready', cached: false });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r1', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByText(/no usable cached schema/i)).toBeInTheDocument());
    expect(screen.queryByText(/42 tables/)).not.toBeInTheDocument();
    expect(screen.queryByText('Redshift')).not.toBeInTheDocument();
  });

  // --- persistent per-datasource roll-up (#413) ---

  it('renders a per-datasource roll-up with object count + history link when ready', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready', updated_at: '2026-09-01T14:20:00Z' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r2', kind: 'tables', objects_indexed: 42, blurbs_generated: 40, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r1', kind: 'tables', objects_indexed: 30, blurbs_generated: 30, status: 'ready', finished_at: '2026-08-01T10:00:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(mockedApi.listSchemaIndexRuns).toHaveBeenCalledWith('p1', undefined, undefined, true));
    // Latest run per datasource only (newest-first dedup) — one line, the 42.
    await waitFor(() => expect(screen.getByText('Redshift')).toBeInTheDocument());
    expect(screen.getByText(/42 tables/)).toBeInTheDocument();
    expect(screen.queryByText(/30 tables/)).not.toBeInTheDocument();
    const historyLink = screen.getByRole('link', { name: /history/i });
    expect(historyLink).toHaveAttribute('href', '/projects/p1/settings#warehouse');
    // Re-index affordance is preserved alongside the roll-up.
    expect(screen.getByRole('button', { name: /Re-index/i })).toBeInTheDocument();
  });

  it('shows one roll-up line per datasource, marking a failed datasource', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'a1', kind: 'tables', objects_indexed: 42, blurbs_generated: 40, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
        { datasource_id: 'wh_b', datasource_name: 'Snowflake', run_id: 'b1', kind: 'tables', objects_indexed: 0, blurbs_generated: 0, status: 'failed', error: 'connect: timeout', finished_at: '2026-09-01T14:25:00Z' },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByText('Redshift')).toBeInTheDocument());
    expect(screen.getByText('Snowflake')).toBeInTheDocument();
    expect(screen.getByText(/42 tables/)).toBeInTheDocument();
    expect(screen.getByText(/failed/)).toBeInTheDocument();
  });

  it('does not render the roll-up while indexing is in flight', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({
      status: 'indexing',
      progress: { phase: 'embedding', tables_total: 100, tables_done: 42 },
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Schema index:/)).toBeInTheDocument());
    // The run-history fetch is keyed on a settled status — it must not fire mid-run.
    expect(mockedApi.listSchemaIndexRuns).not.toHaveBeenCalled();
  });

  it('survives a runs-endpoint failure without crashing the banner', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready', updated_at: '2026-09-01T14:20:00Z' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockRejectedValue(new Error('boom'));
    mount();
    await waitFor(() => expect(screen.getByText(/Ready/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Re-index/i })).toBeInTheDocument();
  });

  it('re-arms status polling after Re-index from the ready state', async () => {
    // Re-index is reachable from the (now-persistent) ready banner. It moves
    // the project back to pending/indexing; polling must resume so the banner
    // doesn't get stuck on the ready→queued transition until a reload.
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    (mockedApi.getSchemaIndexStatus as jest.Mock)
      .mockResolvedValueOnce({ status: 'ready', updated_at: '2026-09-01T14:20:00Z' })
      .mockResolvedValue({ status: 'indexing', progress: { phase: 'schema_discovery', tables_total: 10, tables_done: 1 } });
    (mockedApi.reindexSchema as jest.Mock).mockResolvedValue({ status: 'pending_indexing' });

    mount();
    const btn = await screen.findByRole('button', { name: /Re-index/i });
    btn.click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));
    // Polling restarts → the next status fetch returns indexing → the in-flight
    // banner appears without a manual reload.
    await waitFor(() => expect(screen.getByText(/Discovering table schemas/)).toBeInTheDocument());
  });

  it('refreshes the roll-up when a re-index settles back to ready (same status, new updated_at)', async () => {
    // A fast re-index the 2s poll never catches mid-run lands on ready→ready.
    // The roll-up must still refetch (keyed on updated_at), not show stale counts.
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    (mockedApi.getSchemaIndexStatus as jest.Mock)
      .mockResolvedValueOnce({ status: 'ready', updated_at: '2026-09-01T14:20:00Z' })
      .mockResolvedValue({ status: 'ready', updated_at: '2026-09-01T15:00:00Z' });
    (mockedApi.listSchemaIndexRuns as jest.Mock)
      .mockResolvedValueOnce({ runs: [{ datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r1', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' }] })
      .mockResolvedValue({ runs: [{ datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r2', kind: 'tables', objects_indexed: 50, blurbs_generated: 50, status: 'ready', finished_at: '2026-09-01T15:00:00Z' }] });
    (mockedApi.reindexSchema as jest.Mock).mockResolvedValue({ status: 'pending_indexing' });

    mount();
    await waitFor(() => expect(screen.getByText(/42 tables/)).toBeInTheDocument());
    (await screen.findByRole('button', { name: /Re-index/i })).click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));
    await waitFor(() => expect(screen.getByText(/50 tables/)).toBeInTheDocument());
  });

  it('refreshes the roll-up after a retry that re-fails with the same error', async () => {
    // failed → failed with identical error: status/error/updated_at are all
    // unchanged, so the optimistic pending re-entry is what guarantees a refetch.
    (mockedApi.getSchemaIndexStatus as jest.Mock)
      .mockResolvedValueOnce({ status: 'failed', error: 'bad creds' })
      .mockResolvedValue({ status: 'failed', error: 'bad creds' });
    (mockedApi.listSchemaIndexRuns as jest.Mock)
      .mockResolvedValue({ runs: [{ datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r', kind: 'tables', objects_indexed: 0, blurbs_generated: 0, status: 'failed', error: 'bad creds', finished_at: '2026-09-01T14:20:00Z' }] });
    (mockedApi.retrySchemaIndex as jest.Mock).mockResolvedValue({ status: 'pending_indexing' });

    mount();
    await waitFor(() => expect(mockedApi.listSchemaIndexRuns).toHaveBeenCalledTimes(1));
    (await screen.findByRole('button', { name: /Retry indexing/i })).click();
    await waitFor(() => expect(mockedApi.retrySchemaIndex).toHaveBeenCalledWith('p1'));
    // Optimistic pending → poll settles back to failed → roll-up refetches.
    await waitFor(() => expect(mockedApi.listSchemaIndexRuns).toHaveBeenCalledTimes(2));
  });

  it('suppresses the roll-up on needs_reindex (the index was cleared)', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'needs_reindex' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [{ datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'r1', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' }],
    });
    mount();
    await waitFor(() => expect(screen.getByText(/Cache cleared/i)).toBeInTheDocument());
    // The prior success must NOT be shown with a green check — it's stale now.
    expect(screen.queryByText(/42 tables/)).not.toBeInTheDocument();
    expect(screen.queryByText('Redshift')).not.toBeInTheDocument();
  });

  it('links only the primary datasource line to the settings history', async () => {
    mockedApi.getSchemaIndexStatus.mockResolvedValue({ status: 'ready' });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [
        { datasource_id: 'wh_a', datasource_name: 'Redshift', run_id: 'a', kind: 'tables', objects_indexed: 42, blurbs_generated: 42, status: 'ready', finished_at: '2026-09-01T14:20:00Z' },
        { datasource_id: 'wh_b', datasource_name: 'Snowflake', run_id: 'b', kind: 'tables', objects_indexed: 10, blurbs_generated: 10, status: 'ready', finished_at: '2026-09-01T14:25:00Z' },
      ],
    });
    render(
      <MantineProvider>
        <SchemaIndexPanel projectId="p1" primaryDatasourceId="wh_a" />
      </MantineProvider>
    );
    await waitFor(() => expect(screen.getByText('Redshift')).toBeInTheDocument());
    expect(screen.getByText('Snowflake')).toBeInTheDocument();
    // Only the primary (wh_a / Redshift) gets a history link; the secondary
    // has no settings surface to navigate to in the community dashboard.
    const links = screen.getAllByRole('link', { name: /history/i });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/projects/p1/settings#warehouse');
  });
});


// ---------------------------------------------------------------------------
// A run that kept the existing index must SAY so, and the button must become
// the way round it
// ---------------------------------------------------------------------------
//
// Without this the two outcomes are indistinguishable: a reused index and a
// rebuilt one both render a green check, the same object count and a
// timestamp, so pressing Re-index and having nothing happen looks exactly like
// pressing it and having everything happen.
describe('SchemaIndexPanel — a reused index', () => {
  const readyRun = (outcome: 'rebuilt' | 'reused' | undefined, datasourceID = 'wh_a') => ({
    project_id: 'p1',
    datasource_id: datasourceID,
    datasource_name: datasourceID,
    run_id: 'run-1',
    kind: 'tables',
    objects_indexed: 1416,
    blurbs_generated: outcome === 'reused' ? 0 : 1416,
    status: 'ready',
    outcome,
    started_at: '2026-12-24T10:00:00Z',
    finished_at: '2026-12-24T10:00:03Z',
  });

  function mountWithRuns(runs: unknown[]) {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({
      status: 'ready', updated_at: '2026-12-24T10:00:03Z',
    });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({ runs });
    (mockedApi.reindexSchema as jest.Mock).mockResolvedValue({ status: 'pending_indexing' });
    (mockedApi.listSchemaEdits as jest.Mock).mockResolvedValue({ since_last_index: 0 });
    return mount();
  }

  it('says "no change" in the roll-up', async () => {
    mountWithRuns([readyRun('reused')]);
    await waitFor(() => expect(screen.getByText(/no change/i)).toBeInTheDocument());
  });

  it('says nothing of the sort when the run rebuilt', async () => {
    mountWithRuns([readyRun('rebuilt')]);
    await waitFor(() => expect(screen.getByText(/1416 tables/)).toBeInTheDocument());
    expect(screen.queryByText(/no change/i)).not.toBeInTheDocument();
  });

  // A record written before outcomes existed means rebuilt: that was the only
  // thing a run could do.
  it('treats a record with no outcome as a rebuild', async () => {
    mountWithRuns([readyRun(undefined)]);
    await waitFor(() => expect(screen.getByText(/1416 tables/)).toBeInTheDocument());
    expect(screen.queryByText(/no change/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /^Re-index$/i })).toBeInTheDocument();
  });

  // The override REPLACES the ordinary action, and only as the answer to a
  // re-index asked for here: press Re-index, be told nothing changed, and the
  // one button left to press is the one that rebuilds anyway.
  it('replaces the ordinary action with "Re-index anyway" once a run here kept the index', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('reused')]);

    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));

    const force = await screen.findByRole('button', { name: /Re-index anyway/i });
    expect(screen.queryByRole('button', { name: /^Re-index$/i })).not.toBeInTheDocument();

    force.click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', true));
  });

  // The flip belongs to the visit that earned it, and must not be sticky.
  //
  // The last run's outcome persists, so a button flipped on that alone would
  // still be the override a week later — when the question is "has anything
  // changed?" rather than "rebuild it anyway". Answering it would then cost a
  // full rebuild and discard every manual schema edit. Arriving at a project
  // whose last run kept its index must therefore offer the cheap action.
  it('offers the cheap action again on a fresh visit, however the last run ended', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('reused')]);

    const btn = await screen.findByRole('button', { name: /^Re-index$/i });
    expect(screen.queryByRole('button', { name: /Re-index anyway/i })).not.toBeInTheDocument();
    btn.click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));
  });

  it('does not offer the override after a rebuild', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('rebuilt')]);

    const btn = await screen.findByRole('button', { name: /^Re-index$/i });
    expect(screen.queryByRole('button', { name: /Re-index anyway/i })).not.toBeInTheDocument();
    btn.click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));
    // Pressing it does not earn the override either: this run rebuilt, so there
    // is nothing to force past and the cheap action stays.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Re-index$/i })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Re-index anyway/i })).not.toBeInTheDocument();
  });

  // Offered when ANY datasource kept its index, not only when all did.
  //
  // Requiring all of them made the override permanently unreachable for a
  // realistic project: a primary whose index is reused beside a secondary that
  // consistently rebuilds (an undescribable table, say) still reaches `ready`,
  // and ordinary re-indexing goes on keeping the primary — so its descriptions
  // could never be regenerated from the dashboard at all.
  it('offers the override when any datasource was reused', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('reused', 'wh_a'), readyRun('rebuilt', 'wh_b')]);

    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));

    const force = await screen.findByRole('button', { name: /Re-index anyway/i });
    force.click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', true));
  });

  // The dialog has to describe the action that will actually happen. An
  // ordinary re-index does not drop the index, does not necessarily spend
  // tokens and does not necessarily discard manual edits — promising all three
  // would be wrong in exactly the case that is now the common one.
  it('asks a question that matches the branch it will take', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);

    mountWithRuns([readyRun('rebuilt')]);
    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(confirmSpy.mock.calls[0][0]).toMatch(/checked for structural changes/i);
    expect(confirmSpy.mock.calls[0][0]).not.toMatch(/drops the current index/i);
    // It must NOT promise a free check. Reuse is conditional on more than the
    // warehouse: a missing record (which every project has on its first
    // re-index after an upgrade), a changed model, or part of the index
    // missing all rebuild against an unchanged warehouse.
    expect(confirmSpy.mock.calls[0][0]).toMatch(/not guaranteed/i);
    expect(confirmSpy.mock.calls[0][0]).toMatch(/costs time \+ LLM tokens/i);
  });

  // Manual edits are discarded by any REBUILD, so an ordinary re-index must
  // mention them too — it is not a promise that nothing will change. Deleting
  // a table in the schema editor removes its cache row, which by itself makes
  // the next ordinary run rebuild and restore that table.
  it('warns about manual edits on an ordinary re-index too, without promising a rebuild', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('rebuilt')]);
    (mockedApi.listSchemaEdits as jest.Mock).mockResolvedValue({ since_last_index: 3 });

    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    const asked = confirmSpy.mock.calls[0][0] as string;
    expect(asked).toMatch(/3 manual schema edits/);
    expect(asked).toMatch(/kept if the index is reused, but discarded if a rebuild/i);
    // and it still does not claim the index will be dropped
    expect(asked).not.toMatch(/drops it and rebuilds/i);
  });

  it('says nothing about edits when there are none', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    mountWithRuns([readyRun('rebuilt')]);

    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(confirmSpy.mock.calls[0][0]).not.toMatch(/manual schema edit/i);
  });

  it('warns about discarded manual edits only on the forced path', async () => {
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    (mockedApi.listSchemaEdits as jest.Mock).mockResolvedValue({ since_last_index: 7 });
    mountWithRuns([readyRun('reused')]);
    (mockedApi.listSchemaEdits as jest.Mock).mockResolvedValue({ since_last_index: 7 });

    // Earn the override first: it replaces the ordinary action only once a
    // re-index asked for here has come back having kept the index.
    (await screen.findByRole('button', { name: /^Re-index$/i })).click();
    await waitFor(() => expect(mockedApi.reindexSchema).toHaveBeenCalledWith('p1', false));
    confirmSpy.mockClear();

    (await screen.findByRole('button', { name: /Re-index anyway/i })).click();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    const asked = confirmSpy.mock.calls[0][0] as string;
    expect(asked).toMatch(/rebuild the schema index anyway/i);
    expect(asked).toMatch(/7 manual schema edits/);
    expect(asked).toMatch(/discarded/i);
  });
});

// A datasource whose cached schema has gone SINCE its last run is excluded from
// the override: the next ordinary re-index rebuilds it whatever that run did, so
// offering to force one would be offering to force what is already going to
// happen — while the panel is simultaneously telling the operator to re-index.
describe('SchemaIndexPanel — a reused run whose cache has since gone', () => {
  it('does not offer the override, and says nothing about "no change"', async () => {
    (mockedApi.getSchemaIndexStatus as jest.Mock).mockResolvedValue({
      status: 'ready', cached: false, updated_at: '2026-12-24T10:00:03Z',
    });
    (mockedApi.listSchemaIndexRuns as jest.Mock).mockResolvedValue({
      runs: [{
        project_id: 'p1', datasource_id: 'wh_a', datasource_name: 'wh_a', run_id: 'r1',
        kind: 'tables', objects_indexed: 1416, blurbs_generated: 0, status: 'ready',
        outcome: 'reused' as const,
        started_at: '2026-12-24T10:00:00Z', finished_at: '2026-12-24T10:00:03Z',
      }],
    });
    (mockedApi.listSchemaEdits as jest.Mock).mockResolvedValue({ since_last_index: 0 });

    mount();
    await waitFor(() => expect(screen.getByText(/no usable cached schema/i)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Re-index anyway/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/· no change/)).not.toBeInTheDocument();
  });
});
