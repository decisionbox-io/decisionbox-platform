'use client';

import { createContext, useContext, type ReactNode } from 'react';

/**
 * Set by the business view's admin Settings (24 Dec 2026). A full-view page
 * rendered there is the same page, with the same components doing the same
 * things: only the frame around it changes, so `Shell` drops the full view's
 * sidebar and top bar and renders the page's content alone.
 */
const EmbeddedShellContext = createContext(false);

export function EmbeddedShellProvider({ children }: { children: ReactNode }) {
  return <EmbeddedShellContext.Provider value>{children}</EmbeddedShellContext.Provider>;
}

export function useEmbeddedShell(): boolean {
  return useContext(EmbeddedShellContext);
}
