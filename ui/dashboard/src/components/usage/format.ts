// Formatting for the Usage page (#539).

import type { UsageArea } from '@/lib/usage-api';

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** "2 h 05 min", "12 min", "40 s", "0 s". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < MINUTE) return `${s} s`;
  if (s < HOUR) return `${Math.floor(s / MINUTE)} min`;
  const h = Math.floor(s / HOUR);
  const m = Math.floor((s % HOUR) / MINUTE);
  return m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`;
}

/** Hours, unrounded: bar heights must agree with the durations shown. */
export function toHours(seconds: number): number {
  return seconds / HOUR;
}

export interface Delta {
  text: string;
  direction: 'up' | 'down' | 'flat' | 'new';
}

/** The change against the previous period, as a short label. */
export function formatDelta(current: number, previous: number): Delta {
  if (current === previous) return { text: 'No change', direction: 'flat' };
  if (previous === 0) return { text: 'New this period', direction: 'new' };
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return { text: 'No change', direction: 'flat' };
  return { text: `${pct > 0 ? '+' : ''}${pct}% vs previous`, direction: pct > 0 ? 'up' : 'down' };
}

export const AREA_LABELS: Record<UsageArea, string> = {
  ask: 'Ask',
  insights: 'Insights',
  recommendations: 'Recommendations',
  summary: 'Executive summaries',
  reports: 'Reports',
  other: 'Elsewhere',
};

/**
 * The person as a name to show: the email, or a plain stand-in that says why
 * there is none. `known` is whether the person has signed in since usage
 * tracking began — before that, only their login id is stored with what they
 * did, and their email arrives the next time they sign in.
 */
export function personLabel(email: string | undefined, sub: string, known = true): string {
  if (email) return email;
  if (sub === 'anonymous') return 'Anonymous (sign-in is off)';
  if (!known) return 'Not signed in since usage tracking began';
  return 'No email on record';
}

export function formatDate(iso: string | undefined, withTime = false): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return withTime
    ? d.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}
