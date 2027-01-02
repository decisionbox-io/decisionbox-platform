// Display formatting for the business view, so a count or a date reads the
// same on the home, a list card and a detail screen.
//
// Transcribed from the mobile client's `lib/src/shared/format.dart`. There is
// no equivalent in the dashboard — it formats inline, per page — and matching
// the app matters more here than matching the dashboard.
//
// The app's `plainPreview` (Markdown → plain text, for a card teaser) is
// deliberately NOT ported: the API serves `description` as plain text next to
// the Markdown `description_md`, so a card reads the plain field and nothing
// has to strip marks out of prose.

/**
 * Thousands separators ("1,284"), because "1284" and "1,284" read differently
 * at a glance. `toLocaleString` with no locale follows the server's or
 * browser's, which would make the same number render differently for two
 * readers of the same project.
 */
export function count(value: number): string {
  const rounded = Math.trunc(value);
  const digits = Math.abs(rounded).toString();
  let out = rounded < 0 ? '-' : '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return out;
}

function oneDecimal(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** A compact count for a stat tile: "842", "12.4k", "3.1M". */
export function compactCount(value: number): string {
  const abs = Math.abs(value);
  if (abs < 10_000) return count(value);
  if (abs < 1_000_000) return `${oneDecimal(value / 1000)}k`;
  return `${oneDecimal(value / 1_000_000)}M`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A human relative date: "today", "yesterday", "3 days ago", "last week".
 * [now] is injectable for tests.
 */
export function relativeDate(at: Date | string, now: Date = new Date()): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return 'unknown';
  const days = Math.floor((now.getTime() - when.getTime()) / DAY_MS);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'last week';
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? 'last year' : `${years} years ago`;
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * An absolute date, spelled out: "25 November 2026".
 *
 * Relative dates read better for freshness, but a document someone files,
 * forwards or cites needs the date itself — "2 weeks ago" stops being true the
 * moment it is written down. Local time, because the date a reader means is
 * the one on their own calendar.
 */
export function date(at: Date | string): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return 'unknown';
  return `${when.getDate()} ${MONTHS[when.getMonth()]} ${when.getFullYear()}`;
}

/** The same date, short: "25 Sep 2026" — for a control rather than a sentence. */
export function shortDate(at: Date | string): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return 'unknown';
  return `${when.getDate()} ${MONTHS[when.getMonth()].slice(0, 3)} ${when.getFullYear()}`;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * When something happened, on a card (Eren, 25 Dec: "relative timestamps (1
 * day ago) instead of full dates when date is within 7 days"): "just now",
 * "5 min ago", "3 hours ago", "1 day ago", then the date ("18 Dec 2026").
 * [now] is injectable for tests.
 */
export function recentTime(at: Date | string, now: Date = new Date()): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return '';
  const minutes = Math.floor((now.getTime() - when.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return shortDate(when);
}

/** The full date and time, for a hover: "Friday, 25 December 2026, 8:00 am". */
export function fullDateTime(at: Date | string): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return '';
  return `${DAY_NAMES[when.getDay()]}, ${date(when)}, ${time(when)}`;
}

/** The clock time of [at]: "9:05 am", "2:30 pm". */
export function time(at: Date | string): string {
  const when = typeof at === 'string' ? new Date(at) : at;
  if (Number.isNaN(when.getTime())) return '';
  const hour = when.getHours() % 12 === 0 ? 12 : when.getHours() % 12;
  const minute = String(when.getMinutes()).padStart(2, '0');
  return `${hour}:${minute} ${when.getHours() < 12 ? 'am' : 'pm'}`;
}

/** "Good morning" / "Good afternoon" / "Good evening" for the hour. */
export function greeting(now: Date = new Date()): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/**
 * A wire value as a label: "retention" → "Retention", "user_churn" → "User
 * churn". Snake and kebab case become words; only the first word is
 * capitalised, so an area name does not read as a title.
 */
export function label(raw: string): string {
  const words = raw.replace(/[_-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return raw;
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(' ');
}

/** Initials for an avatar: "Acme Retail" → "AC", "acme" → "A". */
export function initials(name: string | null | undefined): string {
  if (!name || !name.trim()) return '?';
  const base = name.includes('@') ? name.split('@')[0] : name;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return name.trim()[0].toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}
