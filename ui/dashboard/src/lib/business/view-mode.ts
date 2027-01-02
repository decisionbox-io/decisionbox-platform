// The business view's on/off switch, and the ONE place that knows how the
// preference is stored.
//
// The business view (#519) is a second, read-only UI under /b that mirrors the
// mobile client. A user turns it on for themselves; with it on, the full
// dashboard's routes lead back into the business view.
//
// STORAGE. A cookie, because the tenant stores no per-user preferences today
// (enterprise#512, "There is nothing today"). It is read SERVER-SIDE — by the
// middleware and by the root layout — so the first paint is already the right
// shell and there is no flash of the wrong UI. When #512's profile document
// lands, the profile becomes the source of truth and this cookie stays the fast
// path: that swap is this file, because nothing else knows the cookie's name.
//
// httpOnly on purpose: only server code reads the mode. Nothing on the client
// needs to — in the full view the mode is 'full' by construction, since a
// 'business' cookie means the user never got there.

/** The mode cookie's name. Read only through the helpers below. */
export const VIEW_MODE_COOKIE = 'dbx_view';

/** The only value that turns the business view on. */
export const BUSINESS_MODE = 'business';

/**
 * The other answer, written as a VALUE rather than by clearing the cookie.
 *
 * It reads identically to no cookie at all — `readViewMode` answers 'full'
 * for both — but it is the difference between "this reader chose the
 * dashboard" and "this reader has never been asked", which is what lets the
 * dashboard ask once and then stop (`components/business/ViewChooser.tsx`).
 */
export const FULL_MODE = 'full';

export type ViewMode = 'business' | 'full';

/**
 * The slice of a cookie store both callers can satisfy: `NextRequest.cookies`
 * in the middleware and the store `cookies()` returns in a server component.
 * Declared structurally so this module imports nothing and stays trivially
 * testable.
 */
export interface CookieJar {
  get(name: string): { value: string } | undefined;
}

/**
 * How long the preference lasts without being re-set. A year: it is a UI
 * preference, not a credential, and a reader who picked the business view
 * should not be dropped back into the operator dashboard because a month
 * passed. Not an env var — a deployment has no reason to tune it, and #512
 * replaces the storage entirely.
 */
export const VIEW_MODE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * The mode this request is in. Anything other than the one known value — an
 * absent cookie, an empty one, a value from a future build — is the full
 * dashboard, which is the behaviour every deployment has today.
 */
export function readViewMode(jar: CookieJar): ViewMode {
  return jar.get(VIEW_MODE_COOKIE)?.value === BUSINESS_MODE ? BUSINESS_MODE : 'full';
}

export function isBusinessMode(jar: CookieJar): boolean {
  return readViewMode(jar) === BUSINESS_MODE;
}

/**
 * Whether this reader has answered which view they want.
 *
 * False for a cookie that is absent, empty, or holds a value this build does
 * not know — all of which are "ask me", and all of which behave as the full
 * dashboard until they do.
 */
export function hasChosenViewMode(jar: CookieJar): boolean {
  const value = jar.get(VIEW_MODE_COOKIE)?.value;
  return value === BUSINESS_MODE || value === FULL_MODE;
}

/** Cookie attributes shared by the mode cookie and the one that clears it. */
export function viewModeCookieOptions(secure: boolean) {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
  };
}

/**
 * Whether this request reached us over HTTPS, which is the only case where the
 * cookie may be marked `secure`. An on-prem dashboard behind plain HTTP is a
 * supported deployment, and a `secure` cookie there is simply dropped — the
 * toggle would silently do nothing. Mirrors how the cloud overlay's auth
 * callback decides the same thing.
 */
export function isSecureRequest(headers: Headers, url: string): boolean {
  const forwarded = headers.get('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0].trim() === 'https';
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}
