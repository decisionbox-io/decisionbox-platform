'use client';

// The person's bots in the active project and their unread cards. Polled
// once a minute and whenever the tab comes back into view, and refreshed at
// once when this tab changes a bot or reads one (`announceBotsChanged`), so
// the sidebar never lags behind the screen the person is looking at.

import { useCallback, useEffect, useState } from 'react';
import { botsApi, type BotList, type BotNav, type PersonalOrder, type BotsUnread, type TeamList } from '@/lib/bots-api';

const EVENT = 'dbx-bots-changed';
export const BOTS_POLL_MS = 60_000;

/** Tells every list and badge in this tab to look again. */
export function announceBotsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(EVENT));
}

function usePolled<T>(enabled: boolean, load: () => Promise<T>): T | null {
  // Kept with the loader that read it: after a project switch the previous
  // project's bots are not shown under the new one while it loads.
  const [read, setRead] = useState<{ load: () => Promise<T>; value: T } | null>(null);
  // A sidebar is a courtesy: a failed poll keeps the last value rather than
  // flashing an error.
  const refresh = useCallback(() => {
    load().then((value) => setRead({ load, value }), () => undefined);
  }, [load]);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    const timer = window.setInterval(refresh, BOTS_POLL_MS);
    const onFocus = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener(EVENT, refresh);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(EVENT, refresh);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled, refresh]);
  return enabled && read?.load === load ? read.value : null;
}

export function useBotsUnread(enabled: boolean): BotsUnread | null {
  return usePolled(enabled, botsApi.unread);
}

export function useProjectBots(projectId: string | null | undefined, enabled: boolean): BotList | null {
  const load = useCallback(() => (projectId ? botsApi.list(projectId) : Promise.reject(new Error('no project'))), [projectId]);
  return usePolled(enabled && Boolean(projectId), load);
}

export function useTeamBots(projectId: string | null | undefined, enabled: boolean): TeamList | null {
  const load = useCallback(() => (projectId ? botsApi.team(projectId) : Promise.reject(new Error('no project'))), [projectId]);
  return usePolled(enabled && Boolean(projectId), load);
}

/** The person's "for you" order in the project, or null until it loads. */
export function usePersonalOrder(projectId: string | null | undefined, enabled: boolean): PersonalOrder | null {
  const load = useCallback(() => (projectId ? botsApi.order(projectId) : Promise.reject(new Error('no project'))), [projectId]);
  return usePolled(enabled && Boolean(projectId), load);
}

export function useBotNav(projectId: string | null | undefined, enabled: boolean): BotNav | null {
  const load = useCallback(() => (projectId ? botsApi.nav(projectId) : Promise.reject(new Error('no project'))), [projectId]);
  return usePolled(enabled && Boolean(projectId), load);
}
