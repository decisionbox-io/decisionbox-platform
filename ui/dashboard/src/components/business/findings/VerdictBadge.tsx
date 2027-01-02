'use client';

// The validation verdict, as a badge a reader can glance at (#519).
//
// Ported from the mobile client's `features/findings/widgets/verdict_badge.dart`,
// but resolved through the dashboard's existing status taxonomy
// (`resolveValidationStatus` + `statusMeta`) rather than a second copy of it —
// a verdict must not be able to read one way in the full view and another way
// here.
//
// The colour is never the only signal: the badge always carries its own word,
// so it survives both themes, a greyscale screenshot and colour-blindness. The
// tagline rides along as the title and the accessible label, so it is not just
// a coloured word to a screen reader.
//
// A finding that was never checked renders NO badge, as on the phone — a
// project with validation switched off would otherwise carry an "Unverified"
// (or "Disabled") pill on every card, which is noise, not information. A verdict this build
// does not recognise keeps its badge: statusMeta names it rather than printing
// a raw wire value, and hiding a verdict the server did reach would be worse.

import type { InsightValidation } from '@/lib/api';
import { resolveValidationStatus } from '@/components/validation/InsightValidationBadge';
import { statusMeta } from '@/components/validation/statusMeta';
import { toneStyle } from '@/components/business/findings/severity';

export default function VerdictBadge({
  validation,
  compact = false,
}: {
  validation: InsightValidation | undefined;
  /** Tightens the padding for a dense list row. */
  compact?: boolean;
}) {
  if (!validation) return null;
  const status = resolveValidationStatus(validation);
  if (status === 'unverified' || status === 'validation_disabled') return null;
  const meta = statusMeta(status);
  const tone = toneStyle(meta.tone);

  return (
    <span
      title={meta.tagline}
      aria-label={`${meta.label}. ${meta.tagline}`}
      data-testid="b-verdict-badge"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: compact ? '2px 7px' : '4px 10px',
        borderRadius: 'var(--dbx-radius-pill)',
        fontSize: compact ? 11 : 12,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        color: tone.foreground,
        background: tone.background,
      }}
    >
      {meta.label}
    </span>
  );
}
