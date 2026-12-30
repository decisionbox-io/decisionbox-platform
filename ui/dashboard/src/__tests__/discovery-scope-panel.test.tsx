/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import DiscoveryScopePanel from '@/components/projects/DiscoveryScopePanel';
import { DiscoveryScope, discoveryScopeApi } from '@/lib/discovery-scope-api';

jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/lib/discovery-scope-api', () => ({
  ...jest.requireActual('@/lib/discovery-scope-api'),
  discoveryScopeApi: { get: jest.fn(), put: jest.fn() },
}));

const mGet = discoveryScopeApi.get as jest.Mock;
const mPut = discoveryScopeApi.put as jest.Mock;

function renderPanel(warehouseId?: string, allTables: string[] = []) {
  return render(
    <MantineProvider>
      <DiscoveryScopePanel projectId="p1" allTables={allTables} canEdit warehouseId={warehouseId} />
    </MantineProvider>,
  );
}

const scope = (over: Partial<DiscoveryScope>): DiscoveryScope => ({
  project_id: 'p1', mode: 'none', tables: [], created_at: '', updated_at: '', ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('DiscoveryScopePanel per-datasource load failures (#306)', () => {
  it('a failed scope load shows the error and leaves Save disabled (no stale selection)', async () => {
    mGet.mockRejectedValueOnce(new Error('mongo down'));
    renderPanel('wh_pg');
    expect(await screen.findByText('mongo down')).toBeInTheDocument();
    // Reset to none → no table picker, and Save is not dirty → disabled.
    expect(screen.getByTestId('mode-none')).toBeChecked();
    expect(screen.getByTestId('scope-save-button')).toBeDisabled();
  });

  it('switching to a datasource whose load fails clears the previous selection (no cross-datasource PUT)', async () => {
    // First datasource loads an allow-list of two tables.
    mGet.mockResolvedValueOnce(scope({ warehouse_id: 'wh_a', mode: 'allow', tables: ['public.orders', 'public.customers'] }));
    const { rerender } = render(
      <MantineProvider>
        <DiscoveryScopePanel projectId="p1" allTables={['public.orders', 'public.customers']} canEdit warehouseId="wh_a" />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());

    // Switch to a second datasource whose load fails.
    mGet.mockRejectedValueOnce(new Error('unreachable'));
    rerender(
      <MantineProvider>
        <DiscoveryScopePanel projectId="p1" allTables={[]} canEdit warehouseId="wh_b" />
      </MantineProvider>,
    );

    expect(await screen.findByText('unreachable')).toBeInTheDocument();
    // The stale allow + 2 tables from wh_a must NOT carry over to wh_b.
    expect(screen.getByTestId('mode-none')).toBeChecked();
    expect(screen.getByTestId('mode-allow')).not.toBeChecked();
    expect(screen.getByTestId('scope-save-button')).toBeDisabled();
    expect(mGet).toHaveBeenLastCalledWith('p1', 'wh_b');
  });

  it('a save that resolves after a datasource switch does not clobber the new datasource', async () => {
    const user = userEvent.setup();
    // wh_a loads an allow-list; add a table so the form is dirty and Save enables.
    mGet.mockResolvedValueOnce(scope({ warehouse_id: 'wh_a', mode: 'allow', tables: ['public.orders'] }));
    const { rerender } = render(
      <MantineProvider>
        <DiscoveryScopePanel projectId="p1" allTables={['public.orders', 'public.extra']} canEdit warehouseId="wh_a" />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    await user.click(screen.getByRole('checkbox', { name: 'public.extra' }));

    // Hold the PUT open so we can switch datasource mid-flight.
    let resolvePut: (v: DiscoveryScope) => void = () => {};
    mPut.mockReturnValueOnce(new Promise<DiscoveryScope>((res) => { resolvePut = res; }));
    await user.click(screen.getByTestId('scope-save-button'));
    expect(mPut).toHaveBeenCalledWith('p1', { mode: 'allow', tables: ['public.orders', 'public.extra'] }, 'wh_a');

    // Switch to wh_b (loads a clean none scope) while wh_a's save is still open.
    mGet.mockResolvedValueOnce(scope({ warehouse_id: 'wh_b', mode: 'none', tables: [] }));
    rerender(
      <MantineProvider>
        <DiscoveryScopePanel projectId="p1" allTables={[]} canEdit warehouseId="wh_b" />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-none')).toBeChecked());

    // Now the stale wh_a save resolves — it must NOT overwrite wh_b's state.
    await act(async () => {
      resolvePut(scope({ warehouse_id: 'wh_a', mode: 'allow', tables: ['public.orders', 'public.extra'] }));
    });
    expect(screen.getByTestId('mode-none')).toBeChecked();
    expect(screen.getByTestId('mode-allow')).not.toBeChecked();
  });
});

describe('DiscoveryScopePanel warehouse table list (#500)', () => {
  function renderWith(props: {
    allTables?: string[]; tablesLoading?: boolean; tablesError?: string | null;
  }) {
    return render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={props.allTables ?? []}
          tablesLoading={props.tablesLoading}
          tablesError={props.tablesError}
          canEdit
        />
      </MantineProvider>,
    );
  }

  it('offers warehouse tables the saved allow-scope excludes, so it can be widened', async () => {
    // The picker's universe is the warehouse's catalogue unioned with the saved
    // scope. Before the fix allTables was the indexed set, which on a scoped
    // project IS the scope — so there was nothing left to tick.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: ['public.orders', 'public.customers', 'public.payments'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: 'public.orders' })).toBeChecked();
    const customers = screen.getByRole('checkbox', { name: 'public.customers' });
    expect(customers).toBeInTheDocument();
    expect(customers).not.toBeChecked();

    // Ticking an excluded table is the whole point — Save must enable.
    await userEvent.setup().click(customers);
    expect(screen.getByTestId('scope-save-button')).toBeEnabled();
  });

  it('flags a scoped table the warehouse no longer reports, and keeps it checked', async () => {
    // A renamed or dropped table stays in the picker so the next save doesn't
    // quietly discard it; without the marker, an entry that is checked yet
    // absent from the effective-set preview below reads as a bug.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders', 'public.old_events'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: /public\.old_events/ })).toBeChecked();
    const flags = screen.getAllByTestId('scope-table-missing');
    expect(flags).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /public\.orders/ }))
      .not.toHaveAccessibleName(/not in the warehouse listing/);
  });

  it('flags nothing while no warehouse list has arrived', async () => {
    // With no catalogue to compare against, every selected entry would be
    // flagged — which says nothing true about the warehouse.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], tablesError: 'warehouse unreachable' });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: 'public.orders' })).toBeChecked();
    expect(screen.queryByTestId('scope-table-missing')).not.toBeInTheDocument();
  });

  it('flags nothing for a dataset the listing skipped', async () => {
    // The agent skips a dataset it cannot list and still reports success when
    // another one listed, so allTables can be partial. Calling the skipped
    // dataset's tables gone would invite unticking a deny entry that is still
    // there.
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['staging.events', 'public.old_events'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'] }); // no staging.* at all

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: /staging\.events/ })).toBeChecked();
    // public WAS listed, so public.old_events is genuinely gone — exactly one flag.
    const flags = screen.getAllByTestId('scope-table-missing');
    expect(flags).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /staging\.events/ }))
      .not.toHaveAccessibleName(/not in the warehouse listing/);
  });

  it('a successful empty listing is an empty warehouse, not an unknown one', async () => {
    // The warehouse answered: it has no tables. Nothing would be indexed, so
    // the preview must say that rather than presenting the saved names as the
    // effective set.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], tablesLoading: false, tablesError: null });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('effective-set-preview'))
      .toHaveTextContent('No tables from this data source would be considered');
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('0 of 0');
    // Still no missing-table flag: no dataset was listed, so nothing is known
    // to have been dropped as opposed to unlistable.
    expect(screen.queryByTestId('scope-table-missing')).not.toBeInTheDocument();
  });

  it('shows the listing indicator even when saved scope rows already render', async () => {
    // An existing allow scope's saved rows fill the picker before the catalogue
    // arrives. Hiding the indicator behind them leaves exactly the symptom this
    // page fixes: a picker that looks complete while showing only the scope.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], tablesLoading: true });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: 'public.orders' })).toBeInTheDocument();
    expect(screen.getByTestId('scope-tables-loading')).toBeInTheDocument();
  });

  it('while listing, the allow preview is labelled a selection, not an effective set', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], tablesLoading: true });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    const card = screen.getByTestId('effective-set-preview');
    expect(card).toHaveTextContent('1 listed');
    expect(card).toHaveTextContent(/Still listing/);
    expect(card).toHaveTextContent('only the listed tables');
    expect(card).not.toHaveTextContent('No tables from this data source would be considered');
  });

  it('a failed enumeration says the scope can be narrowed but not widened', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], tablesError: 'warehouse unreachable' });

    const alert = await screen.findByTestId('scope-tables-error');
    expect(alert).toHaveTextContent('warehouse unreachable');
    expect(alert).toHaveTextContent(/remove tables but not add one/);
    // Narrowing still works.
    await userEvent.setup().click(screen.getByRole('checkbox', { name: /public\.orders/ }));
    expect(screen.getByRole('checkbox', { name: /public\.orders/ })).not.toBeChecked();
  });

  it('unticking a saved table keeps its row, so the edit can be undone', async () => {
    // With no warehouse list the picker's universe would otherwise be just the
    // selection, and unticking an entry would delete its row — leaving a reload
    // as the only way back. The saved scope is the floor.
    const user = userEvent.setup();
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders', 'public.customers'] }));
    renderWith({ allTables: [], tablesError: 'warehouse unreachable' });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    await user.click(screen.getByRole('checkbox', { name: /public\.orders/ }));
    const row = screen.getByRole('checkbox', { name: /public\.orders/ });
    expect(row).toBeInTheDocument();
    expect(row).not.toBeChecked();
    await user.click(row);
    expect(screen.getByRole('checkbox', { name: /public\.orders/ })).toBeChecked();
  });

  it('shows the listing state instead of "No tables match" while enumerating', async () => {
    // The listing is a live warehouse call; an empty picker with no explanation
    // reads as "this warehouse has no tables".
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: [] }));
    renderWith({ allTables: [], tablesLoading: true });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-tables-loading')).toBeInTheDocument();
    expect(screen.queryByText('No tables match.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scope-tables-error')).not.toBeInTheDocument();
  });

  it('settles on "No tables match" once the listing is done and empty', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: [] }));
    renderWith({ allTables: [], tablesLoading: false });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByText('No tables match.')).toBeInTheDocument();
    expect(screen.queryByTestId('scope-tables-loading')).not.toBeInTheDocument();
  });

  it('the picker error does not render in None mode (there is no picker)', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'none', tables: [] }));
    renderWith({ allTables: [], tablesError: 'warehouse unreachable' });

    await waitFor(() => expect(screen.getByTestId('mode-none')).toBeChecked());
    expect(screen.queryByTestId('scope-tables-error')).not.toBeInTheDocument();
  });
});

describe('DiscoveryScopePanel partial enumeration (#500)', () => {
  function renderWith(props: {
    allTables?: string[]; unlistedDatasets?: string[];
    tablesLoading?: boolean; tablesError?: string | null;
  }) {
    return render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={props.allTables ?? []}
          unlistedDatasets={props.unlistedDatasets}
          tablesLoading={props.tablesLoading}
          tablesError={props.tablesError}
          canEdit
        />
      </MantineProvider>,
    );
  }

  it('names the schemas it could not read, and keeps the rest usable', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    const alert = screen.getByTestId('scope-unlisted-datasets');
    expect(alert).toHaveTextContent('staging');
    // The datasets that DID list are still offered — a partial picker beats none.
    expect(screen.getByRole('checkbox', { name: 'public.customers' })).toBeInTheDocument();
  });

  it('never calls a table gone because its own schema went unread', async () => {
    // This is the deny-mode trap: labelling staging.events "not in warehouse"
    // reads as an invitation to untick a deny entry that is still there.
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['staging.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    expect(screen.getByRole('checkbox', { name: /staging\.events/ })).toBeChecked();
    expect(screen.queryByTestId('scope-table-missing')).not.toBeInTheDocument();
  });

  it('still flags a dropped table in a schema that did list', async () => {
    // The marker must survive the guard: public listed, so public.old_events is
    // genuinely gone even though staging could not be read.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.old_events', 'staging.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getAllByTestId('scope-table-missing')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /public\.old_events/ }))
      .toHaveAccessibleName(/not in the warehouse listing/);
  });

  it('a failed listing shows its own alert, not the partial-catalogue one', async () => {
    // Nothing listed, so there is nothing to attribute to a specific schema.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: [], unlistedDatasets: [], tablesError: 'warehouse unreachable' });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-tables-error')).toBeInTheDocument();
    expect(screen.queryByTestId('scope-unlisted-datasets')).not.toBeInTheDocument();
  });

  it('a complete catalogue shows no partial-enumeration alert', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'], unlistedDatasets: [] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.queryByTestId('scope-unlisted-datasets')).not.toBeInTheDocument();
  });
});

describe('DiscoveryScopePanel preview authority (#500, review round 2)', () => {
  function renderWith(props: {
    allTables?: string[]; unlistedDatasets?: string[];
    tablesLoading?: boolean; tablesError?: string | null;
  }) {
    return render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={props.allTables ?? []}
          unlistedDatasets={props.unlistedDatasets}
          tablesLoading={props.tablesLoading}
          tablesError={props.tablesError}
          canEdit
        />
      </MantineProvider>,
    );
  }

  it('does not claim an empty effective set when a selected table was unverifiable', async () => {
    // allow { staging.events }, staging unread: the effective set computed over
    // what DID list is empty, but nothing verified staging.events. Saying
    // "nothing would be considered" is a claim the listing cannot support.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['staging.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    const card = screen.getByTestId('effective-set-preview');
    expect(card).not.toHaveTextContent('No tables from this data source would be considered');
    expect(screen.getByTestId('scope-preview-incomplete')).toHaveTextContent(/couldn’t be read \(staging\)/);
    // Shown as a selection, not as a verified effective set.
    expect(card).toHaveTextContent('1 listed');
  });

  it('stays authoritative when the unread schema holds nothing selected', async () => {
    // allow { public.orders }, staging unread: the effective set is drawn from
    // the selection and every selected table's schema was read, so the preview
    // is exact — calling it incomplete would understate what we know.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['public.orders'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.queryByTestId('scope-preview-incomplete')).not.toBeInTheDocument();
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('1 of 2');
  });

  it('deny mode is never authoritative on a partial listing', async () => {
    // Deny draws its effective set from the WHOLE catalogue, so any unread
    // schema leaves the "all tables" half unknown.
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['public.orders'] }));
    renderWith({ allTables: ['public.orders', 'public.customers'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    expect(screen.getByTestId('scope-preview-incomplete')).toBeInTheDocument();
  });

  it('none mode says the catalogue is partial even with no picker to say it on', async () => {
    // The picker's own notice lives inside the allow/deny branch, so in None
    // mode the preview card is the only place this can be said.
    mGet.mockResolvedValueOnce(scope({ mode: 'none', tables: [] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-none')).toBeChecked());
    expect(screen.queryByTestId('scope-unlisted-datasets')).not.toBeInTheDocument();
    expect(screen.getByTestId('scope-preview-incomplete')).toHaveTextContent(/couldn’t be read \(staging\)/);
  });

  it('distinguishes a partial catalogue from an unreachable one in the preview', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['public.orders'] }));
    renderWith({ allTables: [], unlistedDatasets: [], tablesError: 'warehouse unreachable' });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    const alert = screen.getByTestId('scope-preview-incomplete');
    expect(alert).toHaveTextContent(/couldn’t be loaded/);
    expect(alert).not.toHaveTextContent(/couldn’t be read/);
  });

  it("the marker reports what the listing showed, not why", async () => {
    // A deployment-level filter runs on the live listing too, so an omitted
    // table may still exist. "not in warehouse" would read, in deny mode, as an
    // invitation to drop an entry that is still needed.
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['public.hidden'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: [] });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    const flag = screen.getByTestId('scope-table-missing');
    expect(flag).toHaveTextContent('not in the warehouse listing');
    expect(flag).not.toHaveTextContent(/^not in warehouse$/);
  });
});

describe('DiscoveryScopePanel three-part names (#500, review round 3)', () => {
  // BigQuery's RefQualifier emits "data-project.dataset.table" for a
  // cross-project data source, while the server reports unreadable datasets by
  // their bare configured names. Read the dataset as a prefix and the two never
  // meet — on exactly the warehouses this page exists for.
  function renderWith(props: { allTables?: string[]; unlistedDatasets?: string[] }) {
    return render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={props.allTables ?? []}
          unlistedDatasets={props.unlistedDatasets}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
  }

  it('matches an unread dataset against a three-part table name', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['dbx.staging.events'] }));
    renderWith({ allTables: ['dbx.analytics.sessions'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    // The only selected table lives in the dataset that went unread, so the
    // preview cannot claim an empty effective set.
    expect(screen.getByTestId('scope-preview-incomplete')).toHaveTextContent(/staging/);
    expect(screen.getByTestId('effective-set-preview'))
      .not.toHaveTextContent('No tables from this data source would be considered');
  });

  it('does not flag a three-part table whose dataset went unread', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['dbx.staging.events'] }));
    renderWith({ allTables: ['dbx.analytics.sessions'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    expect(screen.queryByTestId('scope-table-missing')).not.toBeInTheDocument();
  });

  it('still flags a three-part table whose dataset did list', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['dbx.analytics.dropped'] }));
    renderWith({ allTables: ['dbx.analytics.sessions'], unlistedDatasets: [] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-table-missing')).toBeInTheDocument();
  });

  it('keeps the two-part reading working alongside it', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['staging.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['staging'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-preview-incomplete')).toHaveTextContent(/staging/);
  });
});

describe('DiscoveryScopePanel empty allow draft (#500, review round 4)', () => {
  it('does not present every table as the effective set of an unticked allow draft', async () => {
    // effectiveTables treats an empty allow list as a pass-through, so the
    // preview said "3 of 3" next to a Save button disabled for having no
    // tables picked. Two halves of the same card contradicting each other.
    const user = userEvent.setup();
    mGet.mockResolvedValueOnce(scope({ mode: 'none', tables: [] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={['public.orders', 'public.customers', 'public.payments']}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-none')).toBeChecked());
    await user.click(screen.getByTestId('mode-allow'));

    const card = screen.getByTestId('effective-set-preview');
    expect(screen.getByTestId('scope-preview-draft')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('3 of 3');
    expect(card).not.toHaveTextContent('public.payments');
    // Save agrees: not a scope yet.
    expect(screen.getByTestId('scope-save-button')).toBeDisabled();

    // Ticking one table turns it into a real effective set.
    await user.click(screen.getByRole('checkbox', { name: 'public.orders' }));
    expect(screen.queryByTestId('scope-preview-draft')).not.toBeInTheDocument();
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('1 of 3');
  });

  it('deny mode with nothing ticked still previews every table, which is true', async () => {
    // Deny's pass-through is correct: deny nothing, consider everything. Only
    // allow's empty case was making a claim the draft could not support.
    const user = userEvent.setup();
    mGet.mockResolvedValueOnce(scope({ mode: 'none', tables: [] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={['public.orders', 'public.customers']}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-none')).toBeChecked());
    await user.click(screen.getByTestId('mode-deny'));

    expect(screen.queryByTestId('scope-preview-draft')).not.toBeInTheDocument();
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('2 of 2');
  });
});

describe('DiscoveryScopePanel dotted schema names (#500, review round 5)', () => {
  function renderWith(props: { allTables?: string[]; unlistedDatasets?: string[] }) {
    return render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={props.allTables ?? []}
          unlistedDatasets={props.unlistedDatasets}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
  }

  it('treats a table in a dot-containing unread schema as unverified', async () => {
    // A quoted SQL schema can hold a literal dot. datasetOf can't see it —
    // "metrics.archive.events" splits to "archive" — so the preview would have
    // called itself complete over a schema it never read.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['metrics.archive.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['metrics.archive'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-preview-incomplete'))
      .toHaveTextContent(/couldn’t be read \(metrics\.archive\)/);
    expect(screen.getByTestId('effective-set-preview'))
      .not.toHaveTextContent('No tables from this data source would be considered');
  });

  it('does not flag a table in a dot-containing unread schema as missing', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'deny', tables: ['metrics.archive.events'] }));
    renderWith({ allTables: ['public.orders'], unlistedDatasets: ['metrics.archive'] });

    await waitFor(() => expect(screen.getByTestId('mode-deny')).toBeChecked());
    expect(screen.queryByTestId('scope-table-missing')).not.toBeInTheDocument();
  });

  it('a schema whose name merely shares a prefix is not treated as unread', async () => {
    // "metrics" unread must not drag in "metrics_archive.events" — the test is
    // a schema boundary, not a string prefix.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['metrics_archive.events'] }));
    renderWith({ allTables: ['metrics_archive.events'], unlistedDatasets: ['metrics'] });

    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('1 of 1');
    expect(screen.queryByTestId('scope-preview-incomplete')).not.toBeInTheDocument();
  });
});

describe('DiscoveryScopePanel confirmed names beat schema inference (#500, review round 7)', () => {
  it('a table the catalogue returned is verified even if a prefix schema went unread', async () => {
    // "sales" unreadable, "sales.us" readable and returning sales.us.orders.
    // The prefix heuristic exists for dotted schema names, but it must not
    // unsay a name the catalogue actually came back with.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['sales.us.orders'] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={['sales.us.orders', 'sales.us.returns']}
          unlistedDatasets={['sales']}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    // Confirmed, so the preview is authoritative for this selection.
    expect(screen.queryByTestId('scope-preview-incomplete')).not.toBeInTheDocument();
    expect(screen.getByTestId('effective-set-preview')).toHaveTextContent('1 of 2');
  });

  it('an unconfirmed table under an unread prefix schema is still unverified', async () => {
    // The guard is "confirmed beats inference", not "drop the inference".
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: ['sales.eu.orders'] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1"
          allTables={['sales.us.orders']}
          unlistedDatasets={['sales']}
          tablesLoading={false}
          tablesError={null}
          canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.getByTestId('scope-preview-incomplete')).toHaveTextContent(/sales/);
  });
});

describe('DiscoveryScopePanel large catalogues (#500, review round 9)', () => {
  const many = Array.from({ length: 600 }, (_, i) => `public.t${String(i).padStart(4, '0')}`);

  it('caps the rows it paints and says how many are hidden', async () => {
    // The catalogue is the whole warehouse now, and "5 000 tables, I care about
    // 30" is this feature's own use case. One checkbox per table means every
    // toggle re-renders all of them.
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: [] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1" allTables={many} tablesLoading={false} tablesError={null} canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());

    const boxes = screen.getAllByTestId('scope-table-checkbox');
    expect(boxes.length).toBeLessThan(many.length);
    expect(boxes.length).toBe(200);
    expect(screen.getByTestId('scope-rows-capped')).toHaveTextContent('400 more tables not shown');
  });

  it('keeps every ticked table visible however far down the catalogue it is', async () => {
    // A cap that hid part of the scope being edited would be worse than the
    // performance problem it solves.
    const deep = ['public.t0500', 'public.t0599'];
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: deep }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1" allTables={many} tablesLoading={false} tablesError={null} canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());

    for (const t of deep) {
      expect(screen.getByRole('checkbox', { name: t })).toBeChecked();
    }
    expect(screen.getAllByTestId('scope-table-checkbox')).toHaveLength(200);
  });

  it('search still spans the whole catalogue, not just the painted rows', async () => {
    const user = userEvent.setup();
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: [] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1" allTables={many} tablesLoading={false} tablesError={null} canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());

    // t0599 is far past the cap; the filter must still reach it.
    await user.type(screen.getByPlaceholderText('Filter tables…'), 't0599');
    expect(screen.getByRole('checkbox', { name: 'public.t0599' })).toBeInTheDocument();
    expect(screen.queryByTestId('scope-rows-capped')).not.toBeInTheDocument();
  });

  it('a catalogue under the cap shows no hidden-rows note', async () => {
    mGet.mockResolvedValueOnce(scope({ mode: 'allow', tables: [] }));
    render(
      <MantineProvider>
        <DiscoveryScopePanel
          projectId="p1" allTables={['public.orders', 'public.customers']}
          tablesLoading={false} tablesError={null} canEdit
        />
      </MantineProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('mode-allow')).toBeChecked());
    expect(screen.queryByTestId('scope-rows-capped')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('scope-table-checkbox')).toHaveLength(2);
  });
});
