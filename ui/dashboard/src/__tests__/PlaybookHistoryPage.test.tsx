/**
 * @jest-environment jsdom
 */
// The change history has its own route and no navigation entry: it is a
// technical record — revisions, diffs, actor subjects, conversation ids — that
// matters when something looks wrong and is noise the rest of the time.
//
// What the page itself owns is the addressing: which Playbook's history this
// is. That comes from the selected data source, and a secondary data source
// carries its own Playbook while the primary's may still be on the project.
// Getting it wrong shows a different Playbook's history under this one's name.
import '@testing-library/jest-dom';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PlaybookHistoryPage from '@/app/projects/[id]/prompts/history/page';

const push = jest.fn();
let search = new URLSearchParams();
let projectId = 'p1';
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: projectId }),
  useRouter: () => ({ push }),
  useSearchParams: () => search,
}));

const getProject = jest.fn();
const listWarehouses = jest.fn();
jest.mock('@/lib/api', () => ({ api: { getProject: (...a: unknown[]) => getProject(...a) } }));
jest.mock('@/lib/warehouses-api', () => ({
  warehousesApi: { list: (...a: unknown[]) => listWarehouses(...a) },
  normId: (s: string) => s || 'default',
}));

// The breadcrumb is part of why the page is findable at all, so the shell
// renders it rather than swallowing it.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children, breadcrumb }: { children: React.ReactNode; breadcrumb?: { label: string; href?: string }[] }) => (
    <div>
      <nav data-testid="breadcrumb">{(breadcrumb || []).map(b => b.label).join(' / ')}</nav>
      {children}
    </div>
  ),
}));

// The history panel is tested on its own; here what matters is what the page
// hands it.
const historyProps: Record<string, unknown>[] = [];
jest.mock('@/components/projects/PlaybookHistory', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    historyProps.push(props);
    return <div data-testid="history-panel" />;
  },
}));

function wrap() {
  return render(<MantineProvider><PlaybookHistoryPage /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  historyProps.length = 0;
  search = new URLSearchParams();
  projectId = 'p1';
  getProject.mockResolvedValue({ name: 'Acme', domain: 'acme-retail' });
  listWarehouses.mockResolvedValue({
    warehouses: [{ id: 'default', label: 'Snowflake — Sales', domain: '' }],
    primary_warehouse_id: 'default',
  });
});

describe('Playbook change history page', () => {
  it('shows where it sits and how to get back', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('breadcrumb')).toHaveTextContent('Acme / Playbook / Change history'));
    // Back with the data source it was showing, so a review of a secondary
    // Playbook does not return to the primary's.
    fireEvent.click(screen.getByRole('button', { name: /playbook/i }));
    expect(push).toHaveBeenCalledWith('/projects/p1/prompts?datasource=default');
  });

  it('reads the primary data source’s Playbook off the project', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('history-panel')).toBeInTheDocument());
    expect(historyProps[historyProps.length - 1]).toMatchObject({
      packSlug: 'acme-retail', projectId: 'p1', datasourceId: 'default',
    });
  });

  // A secondary data source has its own Playbook, bound on the warehouse. The
  // project's domain is the primary's and would be the wrong history.
  it('reads a secondary data source’s Playbook off the warehouse', async () => {
    listWarehouses.mockResolvedValue({
      warehouses: [
        { id: 'default', label: 'Snowflake — Sales', domain: '' },
        { id: 'wh_ops', label: 'BigQuery — Ops', domain: 'acme-ops' },
      ],
      primary_warehouse_id: 'default',
    });
    search = new URLSearchParams('datasource=wh_ops');
    wrap();
    await waitFor(() => expect(screen.getByTestId('history-panel')).toBeInTheDocument());
    expect(historyProps[historyProps.length - 1]).toMatchObject({ packSlug: 'acme-ops', datasourceId: 'wh_ops' });
  });

  it('switches Playbook when the data source is switched', async () => {
    listWarehouses.mockResolvedValue({
      warehouses: [
        { id: 'default', label: 'Snowflake — Sales', domain: '' },
        { id: 'wh_ops', label: 'BigQuery — Ops', domain: 'acme-ops' },
      ],
      primary_warehouse_id: 'default',
    });
    wrap();
    await waitFor(() => expect(historyProps[historyProps.length - 1]).toMatchObject({ packSlug: 'acme-retail' }));

    fireEvent.click(screen.getByTestId('history-datasource-select'));
    fireEvent.click(await screen.findByText('BigQuery — Ops'));
    await waitFor(() => expect(historyProps[historyProps.length - 1]).toMatchObject({
      packSlug: 'acme-ops', datasourceId: 'wh_ops',
    }));
  });

  // One data source is the common case, and a picker with one option is noise.
  it('offers no data-source picker for a single data source', async () => {
    wrap();
    await waitFor(() => expect(screen.getByTestId('history-panel')).toBeInTheDocument());
    expect(screen.queryByTestId('history-datasource-select')).not.toBeInTheDocument();
  });

  // Without this the page falls through to the history panel's "this data
  // source has no Playbook" state, which says the Playbook has no history
  // rather than that nothing could be read.
  it('reports a project it could not read, instead of an empty history', async () => {
    getProject.mockRejectedValue(new Error('project not found'));
    wrap();
    await waitFor(() => expect(screen.getByTestId('history-load-error')).toBeInTheDocument());
    expect(screen.getByTestId('history-load-error')).toHaveTextContent('project not found');
    expect(screen.queryByTestId('history-panel')).not.toBeInTheDocument();
  });

  // The route can be reused for another project. A data source the new project
  // does not have shows no Playbook at all, so the selection falls back to its
  // primary rather than carrying over.
  it('drops a data source the project does not have', async () => {
    search = new URLSearchParams('datasource=wh_from_another_project');
    wrap();
    await waitFor(() => expect(screen.getByTestId('history-panel')).toBeInTheDocument());
    expect(historyProps[historyProps.length - 1]).toMatchObject({
      packSlug: 'acme-retail', datasourceId: 'default',
    });
  });

  // The route is reused when the id changes without a remount, and React
  // renders with the new id before any effect can clear the old project's
  // state. So the panel must never be handed one project's Playbook with
  // another's id — an undo clicked in that frame would be addressed to the
  // wrong project.
  it('shows no history at all for a project it has not read', async () => {
    const { rerender } = wrap();
    await waitFor(() => expect(screen.getByTestId('history-panel')).toBeInTheDocument());
    const seen = historyProps.length;

    // Another project, and its reads never resolve.
    getProject.mockReturnValue(new Promise(() => {}));
    listWarehouses.mockReturnValue(new Promise(() => {}));
    projectId = 'p2';
    rerender(<MantineProvider><PlaybookHistoryPage /></MantineProvider>);

    expect(screen.queryByTestId('history-panel')).not.toBeInTheDocument();
    // And nothing was rendered with the pair crossed.
    expect(historyProps.slice(seen).filter(p => p.projectId !== 'p1')).toEqual([]);
  });

  // Warehouse ids are not unique across projects — every project has a
  // "default" — so a selection carried into another project's history could
  // show that project's secondary Playbook under no instruction to.
  it('does not carry a selection into another project', async () => {
    listWarehouses.mockResolvedValue({
      warehouses: [
        { id: 'default', label: 'Snowflake — Sales', domain: '' },
        { id: 'wh_ops', label: 'BigQuery — Ops', domain: 'acme-ops' },
      ],
      primary_warehouse_id: 'default',
    });
    search = new URLSearchParams('datasource=wh_ops');
    const { rerender } = wrap();
    await waitFor(() => expect(historyProps[historyProps.length - 1]).toMatchObject({ datasourceId: 'wh_ops' }));

    // Another project, same route, no datasource asked for: its primary.
    search = new URLSearchParams();
    projectId = 'p2';
    rerender(<MantineProvider><PlaybookHistoryPage /></MantineProvider>);
    await waitFor(() => expect(historyProps[historyProps.length - 1]).toMatchObject({
      projectId: 'p2', datasourceId: 'default', packSlug: 'acme-retail',
    }));
  });

  // There is no restore-to-version and there cannot be: an entry records only
  // the areas its own revision touched. Saying so beats leaving it to be
  // inferred from a button that is not there.
  it('says there is no restore-to-version', async () => {
    wrap();
    await waitFor(() => expect(screen.getByText(/no restore-to-version/i)).toBeInTheDocument());
    expect(screen.getByText(/newest first/i)).toBeInTheDocument();
  });
});
