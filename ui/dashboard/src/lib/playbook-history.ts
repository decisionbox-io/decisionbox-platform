// Reading a Playbook's change log.
//
// The log stores, per revision, the areas it touched and the text they had
// BEFORE — never what they became. That is not an omission: the state a
// revision produced is the state the next revision to touch the same area
// recorded as its own "before", and for the newest change to an area it is
// simply what the Playbook says now. So before and after are both derivable
// from the log plus the current pack, and nothing has to be stored twice.

import { DomainPack, PackAnalysisArea, PackRevision } from '@/lib/api';

/** One area's two sides within a revision. */
export interface AreaChange {
  areaId: string;
  /** The area as it stood before this revision. Null when the revision
   *  created it — there was nothing there. */
  before: PackAnalysisArea | null;
  /** The area as this revision left it. Null when this revision deleted it
   *  (a merge folded it away). */
  after: PackAnalysisArea | null;
  /** True when `after` is what the Playbook holds right now, rather than a
   *  reconstruction from a later revision's snapshot. Worth saying in the UI:
   *  it is the difference between "this is current" and "this is history". */
  afterIsCurrent: boolean;
}

/** Why an entry cannot be undone, when it cannot. */
export interface UndoBlocker {
  revision: number;
  areaId: string;
}

/** An entry with everything the UI needs to render and act on it. */
export interface HistoryEntry {
  revision: PackRevision;
  changes: AreaChange[];
  /** Set when a later revision also changed one of these areas: undoing out
   *  of order would write this entry's older snapshot over that newer change
   *  and lose it silently. */
  blocker: UndoBlocker | null;
}

function areaOf(pack: DomainPack, id: string): PackAnalysisArea | null {
  for (const a of pack.analysis_areas?.base || []) if (a.id === id) return a;
  for (const areas of Object.values(pack.analysis_areas?.categories || {})) {
    for (const a of areas || []) if (a.id === id) return a;
  }
  return null;
}

function snapshotOf(entry: PackRevision, id: string): PackAnalysisArea | null {
  return (entry.before || []).find(a => a.id === id) || null;
}

/**
 * readHistory turns a pack into its change log, newest first, with each
 * entry's before/after per area and whether it can still be undone.
 */
export function readHistory(pack: DomainPack | null): HistoryEntry[] {
  if (!pack) return [];
  // Ascending, so "the next revision to touch this area" is a forward scan.
  const asc = (pack.revisions || []).slice().sort((a, b) => a.revision - b.revision);

  const entries: HistoryEntry[] = asc.map((rev, i) => {
    const later = asc.slice(i + 1);
    const changes: AreaChange[] = (rev.area_ids || []).map(areaId => {
      const next = later.find(r => (r.area_ids || []).includes(areaId));
      // The next revision to touch this area recorded what it replaced —
      // which is exactly what this revision produced.
      const after = next ? snapshotOf(next, areaId) : areaOf(pack, areaId);
      return {
        areaId,
        before: snapshotOf(rev, areaId),
        after,
        afterIsCurrent: !next,
      };
    });
    return { revision: rev, changes, blocker: null };
  });

  // Undo order: a revision whose areas a LATER revision also changed has to
  // wait for that one. The EARLIEST such revision is the one to name, for two
  // reasons. It is the next step backwards, so each hop the user takes is a
  // true statement about the hop they are on; and it is the revision the
  // server names in its own 409 (packgen.laterRevisionTouching picks the
  // earliest too), so a page that has gone stale and a refusal agree on the
  // number instead of printing two.
  //
  // Reviewed and declined: naming the NEWEST overlap instead, on the grounds
  // that the earliest may itself be blocked. True, and it is shown as blocked
  // with its own next step — but the newest overlap can be blocked too (r5{a},
  // r6{a,c}, r7{c}: r5's only overlap is r6, which r7 blocks), so no single
  // revision is guaranteed to be the one the user can act on. The chain is
  // walked either way; this way the UI and the server say the same thing.
  for (let i = 0; i < entries.length; i++) {
    const touched = new Set(entries[i].revision.area_ids || []);
    for (let j = i + 1; j < entries.length && !entries[i].blocker; j++) {
      for (const id of entries[j].revision.area_ids || []) {
        if (touched.has(id)) {
          entries[i].blocker = { revision: entries[j].revision.revision, areaId: id };
          break;
        }
      }
    }
  }

  return entries.reverse();
}

/** How a change reads in one line: what happened to the areas. */
export function changeKind(entry: HistoryEntry): 'added' | 'removed' | 'edited' | 'mixed' {
  const kinds = new Set(entry.changes.map(c => {
    if (!c.before) return 'added';
    if (!c.after) return 'removed';
    return 'edited';
  }));
  if (kinds.size === 1) return [...kinds][0] as 'added' | 'removed' | 'edited';
  return 'mixed';
}

/** One line of a rendered diff, or a count of the lines left out. */
export type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string };
export type ShownLine = { kind?: 'same' | 'added' | 'removed'; text?: string; gap?: number };

/**
 * collapseUnchanged keeps `context` unchanged lines either side of every
 * change and replaces longer unchanged runs with a count. An analysis prompt
 * is thousands of characters of which a change touches a handful of lines, so
 * showing all of it is how a diff hides what it is for.
 */
export function collapseUnchanged(lines: DiffLine[], context: number): ShownLine[] {
  const keep = new Array(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.kind === 'same') return;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = true;
  });
  const out: ShownLine[] = [];
  let run = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (run > 0) { out.push({ gap: run }); run = 0; }
      out.push({ kind: l.kind, text: l.text });
      return;
    }
    run++;
  });
  if (run > 0) out.push({ gap: run });
  return out;
}
