import { filterParams, parseFilters, rangeDates, toQuery } from '@/components/usage/filters';
import { formatDelta, formatDuration, personLabel, toHours } from '@/components/usage/format';

const NOW = new Date(2026, 11, 5, 15, 30); // 5 Dec 2026, local afternoon

describe('usage filters (#539)', () => {
  it('defaults to the last 7 days, daily, all projects, overview', () => {
    const f = parseFilters(new URLSearchParams());
    expect(f).toEqual({ preset: '7d', bucket: 'day', tab: 'overview', start: undefined, end: undefined, projectId: undefined });
    const q = toQuery(f, NOW, 'Europe/Istanbul');
    expect(q.from).toEqual(new Date(2026, 10, 29));
    expect(q.to).toEqual(new Date(2026, 11, 6));
    expect(q.tz).toBe('Europe/Istanbul');
    expect(rangeDates(q)).toEqual(['2026-11-29', '2026-12-05']);
  });

  it('today is one local day; 30 days ends today', () => {
    expect(toQuery(parseFilters(new URLSearchParams('range=today')), NOW).from).toEqual(new Date(2026, 11, 5));
    const q = toQuery(parseFilters(new URLSearchParams('range=30d')), NOW);
    expect(rangeDates(q)).toEqual(['2026-11-06', '2026-12-05']);
  });

  it('a custom range covers both end days', () => {
    const f = parseFilters(new URLSearchParams('range=custom&start=2026-11-01&end=2026-11-30&bucket=week&project=p1&tab=people'));
    expect(f).toMatchObject({ preset: 'custom', start: '2026-11-01', end: '2026-11-30', bucket: 'week', projectId: 'p1', tab: 'people' });
    const q = toQuery(f, NOW);
    expect(q.from).toEqual(new Date(2026, 10, 1));
    expect(q.to).toEqual(new Date(2026, 11, 1));
  });

  it('an invalid custom range falls back to the default', () => {
    for (const qs of ['range=custom', 'range=custom&start=2026-12-01&end=2026-11-01', 'range=custom&start=x&end=y']) {
      expect(parseFilters(new URLSearchParams(qs)).preset).toBe('7d');
    }
    expect(parseFilters(new URLSearchParams('range=forever&bucket=month&tab=x'))).toMatchObject({ preset: '7d', bucket: 'day', tab: 'overview' });
  });

  it('round-trips through the query string, omitting defaults', () => {
    expect(filterParams(parseFilters(new URLSearchParams())).toString()).toBe('');
    const qs = 'range=custom&start=2026-11-01&end=2026-11-30&bucket=week&project=p1';
    expect(filterParams(parseFilters(new URLSearchParams(qs))).toString()).toBe(qs);
  });
});

describe('usage formatting (#539)', () => {
  it('durations', () => {
    expect(formatDuration(0)).toBe('0 s');
    expect(formatDuration(42)).toBe('42 s');
    expect(formatDuration(600)).toBe('10 min');
    expect(formatDuration(3600)).toBe('1 h');
    expect(formatDuration(7500)).toBe('2 h 05 min');
  });

  it('hours are not rounded: two minutes still draws a bar', () => {
    expect(toHours(120)).toBeCloseTo(0.0333, 3);
    expect(toHours(5400)).toBe(1.5);
  });

  it('deltas', () => {
    expect(formatDelta(5, 5)).toEqual({ text: 'No change', direction: 'flat' });
    expect(formatDelta(5, 0)).toEqual({ text: 'New this period', direction: 'new' });
    expect(formatDelta(15, 10)).toEqual({ text: '+50% vs previous', direction: 'up' });
    expect(formatDelta(5, 10)).toEqual({ text: '-50% vs previous', direction: 'down' });
  });

  it('people without a known email', () => {
    expect(personLabel('a@example.com', 'x')).toBe('a@example.com');
    expect(personLabel('', 'anonymous')).toBe('Anonymous (sign-in is off)');
    expect(personLabel(undefined, 'auth0|123', false)).toBe('Not signed in since usage tracking began');
    expect(personLabel(undefined, 'auth0|123', true)).toBe('No email on record');
    expect(personLabel('', 'auth0|123')).toBe('No email on record');
  });
});
