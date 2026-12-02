// Decision-maker copy for the three severity bands.
//
// Labels and tone only, for the reason confidenceMeta carries only those: the
// REASON a document is in its band is stored on the document itself and is
// rendered verbatim. The engine computed it, so the engine gets to phrase it;
// re-wording it here would be a second answer to "why is this medium",
// drifting from the first the moment either changed.
//
// There are three bands and no `critical`. That word was the top severity
// until severity stopped being the analysis model's own; it is the top
// PRIORITY tier now, which is what the matrix calls it. A document written
// before the change carries `critical` in its own `severity` field and is
// rendered as a legacy value, never re-read as a tier.

import type { StatusTone } from '@/components/validation/statusMeta';
import type { Scoring, SeverityBand, SeverityDriver, SeverityFigure } from '@/lib/api';

export interface SeverityMeta {
  label: string;
  /**
   * The band alone, for a surface that already names the axis. A table column
   * headed SEVERITY does not need every cell to repeat the word, and the
   * repetition costs the column the width the figure underneath could use.
   * Declared per band rather than trimmed off `label`, so a band whose name is
   * not "<word> severity" cannot be mangled by a string rule.
   */
  short: string;
  // A short gloss on what the BAND means, independent of the document. The
  // document's own reason says why this document is in it.
  gloss: string;
  tone: StatusTone;
}

const META: Record<string, SeverityMeta> = {
  high: {
    label: 'High severity',
    short: 'High',
    gloss: 'The checked figures behind this put it near the top of what a run finds.',
    tone: 'red',
  },
  medium: {
    label: 'Medium severity',
    short: 'Medium',
    gloss: 'Material, on the figures the platform re-checked.',
    tone: 'amber',
  },
  low: {
    label: 'Low severity',
    short: 'Low',
    gloss: 'Small, on the figures the platform re-checked.',
    tone: 'green',
  },
};

const FALLBACK: SeverityMeta = {
  label: 'Unknown severity',
    short: 'Unknown',
  gloss: 'Band not recognised — this document was scored by a newer version.',
  tone: 'grey',
};

export function severityMeta(band: string | undefined): SeverityMeta {
  if (!band) return FALLBACK;
  return META[band] ?? FALLBACK;
}

// driverSummary is the one-line driver a list row shows beside the band: the
// number, and nothing else.
//
// The amount comes first when there is one, because it is the figure a reader
// cares about — and with amount bands unconfigured it is usually NOT the
// figure that banded the magnitude, which is what the breakdown explains. A
// row has no space for that distinction; the hover does.
export function driverSummary(driver: SeverityDriver | undefined): string {
  if (!driver) return '';
  if (driver.kind === 'baseline') {
    // An amount can exist here: a checked amount in the home currency on a
    // document with no percentage figure and no amount thresholds configured.
    // The amount is real and worth showing, but it did NOT rank the finding,
    // and a bare "₺2.40M" in this slot would read as though it had. Saying
    // both is the only short form that is true.
    return driver.amount?.display
      ? `${driver.amount.display} · not quantified`
      : 'not quantified';
  }
  if (driver.amount?.display) return driver.amount.display;
  if (driver.figure?.display) return driver.figure.display;
  return '';
}

// notQuantified says whether the band came from the area baseline rather than
// from a figure.
//
// Rendered as a marker, never as a low band: "we could not measure this" is
// not evidence that the thing is small, and a reader shown a Medium label with
// no number beside it is entitled to know which of the two it is.
export function notQuantified(driver: SeverityDriver | undefined): boolean {
  return driver?.quantified === false;
}

// figureWords renders a driver figure with its verdict, for the breakdown.
// The verdict comes off the document rather than being asserted here.
export function figureWords(figure: SeverityFigure | undefined): string {
  if (!figure) return '';
  const shown = figure.display ?? (figure.figure_id ? `figure ${figure.figure_id}` : '');
  if (!shown) return '';
  return figure.verdict ? `${shown} (${figure.verdict})` : shown;
}

// severityBandOrder ranks the bands for a client-side sort, highest first.
// `critical` is included for legacy documents, tied with `high` — the same tie
// the ledger's own rank makes, and for the same reason: a new finding must not
// sort below an old one that used the older word for the same thing.
const BAND_ORDER: Record<string, number> = {
  critical: 0,
  high: 0,
  medium: 1,
  low: 2,
  info: 3,
};

export function severityBandOrder(band: string | undefined): number {
  if (!band) return 9;
  return BAND_ORDER[band] ?? 9;
}

// isLegacySeverityWord says whether a severity string is one this build no
// longer writes. Only `critical` qualifies: it is the single word the
// vocabulary change moved.
export function isLegacySeverityWord(severity: string | undefined): boolean {
  return severity === 'critical';
}

export type { SeverityBand };

// --- Plain-language copy for the breakdown's default view (#527 R2.4) ---

/**
 * What drove the band, in the reader's terms: the money, the share, or the
 * admission that nothing could be measured.
 *
 * The figure's own `display` string, which the engine formatted with the
 * document's currency and precision — never re-formatted here, because two
 * renderings of one number is how a hover ends up disagreeing with the row
 * above it.
 */
export function severityWords(driver: SeverityDriver | undefined): string {
  if (!driver) return '';
  switch (driver.kind) {
    case 'share': {
      // No denominator is named. A `share` driver is whichever checked
      // percentage was largest by ABSOLUTE value, which can be a change
      // between periods -- "−34% of what we examined" would invent a cohort
      // the document does not describe.
      const shown = driver.figure?.display;
      return shown ? `Driven by ${shown}, re-checked against your warehouse rows.` : '';
    }
    case 'amount': {
      const shown = driver.figure?.display ?? driver.amount?.display;
      return shown ? `Driven by ${shown} at stake, re-checked against your warehouse rows.` : '';
    }
    case 'baseline': {
      // Two cases, and they are not the same statement. A baseline-banded
      // document can still carry a CHECKED amount: with no amount thresholds
      // configured, money cannot rank anything, so a finding whose only
      // figure is money falls back to the baseline. Saying "nothing could be
      // measured" there contradicts the amount the calculation shows.
      const amount = driver.amount?.display;
      if (amount) {
        return `${amount} was checked and holds, but nothing available could rank it, so this is ranked on its area's baseline.`;
      }
      // Not "nothing could be measured": a checked count of four million
      // produces this very driver, because a count is neither a currency nor
      // a percentage and so sets no severity (TestAffectedCountCannotDriveSeverity).
      // The finding may carry verified figures; none of them QUALIFIED.
      return "No checked figure here qualified to set severity, so this is ranked on its area's baseline.";
    }
    default:
      return '';
  }
}

/**
 * A category or area id as a reader should see it: `support-ticket-driven`
 * reads "support ticket driven".
 *
 * The id, humanised, and not a label — the stored scoring block carries the
 * category's id and no label, and the analysis area is not on it at all. A
 * label would mean a fetch of the project's taxonomy per page, for thirty
 * badges, to say a word the id already says.
 */
export function humaniseId(id: string): string {
  return id.replace(/[_-]+/g, ' ');
}

/**
 * The weight as the business fact it is, or '' when there is nothing to say.
 *
 * A weight of 1 produces no sentence: nothing is weighted, and "counts them 1×"
 * is engine noise dressed as information.
 */
export function weightWords(
  weight: number | undefined,
  // The API's own type, not a second copy of its shape: a redeclared
  // `{ kind?, category? }` goes stale silently when the served shape changes.
  source: Scoring['weight_source'],
  areaName?: string,
  /**
   * The stored magnitude and severity score, where the caller has them. The
   * direction a weight moved the score is read from THESE, not inferred from
   * the multiplier: a weight above 1 does not necessarily raise anything --
   * magnitude 1.00 at 2x is still 1.00, because the clamp holds it there, and
   * a small change can vanish into two decimal places. Without them the
   * sentence states the weight and claims no direction.
   */
  magnitude?: number,
  score?: number,
): string {
  if (weight === undefined || weight === 1) return '';
  const times = `${weight}×`;

  // Compared as NUMBERS at the two decimals both are stored and shown at, so
  // the sentence cannot claim a move the calculation does not display -- and
  // cannot be fooled by a string comparison either.
  let effect = '';
  if (magnitude !== undefined && score !== undefined) {
    const from = Math.round(magnitude * 100);
    const to = Math.round(score * 100);
    if (to > from) effect = ', which raised its severity';
    else if (to < from) effect = ', which lowered its severity';
  }

  // Phrased as what was applied WHEN THIS WAS SCORED, not as what the project
  // counts now. The weight comes off the document, and a stored score keeps
  // the weight its run was pinned with -- so after an admin drops compliance
  // from 2x to 0.5x, an older finding still carries 2x and "this project
  // counts compliance findings 2x" would be a false claim about the project.
  if (source?.kind === 'area_override') {
    const area = areaName ? humaniseId(areaName) : 'this analysis area';
    return `Scored with ${area} findings counted ${times}${effect}.`;
  }
  if (source?.kind === 'category' && source.category) {
    return `Scored with ${humaniseId(source.category)} findings counted ${times}${effect}.`;
  }
  return '';
}
