import {
  BindingsResponse,
  WarehouseInput,
  WarehouseListResponse,
  MultiWarehouseProject,
  warehousesApi,
  effectiveWarehouses,
  primaryWarehouseId,
  isManaged,
  credentialsKey,
  normId,
  requiresDataset,
} from '@/lib/warehouses-api';
import { Project, ProviderMeta } from '@/lib/api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess<T>(data: T) {
  mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data }) });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({ ok: false, status, json: async () => ({ error }) });
}

const listResp: WarehouseListResponse = {
  warehouses: [
    { id: 'default', provider: 'bigquery', project_id: '', datasets: ['sales'], location: '', filter_field: '', filter_value: '' },
    { id: 'wh_snowflake', provider: 'snowflake', project_id: '', datasets: ['finance'], location: '', filter_field: '', filter_value: '' },
  ],
  primary_warehouse_id: 'default',
};

describe('warehousesApi', () => {
  it('lists warehouses', async () => {
    mockSuccess<WarehouseListResponse>(listResp);
    const got = await warehousesApi.list('p1');
    expect(got.warehouses).toHaveLength(2);
    expect(mockFetch).toHaveBeenCalledWith('/api/data-sources/projects/p1', expect.any(Object));
  });

  it('POSTs an add with the input body', async () => {
    mockSuccess<WarehouseListResponse>(listResp);
    const body: WarehouseInput = { provider: 'snowflake', datasets: ['finance'], credential: 'sekret' };
    await warehousesApi.add('p1', body);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    );
  });

  it('surfaces a 402 cap-reached error message', async () => {
    mockError(402, 'data source limit reached (1/1)');
    await expect(warehousesApi.add('p1', { provider: 'x', datasets: ['y'] })).rejects.toThrow('data source limit reached');
  });

  it('PUTs an edit to the warehouse id path', async () => {
    mockSuccess<WarehouseListResponse>(listResp);
    await warehousesApi.edit('p1', 'wh_snowflake', { provider: 'snowflake', datasets: ['finance'] });
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1/wh_snowflake',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('DELETEs a warehouse', async () => {
    mockSuccess<WarehouseListResponse>({ warehouses: [listResp.warehouses[1]], primary_warehouse_id: 'wh_snowflake' });
    await warehousesApi.remove('p1', 'default');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1/default',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('POSTs set-primary', async () => {
    mockSuccess<WarehouseListResponse>({ ...listResp, primary_warehouse_id: 'wh_snowflake' });
    await warehousesApi.setPrimary('p1', 'wh_snowflake');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1/wh_snowflake/primary',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

// A minimal Project stub — only the fields the helpers read matter.
function projectWith(over: Partial<MultiWarehouseProject>): MultiWarehouseProject {
  return {
    id: 'p1', name: 'P', description: '', domain: 'saas', category: 'c',
    warehouse: { provider: '', project_id: '', datasets: [], location: '', filter_field: '', filter_value: '' },
    llm: { provider: '', model: '' },
    embedding: { provider: '', model: '' },
    profile: {},
    ...over,
  } as unknown as MultiWarehouseProject;
}

describe('effectiveWarehouses', () => {
  it('returns the materialised array when present', () => {
    const p = projectWith({ warehouses: listResp.warehouses });
    expect(effectiveWarehouses(p).map((w) => w.id)).toEqual(['default', 'wh_snowflake']);
  });

  it('synthesises the legacy warehouse as the default', () => {
    const p = projectWith({ warehouse: { provider: 'bigquery', project_id: '', datasets: ['sales'], location: '', filter_field: '', filter_value: '' } as Project['warehouse'] });
    const eff = effectiveWarehouses(p);
    expect(eff).toHaveLength(1);
    expect(eff[0].id).toBe('default');
    expect(eff[0].provider).toBe('bigquery');
  });

  it('returns [] for a warehouse-less project', () => {
    expect(effectiveWarehouses(projectWith({}))).toEqual([]);
  });
});

describe('primaryWarehouseId', () => {
  it('honours the configured primary', () => {
    const p = projectWith({ warehouses: listResp.warehouses, primary_warehouse_id: 'wh_snowflake' });
    expect(primaryWarehouseId(p)).toBe('wh_snowflake');
  });
  it('falls back to the first warehouse', () => {
    const p = projectWith({ warehouses: listResp.warehouses });
    expect(primaryWarehouseId(p)).toBe('default');
  });
  it('is empty for a warehouse-less project', () => {
    expect(primaryWarehouseId(projectWith({}))).toBe('');
  });
});

describe('isManaged', () => {
  it('is true only when warehouses[] is materialised', () => {
    expect(isManaged(projectWith({ warehouses: listResp.warehouses }))).toBe(true);
    expect(isManaged(projectWith({ warehouse: { provider: 'bigquery' } as Project['warehouse'] }))).toBe(false);
    expect(isManaged(projectWith({ warehouses: [] }))).toBe(false);
  });
});

describe('credentialsKey', () => {
  it('maps default / empty to the legacy key', () => {
    expect(credentialsKey('default')).toBe('warehouse-credentials');
    expect(credentialsKey('')).toBe('warehouse-credentials');
  });
  it('hex-encodes other ids to match the Go CredentialsKey', () => {
    // hex("wh_x") = 77 68 5f 78
    expect(credentialsKey('wh_x')).toBe('warehouse-credentials-77685f78');
  });
});

describe('normId', () => {
  it('normalises empty to default', () => {
    expect(normId('')).toBe('default');
    expect(normId(undefined)).toBe('default');
    expect(normId('wh_x')).toBe('wh_x');
  });
});

describe('warehousesApi.bindings', () => {
  const report: BindingsResponse = {
    applicable: true,
    indexed: true,
    datasource_id: 'wh_analytics',
    datasource_label: 'Web analytics',
    anchors: [{
      anchor_id: 'default',
      anchor_label: 'Warehouse',
      indexed: true,
      report: {
        grain: 'transaction',
        candidates: [{
          family: 'Ecommerce',
          grain: 'transaction',
          source_fields: ['transactionId'],
          anchor_columns: [{ table: 'orders', name: 'order_id' }],
        }],
        summary: 'Correlation looks available at transaction grain.',
      },
      message: 'Correlation looks available at transaction grain.',
    }],
    message: 'Correlation looks available at transaction grain with Warehouse.',
  };

  it('GETs the report for one datasource', async () => {
    mockSuccess<BindingsResponse>(report);
    const got = await warehousesApi.bindings('p1', 'wh_analytics');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1/wh_analytics/bindings',
      expect.any(Object),
    );
    expect(got.anchors?.[0].report.grain).toBe('transaction');
    expect(got.anchors?.[0].report.candidates?.[0].anchor_columns[0].name).toBe('order_id');
  });

  // "Not indexed" and "no key found" are different answers and the client must
  // keep them apart: one says nobody has looked yet, the other says we looked
  // and there is nothing there.
  it('carries the not-indexed state distinctly from a verdict', async () => {
    mockSuccess<BindingsResponse>({
      applicable: true,
      indexed: false,
      datasource_id: 'wh_analytics',
      anchors: [{ anchor_id: 'default', indexed: false, report: {}, message: 'Not known yet.' }],
      message: 'Not known yet — index this project so both data sources\' schemas are available, then check again.',
    });
    const got = await warehousesApi.bindings('p1', 'wh_analytics');
    expect(got.indexed).toBe(false);
    expect(got.anchors?.[0].report.grain).toBeUndefined();
  });

  it('encodes the datasource id', async () => {
    mockSuccess<BindingsResponse>(report);
    await warehousesApi.bindings('p1', 'wh/odd id');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/data-sources/projects/p1/wh%2Fodd%20id/bindings',
      expect.any(Object),
    );
  });
});

describe('requiresDataset', () => {
  const provider = (over: Partial<ProviderMeta> = {}): ProviderMeta => ({
    id: 'p', name: 'P', description: '', config_fields: [], ...over,
  });

  // The bug this exists to prevent: the Add form demanded a dataset from
  // every provider, so a cube was selectable in the dropdown and then
  // permanently unsavable — while the server had already stopped requiring
  // one for it.
  it('does not require a dataset from a cube', () => {
    expect(requiresDataset(provider({ id: 'ga4', shape: 'cube' }))).toBe(false);
  });

  it('requires one from a table-shaped source', () => {
    expect(requiresDataset(provider({ id: 'postgres', shape: 'entities' }))).toBe(true);
  });

  // The server's default: everything that predates the capability descriptor
  // has tables, so an undeclared shape must keep asking. Getting this
  // backwards would silently stop asking every provider that never declared.
  it('requires one when the shape is undeclared', () => {
    expect(requiresDataset(provider({ id: 'oracle' }))).toBe(true);
  });

  it('requires one for an unknown shape rather than assuming a cube', () => {
    expect(requiresDataset(provider({ id: 'future', shape: 'something-new' }))).toBe(true);
  });

  // No provider selected yet — the form has other reasons to stay invalid,
  // and this must not be the one that lets it through.
  it('requires one when no provider is selected', () => {
    expect(requiresDataset(undefined)).toBe(true);
  });

  // Read the declaration, not a proxy. Redshift declares its dataset config
  // field optional while the server still requires one, so a rule keyed on
  // that field would stop asking and turn a disabled button into a 400.
  it('ignores whether the provider declares a dataset config field', () => {
    const redshiftish = provider({
      id: 'redshift',
      config_fields: [{ key: 'dataset', label: 'Schema', required: false, type: 'string' } as ProviderMeta['config_fields'][number]],
    });
    expect(requiresDataset(redshiftish)).toBe(true);

    const cubeWithDatasetField = provider({
      id: 'odd-cube',
      shape: 'cube',
      config_fields: [{ key: 'dataset', label: 'Schema', required: true, type: 'string' } as ProviderMeta['config_fields'][number]],
    });
    expect(requiresDataset(cubeWithDatasetField)).toBe(false);
  });
});
