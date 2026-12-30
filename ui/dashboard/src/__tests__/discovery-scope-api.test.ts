import {
  DiscoveryScope,
  PutDiscoveryScopeRequest,
  discoveryScopeApi,
  effectiveTables,
} from '@/lib/discovery-scope-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess<T>(data: T) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ data }),
  });
}

// An ingress or router that times out answers with its own HTML page, not the
// API's JSON envelope — the shape the picker now has to report usefully.
function mockNonJsonError(status: number, statusText: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    statusText,
    json: async () => { throw new SyntaxError("Unexpected token '<'"); },
  });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    json: async () => ({ error }),
  });
}

describe('discoveryScopeApi.get', () => {
  it('GETs the scope endpoint', async () => {
    mockSuccess<DiscoveryScope>({
      project_id: 'proj-1', mode: 'none', tables: [],
      created_at: '2026-05-05', updated_at: '2026-05-05',
    });
    const got = await discoveryScopeApi.get('proj-1');
    expect(got.mode).toBe('none');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/discovery-scope',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('throws on 500 with the server message', async () => {
    mockError(500, 'mongo down');
    await expect(discoveryScopeApi.get('p')).rejects.toThrow('mongo down');
  });
});

describe('discoveryScopeApi.put', () => {
  it('PUTs the scope body', async () => {
    mockSuccess<DiscoveryScope>({
      project_id: 'proj-1', mode: 'allow', tables: ['public.orders'],
      created_at: '2026-05-05', updated_at: '2026-05-05',
    });
    const req: PutDiscoveryScopeRequest = { mode: 'allow', tables: ['public.orders'] };
    const got = await discoveryScopeApi.put('proj-1', req);
    expect(got.mode).toBe('allow');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/discovery-scope',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify(req),
      }),
    );
  });

  it('surfaces 400 invalid mode', async () => {
    mockError(400, 'mode must be one of: allow, deny, none');
    await expect(
      discoveryScopeApi.put('p', { mode: 'allow', tables: [] } as PutDiscoveryScopeRequest),
    ).rejects.toThrow('mode must be one of');
  });
});

describe('discoveryScopeApi per-datasource (warehouse_id)', () => {
  it('get appends ?warehouse_id= when a datasource is given', async () => {
    mockSuccess<DiscoveryScope>({
      project_id: 'proj-1', warehouse_id: 'wh_pg', mode: 'none', tables: [],
      created_at: '2026-05-05', updated_at: '2026-05-05',
    });
    await discoveryScopeApi.get('proj-1', 'wh_pg');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/discovery-scope?warehouse_id=wh_pg',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('get omits the suffix for the primary (empty/undefined)', async () => {
    mockSuccess<DiscoveryScope>({
      project_id: 'proj-1', mode: 'none', tables: [],
      created_at: '2026-05-05', updated_at: '2026-05-05',
    });
    await discoveryScopeApi.get('proj-1', '');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/discovery-scope',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('put sends warehouse_id in both the query and the body', async () => {
    mockSuccess<DiscoveryScope>({
      project_id: 'proj-1', warehouse_id: 'wh_pg', mode: 'allow', tables: ['public.orders'],
      created_at: '2026-05-05', updated_at: '2026-05-05',
    });
    await discoveryScopeApi.put('proj-1', { mode: 'allow', tables: ['public.orders'] }, 'wh_pg');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/discovery-scope?warehouse_id=wh_pg',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ mode: 'allow', tables: ['public.orders'], warehouse_id: 'wh_pg' }),
      }),
    );
  });

  it('listAvailableTables scopes to the datasource', async () => {
    mockSuccess<{ tables: string[] }>({ tables: ['public.orders'] });
    const got = await discoveryScopeApi.listAvailableTables('proj-1', 'wh_pg');
    expect(got.tables).toEqual(['public.orders']);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/schema-cache/tables?warehouse_id=wh_pg',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('listAvailableTables omits the suffix for the primary', async () => {
    mockSuccess<{ tables: string[] }>({ tables: [] });
    await discoveryScopeApi.listAvailableTables('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/schema-cache/tables',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('listAvailableTables asks for the warehouse catalogue when told to (#500)', async () => {
    mockSuccess<{ tables: string[] }>({ tables: ['public.orders'] });
    const got = await discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse');
    expect(got.tables).toEqual(['public.orders']);
    // A complete catalogue omits the field; absent must read as "none", not undefined.
    expect(got.unlistedDatasets).toEqual([]);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/schema-cache/tables?source=warehouse',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('listAvailableTables combines the datasource and the source', async () => {
    mockSuccess<{ tables: string[] }>({ tables: [] });
    await discoveryScopeApi.listAvailableTables('proj-1', 'wh_pg', 'warehouse');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/schema-cache/tables?warehouse_id=wh_pg&source=warehouse',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('listAvailableTables reports the datasets the enumeration could not read', async () => {
    // A partial catalogue must not reach the caller as a complete one.
    mockSuccess<{ tables: string[]; unlisted_datasets: string[] }>({
      tables: ['public.orders'], unlisted_datasets: ['staging'],
    });
    const got = await discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse');
    expect(got.tables).toEqual(['public.orders']);
    expect(got.unlistedDatasets).toEqual(['staging']);
  });

  it('listAvailableTables surfaces a failed warehouse enumeration', async () => {
    // The server reports a failed live listing rather than degrading to the
    // indexed set; the caller has to see that, not an empty list.
    const msg = "could not list the warehouse's tables; check the data source's connection (details in the API logs)";
    mockError(503, msg);
    await expect(
      discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse'),
    ).rejects.toThrow(msg);
  });
});

describe('discoveryScopeApi non-JSON failures (#500)', () => {
  it('reports a gateway timeout, not a JSON parser error', async () => {
    // The listing is the one call slow enough to hit an ingress timeout, and
    // the picker renders whatever this throws. A parser error there tells the
    // operator nothing about what happened.
    mockNonJsonError(504, 'Gateway Timeout');
    await expect(
      discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse'),
    ).rejects.toThrow('API error: 504 Gateway Timeout');
  });

  it('falls back to the bare status when the proxy sends no reason phrase', async () => {
    mockNonJsonError(502, '');
    await expect(
      discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse'),
    ).rejects.toThrow('API error: 502');
  });

  it("still prefers the API's own message when there is one", async () => {
    mockError(503, 'could not list the warehouse\u2019s tables');
    await expect(
      discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse'),
    ).rejects.toThrow('could not list the warehouse\u2019s tables');
  });

  it('an unreadable 2xx body is an error, not an empty result', async () => {
    // Returning nothing here would look like "this warehouse has no tables".
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => { throw new SyntaxError('truncated'); },
    });
    await expect(
      discoveryScopeApi.listAvailableTables('proj-1', undefined, 'warehouse'),
    ).rejects.toThrow('unreadable response');
  });
});

describe('effectiveTables', () => {
  const all = ['public.orders', 'public.customers', 'public.events_v1'];

  it('none mode returns the full list', () => {
    expect(effectiveTables('none', ['public.orders'], all)).toEqual(all);
  });

  it('empty tables list is treated as none', () => {
    expect(effectiveTables('allow', [], all)).toEqual(all);
  });

  it('allow keeps the intersection in input order', () => {
    expect(effectiveTables('allow', ['public.orders', 'public.customers'], all)).toEqual([
      'public.orders', 'public.customers',
    ]);
  });

  it('deny drops the intersection', () => {
    expect(effectiveTables('deny', ['public.events_v1'], all)).toEqual([
      'public.orders', 'public.customers',
    ]);
  });

  it('out-of-set tables are ignored', () => {
    // "public.ghost" not in the warehouse list — allow mode just keeps the
    // intersection, no error.
    expect(effectiveTables('allow', ['public.orders', 'public.ghost'], all)).toEqual([
      'public.orders',
    ]);
  });
});
