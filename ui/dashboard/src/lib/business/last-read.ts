// Where the reader was, so a list can show them (#519).
//
// Coming back from a finding to the list it was opened from, the card they
// were just in is marked — otherwise a reader who opens the fourth of fifty
// cards, reads it, and comes back has to find their place again.
//
// Per browser and per kind, in sessionStorage rather than a cookie: it is a
// position within one sitting, it is of no interest to the server, and it
// should not follow the reader into tomorrow's visit.

import type { FindingKind } from '@/lib/business/finding';

function key(projectId: string, kind: FindingKind): string {
  return `dbx-b-last:${projectId}:${kind}`;
}

/** Remember the finding just opened. */
export function rememberLastOpened(projectId: string, kind: FindingKind, findingId: string): void {
  try {
    window.sessionStorage.setItem(key(projectId, kind), findingId);
  } catch {
    // A browser with storage switched off simply does not mark the card.
  }
}

/** The finding last opened from this list, if any. */
export function readLastOpened(projectId: string, kind: FindingKind): string | null {
  try {
    return window.sessionStorage.getItem(key(projectId, kind));
  } catch {
    return null;
  }
}
