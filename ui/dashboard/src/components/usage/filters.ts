// The Usage page's filters (#539), kept in the URL so the range survives going
// into a person or a conversation and back, and so a link shows what its
// sender saw. Pure apart from reading the clock and the browser's time zone.

import type { UsageBucket, UsageQuery } from '@/lib/usage-api';

export type RangePreset = 'today' | '7d' | '30d' | 'custom';
export type UsageTab = 'overview' | 'people' | 'summaries';

export interface UsageFilters {
  preset: RangePreset;
  // YYYY-MM-DD, inclusive on both ends, only for the custom preset.
  start?: string;
  end?: string;
  bucket: UsageBucket;
  projectId?: string;
  tab: UsageTab;
}

export const PRESETS: { value: RangePreset; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'custom', label: 'Custom' },
];

const PRESET_DAYS: Record<Exclude<RangePreset, 'custom'>, number> = { today: 1, '7d': 7, '30d': 30 };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function parseFilters(params: URLSearchParams): UsageFilters {
  const preset = (['today', '7d', '30d', 'custom'] as RangePreset[]).find((p) => p === params.get('range')) ?? '7d';
  const bucket: UsageBucket = params.get('bucket') === 'week' ? 'week' : 'day';
  const tab = (['overview', 'people', 'summaries'] as UsageTab[]).find((t) => t === params.get('tab')) ?? 'overview';
  const start = params.get('start') ?? undefined;
  const end = params.get('end') ?? undefined;
  const custom = preset === 'custom' && start && end && DATE.test(start) && DATE.test(end) && start <= end;
  return {
    preset: preset === 'custom' && !custom ? '7d' : preset,
    start: custom ? start : undefined,
    end: custom ? end : undefined,
    bucket,
    projectId: params.get('project') || undefined,
    tab,
  };
}

/** The filters as query-string pairs, omitting defaults. `tab` is left to the caller. */
export function filterParams(f: UsageFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.preset !== '7d') p.set('range', f.preset);
  if (f.preset === 'custom' && f.start && f.end) {
    p.set('start', f.start);
    p.set('end', f.end);
  }
  if (f.bucket !== 'day') p.set('bucket', f.bucket);
  if (f.projectId) p.set('project', f.projectId);
  return p;
}

function localMidnight(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

function fromYMD(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * The range the filters describe, as instants: from the first day's local
 * midnight to the midnight after the last day. Presets end today.
 */
export function toQuery(f: UsageFilters, now: Date = new Date(), tz: string = browserTimeZone()): UsageQuery {
  let from: Date;
  let to: Date;
  if (f.preset === 'custom' && f.start && f.end) {
    from = fromYMD(f.start);
    to = addDays(fromYMD(f.end), 1);
  } else {
    const days = PRESET_DAYS[f.preset === 'custom' ? '7d' : f.preset];
    to = addDays(localMidnight(now), 1);
    from = addDays(to, -days);
  }
  return { from, to, tz, bucket: f.bucket, projectId: f.projectId };
}

/** The same range, as the YYYY-MM-DD pair a date picker shows. */
export function rangeDates(q: UsageQuery): [string, string] {
  const ymd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return [ymd(q.from), ymd(addDays(q.to, -1))];
}
