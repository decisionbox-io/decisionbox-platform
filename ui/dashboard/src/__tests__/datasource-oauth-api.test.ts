import {
  authorizationCodeMethod, datasourceOAuthApi, signsInWith, FLOW_AUTHORIZATION_CODE,
} from '@/lib/datasource-oauth-api';
import type { AuthMethod, ProviderMeta } from '@/lib/api';

const threeLegged = {
  id: 'oauth_user',
  name: 'Sign in with Google',
  description: '',
  fields: [],
  flow: FLOW_AUTHORIZATION_CODE,
  authorization: { provider: 'example', auth_url: 'https://accounts.example/auth', token_url: 'https://oauth.example/token', scopes: ['read'] },
};

const keyMethod = { id: 'sa_key', name: 'Key', description: '', fields: [] };

function providerWith(...auth_methods: AuthMethod[]): ProviderMeta {
  return { id: 'ga4', name: 'Analytics', description: '', config_fields: [], auth_methods };
}

describe('authorizationCodeMethod', () => {
  test('finds the three-legged method among others', () => {
    expect(authorizationCodeMethod(providerWith(keyMethod, threeLegged))?.id).toBe('oauth_user');
  });

  test('a provider with only static methods has none', () => {
    expect(authorizationCodeMethod(providerWith(keyMethod))).toBeUndefined();
    expect(authorizationCodeMethod(undefined)).toBeUndefined();
  });

  // A method declaring the flow without endpoints cannot start a consent, so
  // offering a button for it would produce a dead end rather than a sign-in.
  test('ignores a flow with no endpoints', () => {
    const broken = { ...threeLegged, authorization: undefined };
    expect(authorizationCodeMethod(providerWith(broken))).toBeUndefined();
  });
});

describe('signsInWith', () => {
  const provider = providerWith(threeLegged, keyMethod);

  test('offers the sign-in when the data source is configured for it', () => {
    expect(signsInWith(provider, 'oauth_user')?.id).toBe('oauth_user');
  });

  // The server refuses an authorization for a source configured another way,
  // so offering the button would hand the user a failure instead of a flow.
  test('does not offer it for a source configured another way', () => {
    expect(signsInWith(provider, 'sa_key')).toBeUndefined();
  });

  // An unset method is not consent: a source saved while the provider offered
  // one method was configured under that one, and the server refuses it too.
  test('does not offer it for a source with no stored method', () => {
    expect(signsInWith(provider, undefined)).toBeUndefined();
    expect(signsInWith(provider, '')).toBeUndefined();
  });
});

// The registration is not a data-source endpoint: one registered client serves
// every consumer of that OAuth provider. Pinning the path here is what keeps the
// client and the server agreeing about where it lives.
describe('the app-registration endpoint', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  function captureFetch() {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: {} }) });
    }) as unknown as typeof fetch;
    return calls;
  }

  test('getApp reads the shared registration', async () => {
    const calls = captureFetch();
    await datasourceOAuthApi.getApp('google');
    expect(calls[0].url).toBe('/api/v1/integrations/oauth-apps/google');
  });

  test('saveApp writes it, and the provider is encoded', async () => {
    const calls = captureFetch();
    await datasourceOAuthApi.saveApp('odd/provider', { client_id: 'cid' });
    expect(calls[0].url).toBe('/api/v1/integrations/oauth-apps/odd%2Fprovider');
    expect(calls[0].init?.method).toBe('PUT');
    expect(calls[0].init?.body).toBe(JSON.stringify({ client_id: 'cid' }));
  });
});
