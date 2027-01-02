/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import WarehouseConfigPanel from '@/components/projects/WarehouseConfigPanel';
import { api } from '@/lib/api';

// The overlay panel is the only discoverable entry point to the schema editor
// and the per-datasource indexing history (platform#414). Both shipped dark on
// every enterprise and cloud deployment for five releases because this file
// REPLACES the community one and was never updated (#434), so the entry point
// is asserted here as behaviour — ui/overlaydrift catches the file-level drift,
// this catches a panel that stops rendering what it carries.
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    getProject: jest.fn(),
    listWarehouseProviders: jest.fn().mockResolvedValue([
      { id: 'postgres', name: 'PostgreSQL', config_fields: [], auth_methods: [] },
      { id: 'bigquery', name: 'BigQuery', config_fields: [], auth_methods: [] },
    ]),
    listSecrets: jest.fn().mockResolvedValue([]),
    getSchemaIndexStatus: jest.fn().mockResolvedValue({ status: 'ready' }),
    listSchemaIndexRuns: jest.fn().mockResolvedValue({ runs: [] }),
  },
}));

const mGetProject = api.getProject as jest.Mock;
const mListRuns = api.listSchemaIndexRuns as jest.Mock;
const mGetStatus = api.getSchemaIndexStatus as jest.Mock;

const warehouse = { provider: 'postgres', project_id: '', datasets: ['public'], config: {} };

function renderPanel(variant: 'page' | 'wizard' = 'page') {
  return render(
    <MantineProvider>
      <WarehouseConfigPanel projectId="p1" variant={variant} />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mGetStatus.mockResolvedValue({ status: 'ready' });
  mListRuns.mockResolvedValue({ runs: [] });
});

describe('single-warehouse (unmanaged) project', () => {
  beforeEach(() => {
    mGetProject.mockResolvedValue({ id: 'p1', name: 'Acme', warehouse });
  });

  it('renders the Indexing section against the legacy default datasource', async () => {
    mListRuns.mockResolvedValue({
      runs: [{
        datasource_id: 'default', run_id: 'r1', kind: 'tables',
        objects_indexed: 42, blurbs_generated: 42, status: 'ready',
        started_at: '2026-10-29T10:00:00Z', finished_at: '2026-10-29T10:02:00Z',
      }],
    });
    renderPanel();

    expect(await screen.findByText('Indexing')).toBeInTheDocument();
    expect(await screen.findByText(/42 tables indexed/)).toBeInTheDocument();
    // The legacy singular warehouse is stamped under the reserved default id;
    // filtering on anything else would show another datasource's runs or none.
    await waitFor(() => expect(mListRuns).toHaveBeenCalledWith('p1', 'default'));
  });

  it('offers the schema editor link, pointing at this project', async () => {
    renderPanel();

    const link = await screen.findByRole('link', { name: /Advanced: edit indexed schema/ });
    expect(link).toHaveAttribute('href', '/projects/p1/settings/schema-editor');
  });

  it('still renders the warehouse form it replaced the community one for', async () => {
    renderPanel();

    expect(await screen.findByRole('button', { name: 'Save warehouse' })).toBeInTheDocument();
  });
});

describe('managed (multi-warehouse) project', () => {
  const managed = {
    id: 'p1',
    name: 'Acme',
    warehouse,
    warehouses: [
      { id: 'wh_pg', label: 'Billing Postgres', provider: 'postgres', datasets: ['public'] },
      { id: 'wh_bq', label: 'Events BigQuery', provider: 'bigquery', datasets: ['events'] },
    ],
    primary_warehouse_id: 'wh_bq',
  };

  it('keeps the enterprise read-only summary and its Data Sources link', async () => {
    mGetProject.mockResolvedValue(managed);
    renderPanel();

    expect(await screen.findByText('Billing Postgres')).toBeInTheDocument();
    expect(screen.getByText('Events BigQuery')).toBeInTheDocument();
    const manage = screen.getByRole('link', { name: /Manage data sources/ });
    expect(manage).toHaveAttribute('href', '/projects/p1/data-sources');
  });

  it('reports the PRIMARY datasource index runs, which is what the editor edits', async () => {
    mGetProject.mockResolvedValue(managed);
    renderPanel();

    expect(await screen.findByText('Indexing')).toBeInTheDocument();
    await waitFor(() => expect(mListRuns).toHaveBeenCalledWith('p1', 'wh_bq'));
    expect(screen.getByRole('link', { name: /Advanced: edit indexed schema/ }))
      .toHaveAttribute('href', '/projects/p1/settings/schema-editor');
  });

  it('names the primary data source when it has never been indexed', async () => {
    mGetProject.mockResolvedValue(managed);
    mGetStatus.mockResolvedValue({ status: '' });
    renderPanel();

    expect(await screen.findByText(/Not indexed yet for Events BigQuery/)).toBeInTheDocument();
  });

  it('falls back to the first warehouse when no primary is set', async () => {
    mGetProject.mockResolvedValue({ ...managed, primary_warehouse_id: '' });
    renderPanel();

    await waitFor(() => expect(mListRuns).toHaveBeenCalledWith('p1', 'wh_pg'));
  });

  it('falls back to the provider when the primary carries no label', async () => {
    mGetProject.mockResolvedValue({
      ...managed,
      warehouses: [{ id: 'wh_bq', provider: 'bigquery', datasets: ['events'] }],
    });
    mGetStatus.mockResolvedValue({ status: '' });
    renderPanel();

    expect(await screen.findByText(/Not indexed yet for bigquery/)).toBeInTheDocument();
  });
});

describe('creation / pack-gen wizard', () => {
  it('offers neither the history nor the editor — there is no index yet', async () => {
    mGetProject.mockResolvedValue({ id: 'p1', name: 'Acme', warehouse });
    renderPanel('wizard');

    expect(await screen.findByRole('button', { name: 'Save and continue' })).toBeInTheDocument();
    expect(screen.queryByText('Indexing')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Advanced: edit indexed schema/ })).not.toBeInTheDocument();
    expect(mListRuns).not.toHaveBeenCalled();
  });
});
