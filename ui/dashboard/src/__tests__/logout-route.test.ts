/**
 * @jest-environment node
 */

// Federated-logout route (advanced RBAC #321). Clearing the local cookie alone
// leaves the IdP SSO session alive, so logout must also hit the IdP end-session
// endpoint. These cover: endpoint resolution (discovery vs AUTH_LOGOUT_URL
// override), id_token_hint recovered by decoding the session cookie server-side
// (incl. chunk reassembly and the exact decode salt/secret — some IdPs like Okta
// require the hint; the id_token is never on the client Session and no token
// refresh runs here), cookie clearing, and the local-only fallback.
//
// `decode` is mocked because next-auth/jwt is ESM (the repo mocks next-auth in
// tests); the real encode→decode+salt round-trip is verified separately.

const mockGetDiscovery = jest.fn();
const mockDecode = jest.fn();
const mockDelete = jest.fn();
let cookieList: { name: string; value: string }[] = [];

jest.mock('@/lib/oidc-refresh', () => ({ getDiscovery: (u: string) => mockGetDiscovery(u) }));
jest.mock('next-auth/jwt', () => ({ decode: (p: unknown) => mockDecode(p) }));
jest.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => cookieList, delete: mockDelete }),
}));

import { GET } from '@/app/api/auth/logout/route';

const SECRET = 'dbx-local-rbac-test-secret-0123456789abcd';
const ENDPOINT = 'http://localhost:8480/realms/dbx/protocol/openid-connect/logout';
const ORIGINAL_ENV = process.env;

beforeEach(() => {
  jest.resetAllMocks();
  cookieList = [];
  process.env = { ...ORIGINAL_ENV };
  process.env.NEXTAUTH_URL = 'http://localhost:3321';
  process.env.AUTH_CLIENT_ID = 'dbx-dashboard';
  process.env.AUTH_SECRET = SECRET;
  delete process.env.AUTH_LOGOUT_URL;
  delete process.env.AUTH_ISSUER_URL;
});
afterAll(() => {
  process.env = ORIGINAL_ENV;
});

test('sends id_token_hint decoded from the session cookie (right salt + secret)', async () => {
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';
  mockGetDiscovery.mockResolvedValue({ token_endpoint: 't', end_session_endpoint: ENDPOINT });
  cookieList = [{ name: 'authjs.session-token', value: 'RAW_TOKEN' }];
  mockDecode.mockResolvedValue({ idToken: 'ID_HINT_XYZ' });

  const u = new URL((await GET()).headers.get('location')!);
  expect(u.origin + u.pathname).toBe(ENDPOINT);
  expect(u.searchParams.get('id_token_hint')).toBe('ID_HINT_XYZ');
  expect(u.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:3321/login');
  expect(u.searchParams.get('client_id')).toBe('dbx-dashboard');
  // Decoded with the raw cookie value, the app secret, and salt = cookie name.
  expect(mockDecode).toHaveBeenCalledWith({ token: 'RAW_TOKEN', secret: SECRET, salt: 'authjs.session-token' });
  expect(mockDelete).toHaveBeenCalledWith('authjs.session-token');
});

test('reassembles chunked session cookies in order before decoding', async () => {
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';
  mockGetDiscovery.mockResolvedValue({ token_endpoint: 't', end_session_endpoint: ENDPOINT });
  // Chunks presented out of order — the route must sort .0 before .1.
  cookieList = [
    { name: 'authjs.session-token.1', value: 'PART1' },
    { name: 'authjs.session-token.0', value: 'PART0' },
  ];
  mockDecode.mockImplementation(({ token }: { token: string }) =>
    token === 'PART0PART1' ? Promise.resolve({ idToken: 'CHUNKED_ID' }) : Promise.resolve(null),
  );

  const u = new URL((await GET()).headers.get('location')!);
  expect(u.searchParams.get('id_token_hint')).toBe('CHUNKED_ID');
  expect(mockDelete).toHaveBeenCalledWith('authjs.session-token.0');
  expect(mockDelete).toHaveBeenCalledWith('authjs.session-token.1');
});

test('logs out without a hint when there is no session cookie', async () => {
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';
  mockGetDiscovery.mockResolvedValue({ token_endpoint: 't', end_session_endpoint: ENDPOINT });

  const u = new URL((await GET()).headers.get('location')!);
  expect(u.origin + u.pathname).toBe(ENDPOINT);
  expect(u.searchParams.has('id_token_hint')).toBe(false);
  expect(u.searchParams.get('client_id')).toBe('dbx-dashboard');
  expect(mockDecode).not.toHaveBeenCalled();
});

test('logs out without a hint when decode fails (best-effort)', async () => {
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';
  mockGetDiscovery.mockResolvedValue({ token_endpoint: 't', end_session_endpoint: ENDPOINT });
  cookieList = [{ name: 'authjs.session-token', value: 'RAW' }];
  mockDecode.mockRejectedValue(new Error('bad secret'));

  const u = new URL((await GET()).headers.get('location')!);
  expect(u.origin + u.pathname).toBe(ENDPOINT);
  expect(u.searchParams.has('id_token_hint')).toBe(false);
});

test('AUTH_LOGOUT_URL overrides discovery', async () => {
  process.env.AUTH_LOGOUT_URL = 'https://idp.example.com/logout';
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';

  const u = new URL((await GET()).headers.get('location')!);
  expect(u.origin + u.pathname).toBe('https://idp.example.com/logout');
  expect(mockGetDiscovery).not.toHaveBeenCalled();
});

test('falls back to local /login when no issuer is configured', async () => {
  const res = await GET();
  expect(res.headers.get('location')).toBe('http://localhost:3321/login');
  expect(mockGetDiscovery).not.toHaveBeenCalled();
});

test('falls back to local /login when discovery lacks end_session_endpoint', async () => {
  process.env.AUTH_ISSUER_URL = 'http://localhost:8480/realms/dbx';
  mockGetDiscovery.mockResolvedValue({ token_endpoint: 't' });

  const res = await GET();
  expect(res.headers.get('location')).toBe('http://localhost:3321/login');
});
