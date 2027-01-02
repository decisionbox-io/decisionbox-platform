/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import DiscoveryScopePage from '@/app/projects/[id]/discovery-scope/page';
import { discoveryScopeApi } from '@/lib/discovery-scope-api';
import { warehousesApi } from '@/lib/warehouses-api';

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => ({ get: () => null, toString: () => '' }),
}));
// Saving the scope is project.edit.
let mockMayEdit = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => perm !== 'project.edit' || mockMayEdit }),
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/features/FeatureUpgrade', () => ({
  __esModule: true,
  default: ({ featureKey }: { featureKey: string }) => <div>upgrade:{featureKey}</div>,
}));
// Stub the panel so we can read the warehouseId prop the page threads down.
jest.mock('@/components/projects/DiscoveryScopePanel', () => ({
  __esModule: true,
  default: ({ warehouseId, allTables, unlistedDatasets, tablesLoading, tablesError, canEdit }: {
    warehouseId?: string; allTables: string[]; unlistedDatasets?: string[];
    tablesLoading?: boolean; tablesError?: string | null; canEdit?: boolean;
  }) => (
    <div
      data-testid="panel"
      data-can-edit={String(!!canEdit)}
      data-warehouse={warehouseId ?? 'PRIMARY'}
      data-tables={allTables.join(',')}
      data-unlisted={(unlistedDatasets ?? []).join(',')}
      data-tables-loading={String(!!tablesLoading)}
      data-tables-error={tablesError ?? ''}
    />
  ),
}));
jest.mock('@/lib/discovery-scope-api', () => ({
  discoveryScopeApi: { listAvailableTables: jest.fn().mockResolvedValue({ tables: [], unlistedDatasets: [] }) },
}));
jest.mock('@/lib/warehouses-api', () => ({ warehousesApi: { list: jest.fn() } }));

let mockFeat: { enabled: boolean; loading: boolean };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => mockFeat,
}));

// Mantine's Select scrolls the active option into view when the dropdown opens;
// jsdom has no scrollIntoView, so polyfill it or the options never render.
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const mList = warehousesApi.list as jest.Mock;
const mTables = discoveryScopeApi.listAvailableTables as jest.Mock;

function renderPage() {
  return render(
    <MantineProvider>
      <DiscoveryScopePage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mTables.mockReset();
  mTables.mockResolvedValue({ tables: [], unlistedDatasets: [] });
  mockFeat = { enabled: true, loading: false };
});

describe('DiscoveryScopePage per-datasource selector', () => {
  it('multi-warehouse → shows the selector and names the primary by its own id', async () => {
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    renderPage();

    // On a multi-datasource project the primary is named by its own id, not left
    // to the server's "primary" alias — another operator can move that alias
    // while this page is open, and the scope would then be read and saved on a
    // datasource the picker isn't showing.
    expect(await screen.findByTestId('scope-datasource-select')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_mssql'),
    );
    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', 'wh_mssql', 'warehouse'));
    // And exactly once: the page waits for the datasource list before fetching,
    // so there is no un-scoped first call to supersede. This one enumerates the
    // customer's warehouse.
    expect(mTables).not.toHaveBeenCalledWith('p1', undefined, 'warehouse');
    expect(mTables).toHaveBeenCalledTimes(1);
  });

  it('single-warehouse → no selector, scopes to the primary implicitly (no warehouse_id)', async () => {
    mList.mockResolvedValue({
      warehouses: [{ id: 'default', provider: 'postgres', datasets: ['public'] }],
      primary_warehouse_id: 'default',
    });
    renderPage();

    await waitFor(() => expect(mTables).toHaveBeenCalled());
    expect(screen.queryByTestId('scope-datasource-select')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'PRIMARY');
    // The primary call carries no explicit id so the request is unchanged.
    expect(mTables).toHaveBeenCalledWith('p1', undefined, 'warehouse');
  });

  it('switching the selector re-fetches and re-scopes to the chosen datasource', async () => {
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    renderPage();

    // Mantine Select shows the selected option's label in its input; grab that
    // input, open the dropdown, and pick the secondary datasource.
    const input = await screen.findByDisplayValue('ERP (MSSQL)');
    const user = userEvent.setup();
    await user.click(input);
    // Mantine keeps the dropdown mounted but hidden from the a11y tree in jsdom,
    // so include hidden elements when locating the option.
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));

    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_pg'),
    );
    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', 'wh_pg', 'warehouse'));
  });

  it('data-sources list failure (feature off / single wh) → no selector, primary', async () => {
    mList.mockRejectedValue(new Error('404'));
    renderPage();

    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', undefined, 'warehouse'));
    expect(screen.queryByTestId('scope-datasource-select')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'PRIMARY');
  });

  it('not entitled → renders the upgrade page, no datasource fetch', async () => {
    mockFeat = { enabled: false, loading: false };
    renderPage();
    expect(await screen.findByText('upgrade:discovery-scope')).toBeInTheDocument();
    expect(mList).not.toHaveBeenCalled();
    expect(mTables).not.toHaveBeenCalled();
  });
});

describe('DiscoveryScopePage editing follows project.edit', () => {
  afterEach(() => { mockMayEdit = true; });
  for (const mayEdit of [true, false]) {
    it(`canEdit is ${mayEdit} when the role ${mayEdit ? 'holds' : 'lacks'} project.edit`, async () => {
      mockMayEdit = mayEdit;
      mList.mockResolvedValue({
        warehouses: [{ id: 'default', provider: 'postgres', datasets: ['public'] }],
        primary_warehouse_id: 'default',
      });
      renderPage();
      await waitFor(() => expect(mTables).toHaveBeenCalled());
      expect(screen.getByTestId('panel')).toHaveAttribute('data-can-edit', String(mayEdit));
    });
  }
});

describe('DiscoveryScopePage warehouse table list (#500)', () => {
  beforeEach(() => {
    mList.mockResolvedValue({
      warehouses: [{ id: 'default', provider: 'postgres', datasets: ['public'] }],
      primary_warehouse_id: 'default',
    });
  });

  it('asks for the warehouse catalogue, not the indexed one', async () => {
    // The whole bug: sourcing the picker from the index means a scoped project
    // only ever offers the tables already in its scope.
    mTables.mockResolvedValue({ tables: ['public.orders', 'public.customers'], unlistedDatasets: [] });
    renderPage();

    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', undefined, 'warehouse'));
    await waitFor(() =>
      expect(screen.getByTestId('panel'))
        .toHaveAttribute('data-tables', 'public.orders,public.customers'),
    );
  });

  it('clears the listing state once the tables arrive', async () => {
    mTables.mockResolvedValue({ tables: ['public.orders'], unlistedDatasets: [] });
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-loading', 'false'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', '');
  });

  it('a failed enumeration is passed down, with no tables', async () => {
    // Falling back to the indexed set here would look like a complete picker
    // while still being impossible to widen, so the page surfaces the failure
    // and shows nothing it did not get from the warehouse.
    mTables.mockRejectedValue(new Error('warehouse unreachable'));
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId('panel'))
        .toHaveAttribute('data-tables-error', 'warehouse unreachable'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', '');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-loading', 'false');
  });

  it("switching datasource drops the previous one's error and re-enters the listing state", async () => {
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    mTables.mockRejectedValueOnce(new Error('ERP unreachable'));
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', 'ERP unreachable'),
    );

    // The second datasource lists fine — the first one's failure says nothing
    // about it, so neither the error nor the empty list may carry over.
    mTables.mockResolvedValue({ tables: ['public.customer'], unlistedDatasets: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));

    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'public.customer'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', '');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-loading', 'false');
  });
});

describe('DiscoveryScopePage partial enumeration (#500)', () => {
  beforeEach(() => {
    mList.mockResolvedValue({
      warehouses: [{ id: 'default', provider: 'postgres', datasets: ['public'] }],
      primary_warehouse_id: 'default',
    });
  });

  it('passes the unreadable datasets down with the tables that did list', async () => {
    // A partial catalogue is served as a 200 with the names that worked, so the
    // panel needs both halves or it presents a short list as the warehouse.
    mTables.mockResolvedValue({
      tables: ['public.orders'], unlistedDatasets: ['staging'],
    });
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-unlisted', 'staging'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'public.orders');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', '');
  });

  it('a failed enumeration reports no unreadable datasets to attribute it to', async () => {
    mTables.mockRejectedValue(new Error('warehouse unreachable'));
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId('panel'))
        .toHaveAttribute('data-tables-error', 'warehouse unreachable'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-unlisted', '');
  });
});

describe('DiscoveryScopePage catalogue is keyed to its request (#500, review round 4)', () => {
  it("never shows a secondary's tables after the selector resets to the primary", async () => {
    // A capabilities refresh re-runs both effects. The datasource effect resets
    // the selector to the primary, so an unkeyed catalogue would pair the
    // primary's scope with the secondary's table list — in the one page where
    // ticking the wrong table IS the failure mode.
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    mTables.mockImplementation((_p: string, wh?: string) => Promise.resolve(
      wh === 'wh_pg'
        ? { tables: ['public.customer'], unlistedDatasets: [] }
        : { tables: ['dbo.orders'], unlistedDatasets: [] },
    ));
    renderPage();

    // Switch to the secondary and let its catalogue arrive.
    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'public.customer'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_pg');

    // The panel's datasource and its table list move together, always: whatever
    // the panel is scoped to, the tables shown belong to that datasource.
    const panel = screen.getByTestId('panel');
    const wh = panel.getAttribute('data-warehouse');
    const tables = panel.getAttribute('data-tables');
    expect(wh === 'wh_pg' ? tables : '').toBe('public.customer');
  });

  it('a stale answer reads as "still listing", not as the current catalogue', async () => {
    // Hold the secondary's listing open: the primary's answer is no longer
    // current, so the panel must show its listing state rather than present the
    // previous datasource's tables as this one's.
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    let releasePg: (v: { tables: string[]; unlistedDatasets: string[] }) => void = () => {};
    mTables.mockImplementation((_p: string, wh?: string) => (
      wh === 'wh_pg'
        ? new Promise((res) => { releasePg = res; })
        : Promise.resolve({ tables: ['dbo.orders'], unlistedDatasets: [] })
    ));
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders'),
    );

    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));

    // Mid-flight: scoped to wh_pg, and showing nothing from wh_mssql.
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_pg'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', '');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-loading', 'true');

    await act(async () => { releasePg({ tables: ['public.customer'], unlistedDatasets: [] }); });
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'public.customer');
  });
});

describe('DiscoveryScopePage abandoned listings (#500, review round 6)', () => {
  it("a listing that resolves after the user moved on doesn't disturb the one on screen", async () => {
    // A→B→A: A's answer is stored, B's is still in flight. When B lands it must
    // not take the single slot — the user is back on A, whose answer is already
    // there, and flipping to the listing state for a request nobody is waiting
    // on reads as a glitch.
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    let releasePg: (v: { tables: string[]; unlistedDatasets: string[] }) => void = () => {};
    mTables.mockImplementation((_p: string, wh?: string) => (
      wh === 'wh_pg'
        ? new Promise((res) => { releasePg = res; })
        : Promise.resolve({ tables: ['dbo.orders'], unlistedDatasets: [] })
    ));
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders'),
    );

    const user = userEvent.setup();
    // To the secondary…
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_pg'),
    );
    // …and back to the primary before the secondary's listing finishes.
    await user.click(await screen.findByDisplayValue('Postgres'));
    await user.click(await screen.findByRole('option', { name: 'ERP (MSSQL)', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_mssql'),
    );
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders');

    // The abandoned secondary listing now lands.
    await act(async () => { releasePg({ tables: ['public.customer'], unlistedDatasets: [] }); });

    // Still the primary's tables, still not loading, and never the secondary's.
    const panel = screen.getByTestId('panel');
    expect(panel).toHaveAttribute('data-warehouse', 'wh_mssql');
    expect(panel).toHaveAttribute('data-tables', 'dbo.orders');
    expect(panel).toHaveAttribute('data-tables-loading', 'false');
  });

  it("an abandoned listing's failure doesn't surface on the datasource now shown", async () => {
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    let failPg: (e: Error) => void = () => {};
    mTables.mockImplementation((_p: string, wh?: string) => (
      wh === 'wh_pg'
        ? new Promise((_res, rej) => { failPg = rej; })
        : Promise.resolve({ tables: ['dbo.orders'], unlistedDatasets: [] })
    ));
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders'),
    );

    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));
    await user.click(await screen.findByDisplayValue('Postgres'));
    await user.click(await screen.findByRole('option', { name: 'ERP (MSSQL)', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_mssql'),
    );

    await act(async () => { failPg(new Error('Postgres unreachable')); });

    // The primary listed fine; the secondary's failure is not its problem.
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', '');
    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders');
  });
});

describe('DiscoveryScopePage names its datasource (#500, review round 8)', () => {
  it('a single-datasource project still sends no warehouse_id', async () => {
    // One datasource means the "primary" alias cannot move, so these requests
    // stay byte-identical to what shipped.
    mList.mockResolvedValue({
      warehouses: [{ id: 'default', provider: 'postgres', datasets: ['public'] }],
      primary_warehouse_id: 'default',
    });
    mTables.mockResolvedValue({ tables: ['public.orders'], unlistedDatasets: [] });
    renderPage();

    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', undefined, 'warehouse'));
    expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'PRIMARY');
    expect(screen.queryByTestId('scope-datasource-select')).not.toBeInTheDocument();
  });

  it('does not enumerate the warehouse before it knows which datasource to ask about', async () => {
    // The fetch used to fire once un-scoped and again with the resolved id.
    // That second call is a live warehouse enumeration, so the first was both
    // wrong and expensive.
    let releaseList: (v: unknown) => void = () => {};
    mList.mockReturnValue(new Promise((res) => { releaseList = res; }));
    mTables.mockResolvedValue({ tables: ['dbo.orders'], unlistedDatasets: [] });
    renderPage();

    // Nothing asked of the warehouse yet, and no panel to mis-render.
    await waitFor(() => expect(mList).toHaveBeenCalled());
    expect(mTables).not.toHaveBeenCalled();
    expect(screen.queryByTestId('panel')).not.toBeInTheDocument();

    await act(async () => {
      releaseList({
        warehouses: [
          { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
          { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
        ],
        primary_warehouse_id: 'wh_mssql',
      });
    });

    await waitFor(() => expect(mTables).toHaveBeenCalledWith('p1', 'wh_mssql', 'warehouse'));
    expect(mTables).toHaveBeenCalledTimes(1);
  });

  it('a failed datasource list still renders the panel, un-scoped', async () => {
    // The data-sources endpoint 404s on a deployment without the feature. The
    // page must not wait forever on it.
    mList.mockRejectedValue(new Error('404'));
    mTables.mockResolvedValue({ tables: ['public.orders'], unlistedDatasets: [] });
    renderPage();

    await waitFor(() => expect(screen.getByTestId('panel')).toBeInTheDocument());
    expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'PRIMARY');
    expect(mTables).toHaveBeenCalledWith('p1', undefined, 'warehouse');
  });
});

describe('DiscoveryScopePage a stored failure is not reused (#500, review round 9)', () => {
  it("a failure doesn't reappear on return while its retry is still running", async () => {
    // A→B→A. A datasource's TABLES are still its tables while a refresh runs,
    // but "this couldn't be listed" is a claim about right now — and the stored
    // one came back on return, with no loading state, while the retry was still
    // in flight.
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    // The primary fails once, then hangs on the retry; the secondary hangs too,
    // so nothing fresh can mask the stale error.
    let primaryCalls = 0;
    mTables.mockImplementation((_p: string, wh?: string) => {
      if (wh === 'wh_pg') return new Promise(() => {});
      primaryCalls += 1;
      return primaryCalls === 1
        ? Promise.reject(new Error('ERP unreachable'))
        : new Promise(() => {});
    });
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables-error', 'ERP unreachable'),
    );

    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_pg'),
    );
    // …and back, while the primary's retry is still open.
    await user.click(await screen.findByDisplayValue('Postgres'));
    await user.click(await screen.findByRole('option', { name: 'ERP (MSSQL)', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_mssql'),
    );

    const panel = screen.getByTestId('panel');
    expect(panel).toHaveAttribute('data-tables-error', '');
    expect(panel).toHaveAttribute('data-tables-loading', 'true');
    expect(primaryCalls).toBe(2);
  });

  it('a successful catalogue IS reused on return, rather than blanking', async () => {
    // The other half of the same decision: a stored success is that
    // datasource's own data, so a return shows it while the refresh confirms
    // it. Only the failure is dropped.
    mList.mockResolvedValue({
      warehouses: [
        { id: 'wh_mssql', label: 'ERP (MSSQL)', provider: 'sqlserver', datasets: ['dbo'] },
        { id: 'wh_pg', label: 'Postgres', provider: 'postgres', datasets: ['public'] },
      ],
      primary_warehouse_id: 'wh_mssql',
    });
    let primaryCalls = 0;
    mTables.mockImplementation((_p: string, wh?: string) => {
      if (wh === 'wh_pg') return new Promise(() => {});
      primaryCalls += 1;
      return primaryCalls === 1
        ? Promise.resolve({ tables: ['dbo.orders'], unlistedDatasets: [] })
        : new Promise(() => {});
    });
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders'),
    );

    const user = userEvent.setup();
    await user.click(await screen.findByDisplayValue('ERP (MSSQL)'));
    await user.click(await screen.findByRole('option', { name: 'Postgres', hidden: true }));
    await user.click(await screen.findByDisplayValue('Postgres'));
    await user.click(await screen.findByRole('option', { name: 'ERP (MSSQL)', hidden: true }));
    await waitFor(() =>
      expect(screen.getByTestId('panel')).toHaveAttribute('data-warehouse', 'wh_mssql'),
    );

    expect(screen.getByTestId('panel')).toHaveAttribute('data-tables', 'dbo.orders');
  });
});
