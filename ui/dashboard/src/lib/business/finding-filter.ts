// Which findings a list is showing, and how that choice travels (#519).
//
// A reader who filtered a list down to the critical insights is working
// through THAT list: Previous and Next have to step along it, and "4 of 7"
// has to count it. The loaded set is not the list they are in.
//
// So the filter travels on the card's own link, and the detail screen reads
// it back with the same predicate the list applied. Mirrors the mobile
// client, where the detail screen is handed the `FindingSet` it was opened
// from (`features/findings/finding_detail_screen.dart`) rather than the
// project's findings.
//
// Pure, and free of Next types: the one reader of a query string here takes
// anything with a `get`, which is what both URLSearchParams and the router's
// own read-only flavour are.

import type { BusinessFinding } from '@/lib/business/finding';

/** The verdicts that mean a finding's claims held up against the warehouse. */
export const CHECKED_VERDICTS = ['confirmed', 'supported'];

/**
 * Whether this finding's claims were checked and held.
 *
 * `status` is the legacy field and the badge resolves through it
 * (`resolveValidationStatus`), so a filter that read `combined` alone left
 * older findings showing a Confirmed badge and missing from the Checked list.
 */
export function isChecked(finding: BusinessFinding): boolean {
  const verdict = finding.validation?.combined ?? finding.validation?.status;
  return Boolean(verdict && CHECKED_VERDICTS.includes(verdict));
}

/** What a list is narrowed to. Every field null/false is "everything". */
/**
 * The severity filter's one value that is not a severity: "need your
 * attention", critical and high together — what the list's count line counts
 * and links to (Can, 22 Dec).
 */
export const ATTENTION = 'attention';

export function needsAttention(finding: BusinessFinding): boolean {
  return finding.severity === 'critical' || finding.severity === 'high';
}

export interface FindingFilter {
  severity: string | null;
  priority: number | null;
  area: string | null;
  checked: boolean;
  /** One learning session's findings: a Team Bot's "See all" (#579). */
  run: string | null;
}

/** Narrowed to nothing — the whole list. */
export const NO_FILTER: FindingFilter = {
  severity: null,
  priority: null,
  area: null,
  checked: false,
  run: null,
};

/** Anything with a query string's reader, so this module needs no Next types. */
export interface QueryReader {
  get(name: string): string | null;
}

/** The filter a URL carries. */
export function readFindingFilter(params: QueryReader): FindingFilter {
  const priority = Number(params.get('priority'));
  return {
    severity: params.get('severity') || null,
    // An INTEGER from 1 to 4 — anything else is not a priority and narrows
    // nothing. Four is the engine's bottom tier, which it projects onto this
    // same integer; the integer test is what keeps `?priority=1.5` from
    // passing the range and then matching no row at all, which empties a
    // list with no chip selected to explain it.
    priority: Number.isInteger(priority) && priority >= 1 && priority <= 4 ? priority : null,
    area: params.get('area') || null,
    checked: params.get('checked') === 'true',
    run: params.get('run') || null,
  };
}

/** Whether this filter narrows anything at all. */
export function isFiltered(filter: FindingFilter): boolean {
  return Boolean(filter.severity || filter.priority !== null || filter.area || filter.checked || filter.run);
}

/**
 * The filter as a query string to hang off a finding's link — `?severity=high`
 * — and the empty string when nothing is narrowed, so an unfiltered list's
 * links stay the plain addresses they were.
 */
export function filterQuery(filter: FindingFilter): string {
  const params = new URLSearchParams();
  if (filter.severity) params.set('severity', filter.severity);
  if (filter.priority !== null) params.set('priority', String(filter.priority));
  if (filter.area) params.set('area', filter.area);
  if (filter.checked) params.set('checked', 'true');
  if (filter.run) params.set('run', filter.run);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Whether a finding is in the filtered list.
 *
 * A recommendation's analysis area is the area of the insights it came from,
 * so a caller filtering recommendations by area resolves it first
 * (`resolveRecommendationArea`) — the same thing the list does before it
 * counts the areas.
 */
export function matchesFilter(finding: BusinessFinding, filter: FindingFilter): boolean {
  if (filter.severity === ATTENTION) {
    if (!needsAttention(finding)) return false;
  } else if (filter.severity && finding.severity !== filter.severity) return false;
  if (filter.priority !== null && finding.priority !== filter.priority) return false;
  if (filter.area && finding.analysisArea !== filter.area) return false;
  if (filter.checked && !isChecked(finding)) return false;
  if (filter.run && finding.discoveryId !== filter.run) return false;
  return true;
}

/**
 * [current] with the filter keys replaced by [filter], and everything
 * else left alone.
 *
 * A filtered list writes itself into the address, and replacing the whole
 * query string took the project with it: a mirrored link
 * (`/b/insights?p=…`) that the reader then filtered no longer said which
 * project it meant, so another tab changing the shared cookie made a
 * reload show that project's findings instead.
 */
export function withFilter(current: URLSearchParams, filter: FindingFilter): string {
  const rest = new URLSearchParams(current.toString());
  for (const key of ['severity', 'priority', 'area', 'checked', 'run']) rest.delete(key);
  const mine = new URLSearchParams(filterQuery(filter).replace(/^\?/, ''));
  for (const [key, value] of mine) rest.set(key, value);
  const query = rest.toString();
  return query ? `?${query}` : '';
}
