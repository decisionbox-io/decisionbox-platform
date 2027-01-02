// Settings is a screen of its own (Can, 24 Dec 2026): no sidebar, and a way
// back to where the reader was. The shell remembers the last page outside
// Settings, for this tab only; Settings' "Back to DecisionBox" returns there.

import { businessRoutes } from './routes';

const KEY = 'dbx-b-before-settings';

/** Whether this address is Settings, or a page in it. */
export function inSettings(pathname: string): boolean {
  return pathname === businessRoutes.settings || pathname.startsWith(`${businessRoutes.settings}/`);
}

/** Remembers the page open now, and the project it was for. */
/** A new project's setup: a screen of its own, as Settings is. */
export function inNewProject(pathname: string): boolean {
  return pathname === businessRoutes.newProject || pathname.startsWith(`${businessRoutes.newProject}/`);
}

export function rememberPage(projectId: string | null): void {
  try {
    const url = window.location.pathname + window.location.search;
    sessionStorage.setItem(KEY, JSON.stringify({ url, projectId }));
  } catch {
    // Storage refused (a private window's quota): the way back is the Feed.
  }
}

/**
 * Where "Back to DecisionBox" goes: the page remembered, or the Feed. The
 * Feed too when the project was changed in Settings, since the remembered
 * page belongs to the other one and opening it would switch back.
 */
export function returnAddress(projectId: string | null): string {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { url?: unknown; projectId?: unknown } | null;
    const url = typeof saved?.url === 'string' ? saved.url : '';
    if (url.startsWith(`${businessRoutes.home}`) && !inSettings(url.split('?')[0]) && saved?.projectId === projectId) return url;
  } catch {
    // Nothing usable stored.
  }
  return businessRoutes.home;
}
