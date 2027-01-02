// How a severity looks everywhere it appears (#519).
//
// Ported from the mobile client's
// `features/findings/widgets/severity_style.dart`: four visible steps —
// critical, high, medium, low — because those are the buckets a reader triages
// by; info and unknown read as quiet.
//
// Colour is never the only signal. Every use carries [label] too, so the
// meaning survives both themes, a greyscale screenshot and colour-blindness.

import {
  IconAlertTriangle,
  IconArrowDownRight,
  IconArrowRight,
  IconBulb,
  IconFlame,
  IconInfoCircle,
  type IconProps,
} from '@tabler/icons-react';
import type { ComponentType } from 'react';
import type { StatusTone } from '@/components/validation/statusMeta';
import type { Severity } from '@/lib/business/finding';

export interface SeverityStyle {
  label: string;
  /** Text and icon colour, readable on [background] and on a card. */
  foreground: string;
  background: string;
  /** Bars, dots and strips: shapes without words. */
  indicator: string;
  /** The scale's own icon, as the app's SeverityStyle carries one. */
  icon: ComponentType<IconProps>;
}

const STYLES: Record<Severity, SeverityStyle> = {
  critical: {
    label: 'Critical',
    foreground: 'var(--dbx-critical)',
    background: 'var(--dbx-critical-surface)',
    indicator: 'var(--dbx-vivid-critical)',
    icon: IconFlame,
  },
  // Orange, between the critical red and the medium amber, as on the website's
  // severity scale. The token carries its own light/dark pair.
  high: {
    label: 'High',
    foreground: 'var(--dbx-high)',
    background: 'var(--dbx-high-surface)',
    indicator: 'var(--dbx-vivid-high)',
    icon: IconAlertTriangle,
  },
  medium: {
    label: 'Medium',
    foreground: 'var(--dbx-caution)',
    background: 'var(--dbx-caution-surface)',
    indicator: 'var(--dbx-vivid-medium)',
    icon: IconArrowRight,
  },
  low: {
    label: 'Low',
    foreground: 'var(--dbx-positive)',
    background: 'var(--dbx-positive-surface)',
    indicator: 'var(--dbx-vivid-low)',
    icon: IconArrowDownRight,
  },
  info: {
    label: 'Info',
    foreground: 'var(--dbx-accent)',
    background: 'var(--dbx-accent-soft)',
    indicator: 'var(--dbx-accent)',
    icon: IconInfoCircle,
  },
  other: {
    label: 'Insight',
    foreground: 'var(--dbx-accent)',
    background: 'var(--dbx-accent-soft)',
    indicator: 'var(--dbx-accent)',
    icon: IconBulb,
  },
};

export function severityStyle(severity: Severity): SeverityStyle {
  return STYLES[severity];
}

/**
 * A `StatusTone` in this view's colours.
 *
 * The dashboard's taxonomies — validation verdicts, and since the scoring
 * epic the three derived axes — all speak in tones rather than in colours, so
 * that each surface paints them in its own palette. This is that palette's
 * answer, in one place: the verdict badge and the scoring chips had the same
 * five-line map twice, which is two places for a hue to drift.
 */
export const TONE_STYLES: Record<StatusTone, { foreground: string; background: string }> = {
  green: { foreground: 'var(--dbx-positive)', background: 'var(--dbx-positive-surface)' },
  // Partly checked, could not check, never checked — a caution rather than a
  // failure. Painting "not checked" as a failure would tell a reader their
  // data disagreed when nobody asked it.
  amber: { foreground: 'var(--dbx-caution)', background: 'var(--dbx-caution-surface)' },
  red: { foreground: 'var(--dbx-critical)', background: 'var(--dbx-critical-surface)' },
  grey: { foreground: 'var(--dbx-text-secondary)', background: 'var(--dbx-surface-muted)' },
  blue: { foreground: 'var(--dbx-accent)', background: 'var(--dbx-accent-soft)' },
};

export function toneStyle(tone: StatusTone): { foreground: string; background: string } {
  return TONE_STYLES[tone] ?? TONE_STYLES.grey;
}

/**
 * How urgent a recommendation is, by priority. Priority 1 is the top of the
 * list; anything past the third band is quiet. Words, not just colour, for the
 * same reason severities carry theirs.
 */
export function priorityStyle(priority: number | undefined): SeverityStyle {
  if (priority === 1) {
    return { ...STYLES.critical, label: 'Top priority' };
  }
  if (priority === 2) {
    return { ...STYLES.high, label: 'Priority 2' };
  }
  if (priority === 3) {
    return { ...STYLES.medium, label: 'Priority 3' };
  }
  if (priority && priority > 3) {
    return { ...STYLES.other, label: `Priority ${priority}` };
  }
  return { ...STYLES.other, label: 'Recommendation' };
}
