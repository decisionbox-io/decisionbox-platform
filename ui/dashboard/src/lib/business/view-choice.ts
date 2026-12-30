'use client';

// Cards or a list (Can, 25 Dec: "cards default just like previous version and
// if user wants, they can choose list view as existing"). Findings, a saved
// list and the Feed each remember the reader's choice on this device; Cards
// until they choose.

import { useCallback, useSyncExternalStore } from 'react';

export type ListView = 'cards' | 'list';
export type ViewScreen = 'findings' | 'lists' | 'feed';

const key = (screen: ViewScreen) => `dbx-b-view-${screen}`;
const CHANGED = 'dbx-b-view-changed';
// This page's choices, for a browser that will not store them.
const chosen = new Map<ViewScreen, ListView>();

function read(screen: ViewScreen): ListView {
  try {
    const stored = localStorage.getItem(key(screen));
    if (stored === 'list' || stored === 'cards') return stored;
  } catch {
    /* Storage refused: this page's choice, if any. */
  }
  return chosen.get(screen) ?? 'cards';
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('storage', onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/** The view a screen is shown in, and the way to change it. */
export function useListView(screen: ViewScreen): [ListView, (view: ListView) => void] {
  const view = useSyncExternalStore(subscribe, () => read(screen), () => 'cards' as const);
  const choose = useCallback(
    (next: ListView) => {
      chosen.set(screen, next);
      try {
        localStorage.setItem(key(screen), next);
      } catch {
        /* Not remembered on this device, only on this page. */
      }
      window.dispatchEvent(new Event(CHANGED));
    },
    [screen],
  );
  return [view, choose];
}
