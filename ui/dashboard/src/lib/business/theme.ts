// Light or dark, and the ONE place that knows how that choice is stored
// (#519).
//
// The mobile client has no switch: MaterialApp gets `theme` and `darkTheme`
// and no `themeMode`, which is ThemeMode.system, and this view followed it
// with a bare `prefers-color-scheme` media query. On a phone that is the
// whole story — the OS switch is one swipe away and it is the only one
// anybody expects. On a desktop browser it is not: the OS setting is several
// screens deep, a reader who wants this app dark for an hour has no way to
// say so, and Can looked for one and did not find it. So the three states
// Flutter itself names are offered — system, light, dark — with system the
// default, which keeps today's behaviour for everyone who never touches it.
//
// STORAGE. A cookie, for the same reason the view-mode preference is one
// (`view-mode.ts`): the tenant stores no per-user preferences yet, and this
// has to be known SERVER-SIDE. The /b layout reads it and stamps the choice
// on the shell it renders, so the first paint is already the right palette —
// no script before paint, and no flash of the wrong one.
//
// NOT httpOnly, unlike the view mode: the client writes this one, and a
// round-trip to a route handler to change a colour would mean a navigation
// for a preference that should land on the frame it is clicked.

/** The preference cookie's name. Read and written only through here. */
export const THEME_COOKIE = 'dbx_theme';

/** The three states, Flutter's ThemeMode by another name. */
export type BusinessTheme = 'system' | 'light' | 'dark';

export const THEMES: BusinessTheme[] = ['system', 'light', 'dark'];

/** A year, as with the view mode: it is a preference, not a credential. */
export const THEME_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * The slice of a cookie store the server can satisfy — `cookies()` in a
 * server component. Structural, so this module imports nothing.
 */
export interface CookieJar {
  get(name: string): { value: string } | undefined;
}

/**
 * The theme this request asked for. Anything unrecognised — no cookie, an
 * empty one, a value from a future build — is `system`, which is the
 * behaviour every deployment has today.
 */
export function readTheme(jar: CookieJar): BusinessTheme {
  const value = jar.get(THEME_COOKIE)?.value;
  return value === 'light' || value === 'dark' ? value : 'system';
}

/**
 * Remember [theme] for next time. Client-side; a no-op where there is no
 * document, so a server render can call the same function.
 */
export function rememberTheme(theme: BusinessTheme): void {
  if (typeof document === 'undefined') return;
  // `secure` only over HTTPS: an on-prem dashboard behind plain HTTP is a
  // supported deployment, and a secure cookie there is simply dropped —
  // the preference would survive the click and not the reload.
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; secure' : '';
  document.cookie =
    `${THEME_COOKIE}=${theme}; path=/; max-age=${THEME_MAX_AGE_SECONDS}; samesite=lax${secure}`;
}

/** What to call each state on a control. */
export function themeLabel(theme: BusinessTheme): string {
  switch (theme) {
    case 'light':
      return 'Light';
    case 'dark':
      return 'Dark';
    default:
      return 'System';
  }
}
