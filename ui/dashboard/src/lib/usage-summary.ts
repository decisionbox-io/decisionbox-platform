// Which executive summary this tab is showing right now, for usage analytics
// (#539). The path cannot say: the business view's Summaries screen shows the
// newest summary without one in its URL, and a summary page that is still
// being written, or failed, shows no summary at all. So the components that
// render a summary declare it while — and only while — it is on screen, and
// the tracker reads it. Module scope: a fact about this document, like
// BusinessProvider's tab project.

import { useEffect } from 'react';

let shown: string | null = null;

/** The discovery whose summary is on screen, or null. */
export function shownSummary(): string | null {
  return shown;
}

/**
 * Declares `discoveryId`'s summary on screen while `readable` is true. Pass
 * readable=false while it is loading, being written or failed.
 */
export function useShownSummary(discoveryId: string | null | undefined, readable: boolean): void {
  useEffect(() => {
    if (!discoveryId || !readable) return;
    shown = discoveryId;
    return () => {
      if (shown === discoveryId) shown = null;
    };
  }, [discoveryId, readable]);
}
