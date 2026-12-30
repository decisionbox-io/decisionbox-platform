'use client';

// Which UI the reader is in — the full dashboard, or the business view (#519).
//
// Resolved on the SERVER, in the root layout, from the mode cookie, and handed
// down through this context. That is what makes the decision correct on the
// first paint: a client component that read the cookie itself would render the
// wrong shell during SSR and swap it on hydration, which is the flash the
// business view exists to avoid.

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { ViewMode } from '@/lib/business/view-mode';

// 'full' is the default on purpose: every deployment that has never heard of
// the business view behaves exactly as it does today.
const ViewModeContext = createContext<ViewMode>('full');

/**
 * Whether the reader has ANSWERED which view they want — also from the
 * server, for the same reason.
 *
 * It defaults to `true`: "do not ask". Only the root layout, which has read
 * the cookie, can say otherwise, so a component mounted outside this
 * provider — a test, a page that renders the shell on its own — never
 * raises a dialog nobody asked for.
 */
const ViewChosenContext = createContext<{ chosen: boolean; markChosen: () => void }>({
  chosen: true,
  markChosen: () => {},
});

export function ViewModeProvider({
  mode,
  chosen = true,
  children,
}: {
  mode: ViewMode;
  chosen?: boolean;
  children: ReactNode;
}) {
  // An answer given in this tab without a reload ("stay in the full
  // dashboard" is recorded in place). The server-rendered `chosen` only
  // learns of it on the next full load, and this provider lives in the root
  // layout, which client-side navigation keeps — so the answer is held here,
  // where it outlives the page that asked, rather than in that page's shell,
  // which every navigation mounts afresh.
  const [answered, setAnswered] = useState(false);
  const markChosen = useCallback(() => setAnswered(true), []);
  const value = useMemo(() => ({ chosen: chosen || answered, markChosen }), [chosen, answered, markChosen]);
  return (
    <ViewModeContext.Provider value={mode}>
      <ViewChosenContext.Provider value={value}>{children}</ViewChosenContext.Provider>
    </ViewModeContext.Provider>
  );
}

export function useViewMode(): ViewMode {
  return useContext(ViewModeContext);
}

export function useViewModeChosen(): boolean {
  return useContext(ViewChosenContext).chosen;
}

/** Records that the reader answered, in this tab, for every page after this one. */
export function useMarkViewModeChosen(): () => void {
  return useContext(ViewChosenContext).markChosen;
}
