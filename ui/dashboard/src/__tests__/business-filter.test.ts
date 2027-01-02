/**
 * The list a finding was opened from (#519).
 *
 * A reader who filtered the insights down to the critical ones is working
 * through THAT list, so the filter travels on each card's link and the detail
 * screen reads it back. These are the rules both ends share: what a URL
 * carries, what it writes, and which findings are in.
 */

import {
  NO_FILTER,
  filterQuery,
  isChecked,
  isFiltered,
  matchesFilter,
  readFindingFilter,
  type FindingFilter,
} from '@/lib/business/finding-filter';
import type { BusinessFinding } from '@/lib/business/finding';

function finding(over: Partial<BusinessFinding> = {}): BusinessFinding {
  return {
    id: 'i1',
    kind: 'insight',
    headline: 'Repeat buyers are churning',
    description: '',
    severity: 'critical',
    analysisArea: 'customer_retention',
    actions: [],
    relatedInsightIds: [],
    ...over,
  } as BusinessFinding;
}

describe('reading a filter off a URL', () => {
  it('is everything when the URL says nothing', () => {
    expect(readFindingFilter(new URLSearchParams())).toEqual(NO_FILTER);
    expect(isFiltered(NO_FILTER)).toBe(false);
  });

  it('takes the severity, the area and the checked flag', () => {
    const filter = readFindingFilter(new URLSearchParams('severity=high&area=pricing&checked=true'));
    expect(filter).toEqual({ severity: 'high', priority: null, area: 'pricing', checked: true, run: null });
    expect(isFiltered(filter)).toBe(true);
  });

  it('takes one learning session, for a Team Bot’s See all (#579)', () => {
    const filter = readFindingFilter(new URLSearchParams('area=stock&run=d1'));
    expect(filter.run).toBe('d1');
    expect(isFiltered(filter)).toBe(true);
    expect(filterQuery(filter)).toBe('?area=stock&run=d1');
  });

  it('takes a priority only where it is one', () => {
    expect(readFindingFilter(new URLSearchParams('priority=2')).priority).toBe(2);
    // Not a priority: 0, 9, prose and an empty value narrow nothing rather
    // than hiding every row.
    // Four is the engine's bottom tier, which it projects onto this integer:
    // without it the Low bucket could not be reached at all.
    expect(readFindingFilter(new URLSearchParams('priority=4')).priority).toBe(4);
    // Not a priority: 0, 9, prose, an empty value and a FRACTION, which
    // would pass a bare range check and then match no row — a list emptied
    // with no chip selected to explain it.
    for (const query of ['priority=0', 'priority=9', 'priority=soon', 'priority=', 'priority=1.5']) {
      expect([query, readFindingFilter(new URLSearchParams(query)).priority]).toEqual([query, null]);
    }
  });

  it('ignores anything else in the query string', () => {
    // The detail screen's own parameters travel in the same URL.
    expect(readFindingFilter(new URLSearchParams('seed_id=i1&n=12'))).toEqual(NO_FILTER);
  });
});

describe('writing a filter onto a link', () => {
  it('is nothing at all when nothing is narrowed', () => {
    // An unfiltered list's cards keep the plain addresses they had.
    expect(filterQuery(NO_FILTER)).toBe('');
  });

  it('round-trips through a URL', () => {
    const filter: FindingFilter = { severity: 'medium', priority: 3, area: 'stock', checked: true, run: null };
    expect(readFindingFilter(new URLSearchParams(filterQuery(filter).slice(1)))).toEqual(filter);
  });

  it('escapes what an area can contain', () => {
    expect(filterQuery({ ...NO_FILTER, area: 'cost & margin' })).toBe('?area=cost+%26+margin');
  });
});

describe('what the filter lets through', () => {
  it('keeps everything when it narrows nothing', () => {
    expect(matchesFilter(finding(), NO_FILTER)).toBe(true);
  });

  it('matches on severity, area and priority', () => {
    expect(matchesFilter(finding(), { ...NO_FILTER, severity: 'critical' })).toBe(true);
    expect(matchesFilter(finding(), { ...NO_FILTER, severity: 'low' })).toBe(false);
    expect(matchesFilter(finding(), { ...NO_FILTER, area: 'customer_retention' })).toBe(true);
    expect(matchesFilter(finding(), { ...NO_FILTER, area: 'pricing' })).toBe(false);
    const rec = finding({ kind: 'recommendation', priority: 1 });
    expect(matchesFilter(rec, { ...NO_FILTER, priority: 1 })).toBe(true);
    expect(matchesFilter(rec, { ...NO_FILTER, priority: 2 })).toBe(false);
  });

  it('counts only a verdict that held as checked', () => {
    expect(isChecked(finding({ validation: { combined: 'confirmed' } }))).toBe(true);
    expect(isChecked(finding({ validation: { combined: 'supported' } }))).toBe(true);
    // Refuted, unverifiable, never run, and a run that decided not to.
    for (const combined of ['refuted', 'unverifiable', 'unverified', 'validation_disabled']) {
      expect(isChecked(finding({ validation: { combined } }))).toBe(false);
    }
    expect(isChecked(finding())).toBe(false);
  });

  it('applies every clause, not the first that matches', () => {
    const filter: FindingFilter = { severity: 'critical', priority: null, area: 'pricing', checked: false };
    // Right severity, wrong area.
    expect(matchesFilter(finding(), filter)).toBe(false);
  });
});
