// Decision-maker copy for the four priority tiers, and the words for the
// matrix cell that selected one.
//
// Labels, tone and the matrix wording only. Which cell a document is in comes
// off the document's own two bands, and the cutoffs behind those come from the
// engine the document says scored it — so nothing here is a second copy of a
// number.
//
// `critical` is a tier, not a severity. It is the cell where a severe finding
// meets evidence that held up, which is what the word always meant and what
// the severity field could never say on its own.

import type { StatusTone } from '@/components/validation/statusMeta';
import type { ConfidenceBand } from './confidenceMeta';
import type { PriorityTier, SeverityBand } from '@/lib/api';

export interface PriorityMeta {
  label: string;
  // What a reader should do about a document in this tier. Short, because it
  // sits in a badge's hover beside the matrix cell that produced it.
  gloss: string;
  tone: StatusTone;
}

// Each gloss names the two bands the MATRIX used, and certifies nothing --
// the same discipline priorityWords follows below, for the same reason. These
// previously said "the warehouse rows back it up" and "Material and checked",
// which the tier cannot evidence: the trusted column is High AND Medium
// confidence, and Medium is where an undocked `partial` lands -- including a
// `partial` returned because the verdict was malformed and no row was read at
// all. A severity band is a rating rather than a measurement too, so "Severe"
// and "Small" claimed a size nothing measured.
//
// They are read in two places: as the fallback sentence on a priority card
// when priorityWords has none, and as the tooltip on every TierTally badge --
// which now sits on the project insight list as well as a run's.
// Typed as a Record over the API's own union, NOT `Record<string, …>`. That
// is what makes `Object.keys(META)` below genuinely exhaustive: a band added
// to the union in lib/api.ts fails tsc HERE until it is given an entry, and
// source files are typechecked even though test files are not (tsconfig
// excludes __tests__, and jest strips types). The cast on the exported list
// was unchecked before, so a band could reach the UI as "Unknown" with every
// guard still green.
const META: Record<PriorityTier, PriorityMeta> = {
  critical: {
    label: 'Act now',
    gloss: 'Rates high on severity, with confidence the ranking counts as trusted.',
    tone: 'red',
  },
  // Above the `high` tier, deliberately. A severe finding the evidence does
  // not back is the one a reader most needs to see: severity sets the ceiling
  // and confidence only refines inside it, so this is "worth a look", not
  // "probably nothing".
  investigate: {
    label: 'Investigate',
    // Deliberately not "nothing could check it": this tier also holds a
    // finding the warehouse CONTRADICTED, and calling refuted evidence
    // missing evidence is the opposite mistake. The confidence band says
    // which, and investigateGloss below uses it where one is in hand.
    gloss: 'Rates high on severity, but its confidence is not one the ranking trusts.',
    tone: 'amber',
  },
  high: {
    label: 'High',
    gloss: 'Rates medium on severity, with confidence the ranking counts as trusted.',
    tone: 'blue',
  },
  low: {
    label: 'Low',
    gloss: 'Rates low on severity, or medium with confidence the ranking does not trust.',
    tone: 'grey',
  },
};

const FALLBACK: PriorityMeta = {
  label: 'Unknown',
  gloss: 'Tier not recognised — this document was scored by a newer version.',
  tone: 'grey',
};

// The gloss is about the TIER and nothing else now. It used to be specialised
// for `investigate` by the document's confidence band, because that one tier
// holds a severe finding nothing could check and a severe finding the
// warehouse contradicted, and the tier's own wording had to cover both.
// priorityWords below does that job properly -- keyed on both bands, for all
// six cells rather than one tier -- so the specialisation went with it.
// Every tier this module knows, derived from META. TIER_ORDER below is the
// display order and is deliberately hand-written; this is the coverage list.
export const PRIORITY_TIERS = Object.keys(META) as PriorityTier[];

export function priorityMeta(tier: string | undefined): PriorityMeta {
  if (!tier) return FALLBACK;
  return META[tier as PriorityTier] ?? FALLBACK;
}

// tierOrder ranks the tiers for a client-side sort, highest first.
export const TIER_ORDER: PriorityTier[] = ['critical', 'investigate', 'high', 'low'];

const ORDER: Record<string, number> = {
  critical: 0,
  investigate: 1,
  high: 2,
  low: 3,
};

export function priorityTierOrder(tier: string | undefined): number {
  if (!tier) return 9;
  return ORDER[tier] ?? 9;
}

// trustedConfidenceBands is the confidence half of the matrix, collapsed.
//
// Two groups rather than five columns, because the matrix answers one question
// — can a reader act on this without checking it first — and three of the five
// bands give different reasons for the same "no". They are NOT equivalent
// elsewhere: `low` means checked and contradicted, `unverifiable` means
// nothing could check it, `not_confirmed` means nothing tried, and the
// confidence badge says which. They agree only here.
//
// Mirrors the engine's own partition, and the API serves it
// (`priority.trusted_confidence_bands`) so a breakdown can name the column
// without this list being the authority.
const TRUSTED = new Set<string>(['high', 'medium']);

export function isTrustedConfidence(band: ConfidenceBand | string | undefined): boolean {
  if (!band) return false;
  return TRUSTED.has(band);
}

// matrixCellWords is the sentence a priority breakdown opens with: the two
// bands that selected the tier, in the words the matrix uses for them.
export function matrixCellWords(
  severityBand: SeverityBand | string | undefined,
  confidenceBand: ConfidenceBand | string | undefined,
): string {
  if (!severityBand) return '';
  const trust = isTrustedConfidence(confidenceBand)
    ? 'evidence that held up'
    : 'evidence that did not hold up, or was never checked';
  return `${severityBand} severity × ${trust}`;
}

// --- Plain-language copy for the breakdown's default view (#527 R2.3) ---

/**
 * Why a finding is where it is on the list, keyed on the two bands that put it
 * there rather than on the tier.
 *
 * On the two inputs, not the tier, because one tier covers several cells: the
 * matrix collapses three untrusted confidence bands into one column, so
 * `investigate` holds a severe finding nobody checked and a severe finding the
 * warehouse contradicted. A sentence keyed on the tier would have to describe
 * both at once, which is how the old `matrixCellWords` ended up saying
 * "high severity × evidence that did not hold up, or was never checked".
 *
 * The same partition the engine uses (isTrustedConfidence), so the sentence
 * and the tier cannot disagree about whether a finding was confirmed.
 */
export function priorityWords(
  severityBand: SeverityBand | string | undefined,
  confidenceBand: ConfidenceBand | string | undefined,
): string {
  if (!severityBand) return '';
  // "Strong enough to act on", never "confirmed". The trusted half of the
  // matrix is High AND Medium confidence, and Medium is where an undocked
  // `partial` verdict lands -- validation checked only some of that
  // document's claims. The matrix is right to trust it; the sentence must not
  // upgrade it to a full confirmation.
  const trusted = isTrustedConfidence(confidenceBand);
  // "Rates high on severity", never "the impact is large". A severity band is
  // a RATING, and it is not always a measurement: an unquantified finding on a
  // 0.60 area baseline weighted 2.5x reaches High and Act now without anything
  // about its impact having been measured at all -- and its own severity card
  // says "not quantified" two lines down.
  // Names what the matrix USED, and certifies nothing. "Strong enough to act
  // on" was still a claim about the evidence, and the trusted column includes
  // Medium -- where a `partial` verdict lands, including a partial returned
  // precisely BECAUSE a verdict lacked evidence. Saying the evidence warrants
  // action there tells a reader the opposite of what validation found.
  switch (severityBand) {
    case 'high':
      return trusted
        ? 'Top of the list: it rates high on severity, with confidence the ranking counts as trusted.'
        : 'It rates high on severity, but its confidence is not one the ranking trusts — worth checking first.';
    case 'medium':
      return trusted
        ? 'It rates medium on severity, with confidence the ranking counts as trusted.'
        : 'It rates medium on severity, and its confidence is not one the ranking trusts.';
    case 'low':
      return trusted
        ? 'It rates low on severity, with confidence the ranking counts as trusted.'
        : 'It rates low on severity, and its confidence is not one the ranking trusts.';
    default:
      // A band this build does not know -- a newer engine's. The tier label
      // and its gloss still render; inventing a sentence for a band whose
      // meaning is not known here would be the one thing worse than silence.
      return '';
  }
}
