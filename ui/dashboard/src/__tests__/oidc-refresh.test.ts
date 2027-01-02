import {
  _clearInFlightRefreshesForTests,
  _resetDiscoveryCacheForTests,
  getDiscovery,
  jwtExp,
  refreshAccessToken,
} from '@/lib/oidc-refresh';

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  mockFetch.mockReset();
  _resetDiscoveryCacheForTests();
  _clearInFlightRefreshesForTests();
  process.env = { ...ORIGINAL_ENV };
  process.env.AUTH_ISSUER_URL = 'https://idp.example.com/realms/dbx';
  process.env.AUTH_CLIENT_ID = 'dbx-dashboard';
  process.env.AUTH_CLIENT_SECRET = 'supersecret';
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
});

function mockJSON(status: number, body: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `status ${status}`,
    json: async () => body,
  });
}

function encodeJWT(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${claims}.sig`;
}

describe('jwtExp', () => {
  test('returns exp claim when present', () => {
    expect(jwtExp(encodeJWT({ exp: 1700000000 }))).toBe(1700000000);
  });

  test('returns undefined for missing claim', () => {
    expect(jwtExp(encodeJWT({ sub: 'abc' }))).toBeUndefined();
  });

  test('returns undefined for opaque or malformed tokens', () => {
    expect(jwtExp(undefined)).toBeUndefined();
    expect(jwtExp('opaque')).toBeUndefined();
    expect(jwtExp('not.a.jwt')).toBeUndefined();
  });

  test('recovers exp from a still-valid legacy token (upgrade smoke test)', () => {
    // Simulates a JWT minted by the pre-refresh build, which did not
    // persist apiTokenExp. The auth.ts JWT callback derives the exp from
    // the token payload as a fallback so users are not kicked back to
    // /login on the first request after the upgrade.
    const futureExp = Math.floor(Date.now() / 1000) + 600;
    expect(jwtExp(encodeJWT({ exp: futureExp, sub: 'u1' }))).toBe(futureExp);
  });
});

describe('getDiscovery', () => {
  test('fetches the well-known config and caches it', async () => {
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    const a = await getDiscovery('https://idp.example.com/');
    const b = await getDiscovery('https://idp.example.com');
    expect(a.token_endpoint).toBe('https://idp.example.com/token');
    expect(b.token_endpoint).toBe('https://idp.example.com/token');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://idp.example.com/.well-known/openid-configuration',
    );
  });

  test('clears the cached promise on failure so the next call retries', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: async () => ({}),
    });
    await expect(getDiscovery('https://idp.example.com')).rejects.toThrow(/discovery failed/);
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    const second = await getDiscovery('https://idp.example.com');
    expect(second.token_endpoint).toBe('https://idp.example.com/token');
  });

  test('rejects when token_endpoint is missing', async () => {
    mockJSON(200, { issuer: 'https://idp.example.com' });
    await expect(getDiscovery('https://idp.example.com')).rejects.toThrow(/token_endpoint/);
  });
});

describe('refreshAccessToken', () => {
  test('issues a confidential-client request with HTTP Basic and returns the new tokens', async () => {
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    mockJSON(200, {
      access_token: 'new-access',
      id_token: 'new-id',
      refresh_token: 'rotated-refresh',
      expires_in: 300,
    });

    const result = await refreshAccessToken('old-refresh');

    expect(result.access_token).toBe('new-access');
    expect(result.refresh_token).toBe('rotated-refresh');
    const tokenCall = mockFetch.mock.calls[1];
    expect(tokenCall[0]).toBe('https://idp.example.com/token');
    expect(tokenCall[1].method).toBe('POST');
    expect(tokenCall[1].headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const expected = `Basic ${Buffer.from('dbx-dashboard:supersecret').toString('base64')}`;
    expect(tokenCall[1].headers.Authorization).toBe(expected);
    const body = tokenCall[1].body as URLSearchParams;
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('old-refresh');
    expect(body.get('client_id')).toBeNull();
  });

  test('puts client_id in the body for public clients (no secret)', async () => {
    delete process.env.AUTH_CLIENT_SECRET;
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    mockJSON(200, { access_token: 'a', expires_in: 60 });

    await refreshAccessToken('rt');

    const tokenCall = mockFetch.mock.calls[1];
    expect(tokenCall[1].headers.Authorization).toBeUndefined();
    const body = tokenCall[1].body as URLSearchParams;
    expect(body.get('client_id')).toBe('dbx-dashboard');
  });

  test('surfaces error_description on failure', async () => {
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ error: 'invalid_grant', error_description: 'refresh token expired' }),
    });

    await expect(refreshAccessToken('rt')).rejects.toThrow(/refresh token expired/);
  });

  test('throws when AUTH_ISSUER_URL is missing', async () => {
    delete process.env.AUTH_ISSUER_URL;
    await expect(refreshAccessToken('rt')).rejects.toThrow(/AUTH_ISSUER_URL/);
  });

  test('dedupes concurrent refreshes by refresh_token', async () => {
    // Pre-warm the discovery cache so the concurrent calls below race only on
    // the token endpoint, not on discovery.
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    await getDiscovery(process.env.AUTH_ISSUER_URL as string);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    let resolveToken!: (v: { ok: boolean; status: number; statusText: string; json: () => Promise<unknown> }) => void;
    mockFetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveToken = resolve;
      }),
    );

    const a = refreshAccessToken('shared');
    const b = refreshAccessToken('shared');

    // Flush pending microtasks so the first caller's inner async fn advances
    // past `await getDiscovery(...)` (cached, resolves on a later microtask)
    // and reaches the fetch call to the token endpoint.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Both refreshAccessToken calls share a single in-flight token request,
    // so mockFetch has been invoked once for token (in addition to the
    // pre-warmed discovery call counted above).
    expect(mockFetch).toHaveBeenCalledTimes(2);

    resolveToken({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ access_token: 'shared-access', expires_in: 300 }),
    });

    const [resA, resB] = await Promise.all([a, b]);
    expect(resA.access_token).toBe('shared-access');
    expect(resB.access_token).toBe('shared-access');
  });

  test('refresh failures are evicted immediately so the next call retries', async () => {
    mockJSON(200, { token_endpoint: 'https://idp.example.com/token' });
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ error: 'invalid_grant' }),
    });
    await expect(refreshAccessToken('rt')).rejects.toThrow(/invalid_grant/);

    mockJSON(200, { access_token: 'recovered', expires_in: 300 });
    const ok = await refreshAccessToken('rt');
    expect(ok.access_token).toBe('recovered');
  });
});
