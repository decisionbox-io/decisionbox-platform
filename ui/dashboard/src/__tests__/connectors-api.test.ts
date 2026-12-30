import {
  GDRIVE_KIND,
  connectorsApi,
  summarizeSelections,
} from '@/lib/connectors-api';
import { PickedItem } from '@/lib/sources-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess<T>(data: T, status = 200) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status,
    json: async () => ({ data }),
  });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    json: async () => ({ error }),
  });
}

function lastCall(): [string, RequestInit] {
  return mockFetch.mock.calls[0] as [string, RequestInit];
}

describe('connectorsApi instance config', () => {
  it('reads the browser-safe config for a connector kind', async () => {
    mockSuccess({
      kind: 'gdrive',
      configured: true,
      config: { client_id: 'cid', api_key: 'key', app_id: '123' },
      has_client_secret: true,
      config_fields: [],
    });

    const cfg = await connectorsApi.getConfig(GDRIVE_KIND);

    const [url] = lastCall();
    expect(url).toBe('/api/v1/integrations/connectors/gdrive/config');
    expect(cfg.configured).toBe(true);
    expect(cfg.has_client_secret).toBe(true);
    // The secret itself is never part of the contract.
    expect(cfg.config).not.toHaveProperty('client_secret');
  });

  it('PUTs the app registration and reports the resulting state', async () => {
    mockSuccess({ configured: true });

    const result = await connectorsApi.saveConfig(GDRIVE_KIND, {
      client_id: 'cid',
      client_secret: 'sec',
      api_key: 'key',
      app_id: '123',
    });

    const [url, init] = lastCall();
    expect(url).toBe('/api/v1/integrations/connectors/gdrive/config');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({
      client_id: 'cid', client_secret: 'sec', api_key: 'key', app_id: '123',
    });
    expect(result.configured).toBe(true);
  });

  it('surfaces the API error message', async () => {
    mockError(400, 'unknown config field: refresh_token');
    await expect(
      connectorsApi.saveConfig(GDRIVE_KIND, { refresh_token: 'x' }),
    ).rejects.toThrow('unknown config field: refresh_token');
  });

  it('reports a transport failure as a connectivity error', async () => {
    mockFetch.mockRejectedValueOnce(new Error('boom'));
    await expect(connectorsApi.getConfig()).rejects.toThrow(/Cannot connect to DecisionBox API/);
  });
});

describe('connectorsApi connections', () => {
  it('lists a project\'s connections', async () => {
    mockSuccess({ connections: [] });
    await connectorsApi.listConnections('proj-1');
    expect(lastCall()[0]).toBe('/api/v1/projects/proj-1/connections');
  });

  it('exchanges an authorization code and returns a picker token', async () => {
    mockSuccess({
      connection: { id: 'c1', provider: 'google', consumer: 'gdrive', display_name: 'alice@acme' },
      picker_token: { access_token: 'picker-at', scope: 'drive.file' },
    }, 201);

    const resp = await connectorsApi.createConnection('proj-1', {
      consumer: GDRIVE_KIND, code: 'abc',
    });

    const [url, init] = lastCall();
    expect(url).toBe('/api/v1/projects/proj-1/connections');
    expect(init.method).toBe('POST');
    // No redirect_uri: the backend uses the deployment's configured origin.
    expect(JSON.parse(init.body as string)).toEqual({
      consumer: 'gdrive', code: 'abc',
    });
    expect(resp.picker_token?.access_token).toBe('picker-at');
  });

  it('mints a picker token for an existing connection', async () => {
    mockSuccess({ access_token: 'picker-at' });
    await connectorsApi.pickerToken('proj-1', 'c1');
    const [url, init] = lastCall();
    expect(url).toBe('/api/v1/projects/proj-1/connections/c1/token');
    expect(init.method).toBe('POST');
  });

  it('deletes a connection', async () => {
    mockSuccess({ status: 'deleted' });
    await connectorsApi.deleteConnection('proj-1', 'c1');
    const [url, init] = lastCall();
    expect(url).toBe('/api/v1/projects/proj-1/connections/c1');
    expect(init.method).toBe('DELETE');
  });

  it('propagates a 409 when the credential is gone', async () => {
    mockError(409, 'connection credential is missing or was revoked; reconnect the account');
    await expect(connectorsApi.pickerToken('proj-1', 'c1')).rejects.toThrow(/reconnect the account/);
  });
});

describe('connectorsApi.available', () => {
  // Connectors are off by default and every route 404s when the plugin is not
  // mounted, so the dashboard uses this to decide whether to offer the feature.
  it('reports unavailable on a 404 and never reads the body', async () => {
    const json = jest.fn();
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, json });

    expect(await connectorsApi.available('proj-1')).toBe(false);
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/projects/proj-1/connections');
    // An unmounted route answers with the router's plain-text 404, not JSON.
    expect(json).not.toHaveBeenCalled();
  });

  it('reports available on a 200', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: { connections: [] } }) });
    expect(await connectorsApi.available('proj-1')).toBe(true);
  });

  // Only a 404 means "absent". A server error leaves the feature visible so the
  // real failure surfaces where the user can see it, rather than silently
  // hiding a licensed feature.
  it('does not hide the feature on a server error', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    expect(await connectorsApi.available('proj-1')).toBe(true);
  });

  it('reports unavailable when the API cannot be reached', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('network down'));
    expect(await connectorsApi.available('proj-1')).toBe(false);
  });
});

describe('summarizeSelections', () => {
  const folder: PickedItem = { external_id: 'f', is_folder: true, name: 'F', mime_type: '' };
  const file: PickedItem = { external_id: 'x', is_folder: false, name: 'X', mime_type: '' };

  it.each([
    [undefined, 'No selections'],
    [[], 'No selections'],
    [[folder], '1 folder'],
    [[folder, folder], '2 folders'],
    [[file], '1 file'],
    [[folder, file, file], '1 folder, 2 files'],
  ])('renders %p as %p', (selections, expected) => {
    expect(summarizeSelections(selections as PickedItem[] | undefined)).toBe(expected);
  });
});
