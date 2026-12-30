import { consentScopes } from '@/lib/google-signin';

// What the consent asks for is the union of the two declared lists: the scopes
// the grant must carry, and the ones that only buy a label.
describe('consentScopes', () => {
  it('asks for the required scopes and the identity scopes together', () => {
    expect(consentScopes({
      scopes: ['analytics.readonly'],
      identity_scopes: ['openid', 'userinfo.email'],
    })).toBe('analytics.readonly openid userinfo.email');
  });

  // A method that declares no identity capability must not have "undefined"
  // appended to what it asks Google for.
  it('asks for nothing extra when a method declares no identity scopes', () => {
    expect(consentScopes({ scopes: ['analytics.readonly'] })).toBe('analytics.readonly');
  });

  // Go serialises a nil slice as null, not as [], and a method that requires no
  // scopes is legal — the exchange accepts one. Both lists arrive absent, and
  // spreading either would throw before the popup opens.
  it('survives a method whose scope lists are absent', () => {
    expect(consentScopes({} as { scopes?: string[] })).toBe('');
    expect(consentScopes({
      scopes: undefined,
      identity_scopes: ['openid'],
    })).toBe('openid');
  });
});
