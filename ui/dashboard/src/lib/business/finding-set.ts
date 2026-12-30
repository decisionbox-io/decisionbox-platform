// The findings of one kind loaded for the active project, and whether that is
// all of them (#519).
//
// Ported from the mobile client's `features/findings/models/finding_set.dart`,
// including its reasoning, because the business view has exactly the same
// problem: every number it puts on screen about a project is computed
// client-side over this list — the home tiles, the sidebar badges, the list
// hero, the severity breakdown. The list endpoint pages at 50 and there is no
// count endpoint to ask instead, so without these flags a first page reads as
// "this project has 50 insights" on every project that has more.

import type { BusinessFinding } from '@/lib/business/finding';

export interface FindingSet {
  findings: BusinessFinding[];
  /**
   * True when there are no more pages to ask for. About PAGING, not about the
   * count: a page can be exhausted and the count still be a floor, because a
   * row that could not be read was still a finding the project holds.
   */
  complete: boolean;
  /**
   * Rows taken from the wire to build this set, which is where the next page
   * starts. Rows, not findings: a document that failed to parse was still
   * consumed, and paging past it means counting it.
   */
  consumed: number;
  /**
   * Rows the server returned that could not be read. Tracked rather than
   * inferred, because it is what separates "this project has nothing in it"
   * from "this project has findings none of which this build could parse".
   */
  unreadable: number;
  /**
   * How many requests were merged to build this. One means a single snapshot
   * of the collection, which can be trusted. More than one cannot: the
   * endpoint pages by OFFSET over an order by `created_at` alone, so between
   * two requests a new finding can push a row onto the next page (visible, and
   * dropped as a duplicate) or a row marked a duplicate can pull row 51 down
   * into a position the next request skips — which leaves no trace at all.
   */
  pages: number;
  /** A further page is in flight. */
  loadingMore: boolean;
}

export const EMPTY_SET: FindingSet = {
  findings: [],
  complete: false,
  consumed: 0,
  unreadable: 0,
  pages: 0,
  loadingMore: false,
};

/** The empty set, KNOWN to be empty — distinct from "nothing loaded yet". */
export const NO_FINDINGS: FindingSet = { ...EMPTY_SET, complete: true };

/**
 * True when `findings.length` is how many findings of this kind the project
 * has. Stricter than `complete`, and every difference is a real case: a last
 * page holding one row this build cannot parse leaves nothing more to ask for
 * and still means the project holds one more, and a set assembled from more
 * than one offset request may be missing a row that moved between them.
 */
export function isExact(set: FindingSet): boolean {
  return set.complete && set.unreadable === 0 && set.pages <= 1;
}

/**
 * True when the count is a floor: at least this many exist. Only for a set
 * from a SINGLE request — 50 rows out of one snapshot means 50 existed when it
 * was taken, which is a fact about the project. Across requests even that
 * goes.
 */
export function countIsFloor(set: FindingSet): boolean {
  return !isExact(set) && set.pages <= 1;
}

/**
 * True when the count describes what has been loaded and nothing about the
 * project's total, in either direction.
 */
export function countIsLoadedOnly(set: FindingSet): boolean {
  return !isExact(set) && set.pages > 1;
}

/**
 * How many there are, as far as this is known: "50+" where that is a floor,
 * the number alone otherwise. One place, because the home, the sidebar and the
 * list hero all have to agree — a tile reading 50 beside a hero reading "50+"
 * is the same bug twice.
 */
export function countLabel(set: FindingSet, value = set.findings.length): string {
  return countIsFloor(set) ? `${value}+` : `${value}`;
}

/**
 * [set] followed by one more page, merged by id. A finding written between two
 * requests shifts the offset window and pushes a row already on screen into
 * the next page; showing it twice would be the visible half of that, and the
 * invisible half is why `pages` exists.
 */
export function followedBy(
  set: FindingSet,
  more: BusinessFinding[],
  page: { complete: boolean; consumed: number; unreadable: number },
): FindingSet {
  const seen = new Set(set.findings.map((f) => f.id));
  const added: BusinessFinding[] = [];
  for (const finding of more) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    added.push(finding);
  }
  return {
    findings: [...set.findings, ...added],
    complete: page.complete,
    consumed: page.consumed,
    unreadable: set.unreadable + page.unreadable,
    pages: set.pages + 1,
    loadingMore: false,
  };
}
