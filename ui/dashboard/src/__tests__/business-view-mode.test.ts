/**
 * The business view's mode (#519): reading the preference, the cookie's
 * attributes, and the guard on the switch's destination.
 *
 * The destination guard is the one with a security consequence — the switch
 * takes where to land from a form field — so the failure cases are the point
 * of this file, not the happy path.
 */

import {
  BUSINESS_MODE,
  VIEW_MODE_COOKIE,
  isBusinessMode,
  isSecureRequest,
  readViewMode,
  viewModeCookieOptions,
} from '@/lib/business/view-mode';
import { safeInternalPath } from '@/lib/business/routes';
import {
  BUSINESS_PROJECT_COOKIE,
  isProjectId,
  readBusinessProjectId,
} from '@/lib/business/project-store';

function jar(values: Record<string, string>) {
  return { get: (name: string) => (name in values ? { value: values[name] } : undefined) };
}

describe('readViewMode', () => {
  it('is the business view only for the one known value', () => {
    expect(readViewMode(jar({ [VIEW_MODE_COOKIE]: BUSINESS_MODE }))).toBe('business');
    expect(isBusinessMode(jar({ [VIEW_MODE_COOKIE]: BUSINESS_MODE }))).toBe(true);
  });

  it('is the full dashboard for everything else', () => {
    // Every deployment that has never heard of the business view behaves
    // exactly as it does today.
    expect(readViewMode(jar({}))).toBe('full');
    expect(readViewMode(jar({ [VIEW_MODE_COOKIE]: '' }))).toBe('full');
    expect(readViewMode(jar({ [VIEW_MODE_COOKIE]: 'Business' }))).toBe('full');
    expect(readViewMode(jar({ [VIEW_MODE_COOKIE]: 'full' }))).toBe('full');
    // A value from some future build is not a licence to guess.
    expect(readViewMode(jar({ [VIEW_MODE_COOKIE]: 'business-v2' }))).toBe('full');
    expect(isBusinessMode(jar({}))).toBe(false);
  });
});

describe('viewModeCookieOptions', () => {
  it('is httpOnly and path-wide, and secure only when asked', () => {
    expect(viewModeCookieOptions(true)).toEqual({
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
    });
    // An on-prem dashboard behind plain HTTP is supported, and a `secure`
    // cookie there is dropped by the browser — the toggle would silently do
    // nothing.
    expect(viewModeCookieOptions(false).secure).toBe(false);
  });
});

describe('isSecureRequest', () => {
  it('trusts the first forwarded protocol, then the URL', () => {
    expect(isSecureRequest(new Headers({ 'x-forwarded-proto': 'https' }), 'http://x/y')).toBe(true);
    expect(isSecureRequest(new Headers({ 'x-forwarded-proto': 'https, http' }), 'http://x/y')).toBe(true);
    expect(isSecureRequest(new Headers({ 'x-forwarded-proto': 'http' }), 'https://x/y')).toBe(false);
    expect(isSecureRequest(new Headers(), 'https://x/y')).toBe(true);
    expect(isSecureRequest(new Headers(), 'http://x/y')).toBe(false);
    expect(isSecureRequest(new Headers(), 'not a url')).toBe(false);
  });
});

describe('safeInternalPath', () => {
  it('accepts a path on this origin', () => {
    expect(safeInternalPath('/b')).toBe('/b');
    expect(safeInternalPath('/b/insights?severity=high')).toBe('/b/insights?severity=high');
    expect(safeInternalPath('/projects/6a8f4e5c3ac07d0f268a2bc1/settings')).toBe(
      '/projects/6a8f4e5c3ac07d0f268a2bc1/settings',
    );
  });

  it('refuses anything that could leave this origin', () => {
    // A protocol-relative URL: one leading slash is not enough on its own.
    expect(safeInternalPath('//evil.example/')).toBeNull();
    expect(safeInternalPath('/\\evil.example/')).toBeNull();
    expect(safeInternalPath('https://evil.example/')).toBeNull();
    expect(safeInternalPath('javascript:alert(1)')).toBeNull();
    expect(safeInternalPath('b/insights')).toBeNull();
    expect(safeInternalPath('')).toBeNull();
    // A control character can split a header or smuggle a second URL.
    expect(safeInternalPath('/b\nLocation: https://evil.example')).toBeNull();
    expect(safeInternalPath('/b\u0000')).toBeNull();
  });
});

describe('the active-project cookie', () => {
  it('only accepts a project id', () => {
    expect(isProjectId('6a8f4e5c3ac07d0f268a2bc1')).toBe(true);
    expect(isProjectId('6A8F4E5C3AC07D0F268A2BC1')).toBe(true);
    expect(isProjectId('new')).toBe(false);
    expect(isProjectId('6a8f4e5c3ac07d0f268a2bc')).toBe(false); // 23 chars
    expect(isProjectId('../../etc/passwd')).toBe(false);
    expect(isProjectId(undefined)).toBe(false);
  });

  it('reads a selection, and treats anything else as none', () => {
    expect(readBusinessProjectId(jar({ [BUSINESS_PROJECT_COOKIE]: '6a8f4e5c3ac07d0f268a2bc1' }))).toBe(
      '6a8f4e5c3ac07d0f268a2bc1',
    );
    expect(readBusinessProjectId(jar({}))).toBeNull();
    expect(readBusinessProjectId(jar({ [BUSINESS_PROJECT_COOKIE]: 'not-an-id' }))).toBeNull();
  });
});
