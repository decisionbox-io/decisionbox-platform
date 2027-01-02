// The business view's active project.
//
// No /b route carries a project id: the active project is ambient, as it is in
// the mobile client (`workspace.selectedProjectId`), so that the paths are the
// mobile app's paths. It lives in a cookie rather than localStorage for two
// reasons — the business shell reads it on the server so the first paint is
// already the right project, and the middleware writes it when it maps a
// full-view link, so a colleague's link to project B does not render project
// A's findings.
//
// Unlike the mode cookie (see view-mode.ts) this one is NOT httpOnly: the
// project switcher writes it from the client. It is an id the reader can
// already see in the URL of the full view; nothing is protected by hiding it.

import type { CookieJar } from '@/lib/business/view-mode';

export const BUSINESS_PROJECT_COOKIE = 'dbx_b_project';

/** Same lifetime as the mode it accompanies. */
export const BUSINESS_PROJECT_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * A project id is a Mongo ObjectID hex string. Validated on the way in and on
 * the way out: the value reaches us from a cookie and from a URL path, and it
 * is interpolated into API paths, so anything that is not an id is treated as
 * no selection at all.
 */
const PROJECT_ID = /^[0-9a-fA-F]{24}$/;

export function isProjectId(value: string | null | undefined): boolean {
  return typeof value === 'string' && PROJECT_ID.test(value);
}

/** The active project id from a cookie store, or null when none is selected. */
export function readBusinessProjectId(jar: CookieJar): string | null {
  const value = jar.get(BUSINESS_PROJECT_COOKIE)?.value;
  return isProjectId(value) ? (value as string) : null;
}

/**
 * Remembers [projectId] as the active project, from the client.
 *
 * Writing the cookie directly rather than posting to the server keeps project
 * switching a single render: the shell already holds the project list, so
 * there is nothing to re-fetch and nothing to reload.
 */
export function rememberBusinessProjectId(projectId: string): void {
  if (typeof document === 'undefined' || !isProjectId(projectId)) return;
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:';
  document.cookie =
    `${BUSINESS_PROJECT_COOKIE}=${projectId}; Path=/; Max-Age=${BUSINESS_PROJECT_MAX_AGE_SECONDS}` +
    `; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * The active project as the BROWSER has it, right now.
 *
 * For code that has to know which project is on screen after its own
 * component is gone — a late answer resolving into a screen the reader has
 * navigated away from. React state and refs both stop being true at that
 * point; the cookie does not.
 */
export function currentBusinessProjectId(): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = `${BUSINESS_PROJECT_COOKIE}=`;
  for (const part of document.cookie.split(';')) {
    const row = part.trim();
    if (!row.startsWith(prefix)) continue;
    const value = decodeURIComponent(row.slice(prefix.length));
    return isProjectId(value) ? value : null;
  }
  return null;
}

/** Forgets the active project — used when the cookie names one that is gone. */
export function forgetBusinessProjectId(): void {
  if (typeof document === 'undefined') return;
  document.cookie = `${BUSINESS_PROJECT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}
