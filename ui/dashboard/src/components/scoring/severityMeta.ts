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

// A gloss is read from the BAND alone -- it is a badge's tooltip, with no
// driver in hand -- so it may not say where the magnitude came from. These
// said "the checked figures behind this" and "on the figures the platform
// re-checked", which is false for every baseline-banded finding: an
// unquantified finding on an area baseline reaches High without a figure
// having been checked at all, and severityWords below is careful to branch on
// exactly that. "Material" and "Small" also asserted a size nothing measured.
//
// What a band CAN say is what produced it, which is true either way.
// Typed as a Record over the API's own union, NOT `Record<string, …>`. That
// is what makes `Object.keys(META)` below genuinely exhaustive: a band added
// to the union in lib/api.ts fails tsc HERE until it is given an entry, and
// source files are typechecked even though test files are not (tsconfig
// excludes __tests__, and jest strips types). The cast on the exported list
// was unchecked before, so a band could reach the UI as "Unknown" with every
// guard still green.
const META: Record<SeverityBand, SeverityMeta> = {
  high: {
    label: 'High severity',
    short: 'High',
    gloss: 'Magnitude and business-risk weight put this in the top band.',
    tone: 'red',
  },
  medium: {
    label: 'Medium severity',
    short: 'Medium',
    gloss: 'Magnitude and business-risk weight put this in the middle band.',
    tone: 'amber',
  },
  low: {
    label: 'Low severity',
    short: 'Low',
    gloss: 'Magnitude and business-risk weight put this in the bottom band.',
    tone: 'green',
  },
};

const FALLBACK: SeverityMeta = {
  label: 'Unknown severity',
    short: 'Unknown',
  gloss: 'Band not recognised — this document was scored by a newer version.',
  tone: 'grey',
};

// Every band this module knows, derived from META. See the note in
// confidenceMeta: a hand-kept list in a guard stops covering new bands.
export const SEVERITY_BANDS = Object.keys(META) as SeverityBand[];

export function severityMeta(band: string | undefined): SeverityMeta {
  if (!band) return FALLBACK;
  return META[band as SeverityBand] ?? FALLBACK;
}

// driverParts splits the driver into the two INDEPENDENT facts a surface may
// want separately: the figure that ranked the finding, and whether it was
// ranked on a baseline instead.
//
// They used to be one string, and that conflation was a bug waiting to be
// written: a dense list dropping the figure necessarily dropped the "not
// quantified" marker with it, so a band taken from an area baseline looked
// exactly like one derived from re-checked figures. The first fix patched the
// caller -- `showDriver ? driver : 'not quantified'` -- which left the next
// caller free to make the same mistake. Returning the parts makes it
// unavailable: a surface asks for the figure, the marker, or both, and cannot
// silently lose one by suppressing the other.
export interface DriverParts {
  /** The figure or amount that ranked this finding; '' where none did. */
  figure: string;
  /** True where the band came from the area's baseline rather than a figure. */
  unquantified: boolean;
}

export function driverParts(driver: SeverityDriver | undefined): DriverParts {
  if (!driver) return { figure: '', unquantified: false };
  if (driver.kind === 'baseline') {
    // An amount can exist here: a checked amount in the home currency on a
    // document with no percentage figure and no amount thresholds configured.
    // The amount is real and worth showing, but it did NOT rank the finding,
    // so it travels with the marker rather than instead of it.
    return { figure: driver.amount?.display ?? '', unquantified: true };
  }
  return { figure: driver.amount?.display ?? driver.figure?.display ?? '', unquantified: false };
}

// driverSummary is the one-line form, for a surface with room for both parts.
// Composed from driverParts so the two cannot disagree.
export function driverSummary(driver: SeverityDriver | undefined): string {
  const { figure, unquantified } = driverParts(driver);
  if (!unquantified) return figure;
  return figure ? `${figure} · not quantified` : 'not quantified';
}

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
