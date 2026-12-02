// Decision-maker copy for the five confidence bands.
//
// Labels and tone only. The REASON a document is in its band, and the words
// for each deduction, are stored on the document itself and rendered verbatim
// — the engine computed them, so it is the engine that gets to phrase them.
// Re-wording either here would be a second answer to "why is this medium",
// drifting from the first the moment one of them changed.
//
// `tone` maps to the design-token semantic colour pairs in styles/tokens.css,
// through the same StatusTone vocabulary the verdict badges use. Never inline
// a hex code here.

import type { StatusTone } from '@/components/validation/statusMeta';
import type { ConfidenceDock } from '@/lib/api';

export type ConfidenceBand =
  | 'high'
  | 'medium'
  | 'low'
  | 'not_confirmed'
  | 'unverifiable';

export interface ConfidenceMeta {
  label: string;
  /**
   * The band alone, for a surface that already names the axis. Note that two
   * of these are unchanged: "Not confirmed" and "Unverifiable" are states
   * rather than degrees of confidence, so there is no axis word to drop and
   * shortening them would change what they say.
   */
  short: string;
  // A short gloss on what the BAND means, independent of the document. The
  // document's own reason says why this document is in it.
  gloss: string;
  tone: StatusTone;
}

const META: Record<string, ConfidenceMeta> = {
  high: {
    label: 'High confidence',
    short: 'High',
    gloss: 'Checked against warehouse rows and held up.',
    tone: 'green',
  },
  medium: {
    label: 'Medium confidence',
    short: 'Medium',
    gloss: 'Checked, with something against it.',
    tone: 'amber',
  },
  low: {
    label: 'Low confidence',
    short: 'Low',
    gloss: 'Checked, and the evidence is weak or contradicts it.',
    tone: 'red',
  },
  // Terminal, and deliberately not "low": nothing was checked, which is a
  // different statement from something having been checked and found weak.
  not_confirmed: {
    label: 'Not confirmed',
    short: 'Not confirmed',
    gloss: 'Not checked against warehouse rows.',
    tone: 'grey',
  },
  unverifiable: {
    label: 'Unverifiable',
    short: 'Unverifiable',
    gloss: 'Nothing in the cited evidence could check this.',
    tone: 'grey',
  },
};

const FALLBACK: ConfidenceMeta = {
  label: 'Unknown',
    short: 'Unknown',
  gloss: 'Band not recognised — this document was scored by a newer version.',
  tone: 'grey',
};

export function confidenceMeta(band: string | undefined): ConfidenceMeta {
  if (!band) return FALLBACK;
  return META[band] ?? FALLBACK;
}

// formatScore renders a score as a whole percentage, which is how every other
// confidence surface in the dashboard has always written it.
export function formatScore(score: number): string {
  return `${Math.round(score * 100)}%`;
}

// formatDock renders a deduction. The stored amount is the positive magnitude
// charged — the breakdown's arithmetic is base minus the sum of them — so the
// minus sign belongs to the rendering rather than to the data.
export function formatDock(amount: number): string {
  return `−${Math.round(amount * 100)}`;
}

// --- Plain-language copy for the breakdown's default view (#527 R2.5) ---
//
// One sentence per band, in the words a reader who has never seen a validation
// verdict would use. The engine's own `confidence_reason` is still stored and
// still rendered, but behind the disclosure: it is written for someone reading
// the arithmetic, and these cards are read by someone deciding whether to act.
//
// Each sentence describes the BAND -- how far a reader can trust the finding
// -- and nothing about what the checks found. Two rounds of review went on
// this, and the reason is that the band does not carry what a sentence about
// the checks would need:
//
//   - a High score survives a refuted figure (the shipped v2 parity case
//     scores 85% with its only figure refuted), so "its claims held up" is
//     false there;
//   - a Medium score is reachable from a confirmed verdict that took
//     evidence-quality deductions, so "some of it unconfirmed" is false there;
//   - a Low score is reachable from a partial verdict docked twice with
//     nothing refuted, so "contradicts" is false there;
//   - and a `partial` verdict can come back for a malformed verdict with no
//     row read at ALL, which scores 55% and lands in Medium -- so even "checked
//     against your warehouse rows" is not safe to say from the band. The
//     issue's own suggested copy ("we re-ran this finding's claims against
//     your warehouse rows and...") asserts exactly that, and three review
//     rounds established the band cannot carry it.
//
// The document already says what happened, in its stored verdict and in each
// deduction's own label, and the calculation shows both. The band's job here
// is to say how much weight to put on it.
const BAND_SENTENCE: Record<string, string> = {
  high: 'The evidence behind this is strong.',
  medium: 'The evidence behind this is mixed.',
  low: 'The evidence behind this is weak.',
  unverifiable: 'Nothing in the cited evidence could check this finding, so we cannot say either way.',
  // `not_confirmed` is deliberately absent. Nothing has checked the finding,
  // and NoValidationCard already owns that case with its "Run validation"
  // action — a second sentence here would say the same thing without the one
  // thing a reader can do about it.
};

/** The sentence for a band, or '' where the band has no new copy. */
export function confidenceWords(band: string | undefined): string {
  if (!band) return '';
  return BAND_SENTENCE[band] ?? '';
}

// The five deductions the engine charges, grouped by what they are ABOUT.
//
// The grouping is the point. "<n> of the figures it cites could not be
// confirmed" is true of two of them and false of the other three: a withheld
// row sample is not a figure, and neither is a refuted claim about rank or
// count. Counting every dock into one sentence would report a figure failure
// for a document whose figures all held.
const FIGURE_DOCKS = new Set(['refuted_arithmetic', 'unresolved_figure']);
const ROW_DOCKS = new Set(['degraded_evidence']);
const SAMPLE_DOCKS = new Set(['sample_ended_early']);
const CLAIM_DOCKS = new Set(['refuted_quantifier']);

const FIGURE_SENTENCE =
  'Some of the figures it cites could not be confirmed.';
// No "check" in it: `degraded_evidence` is charged from a source's own
// quality caveats, which a step reports whether or not validation ran at all.
// A finding whose validation was disabled or skipped at the budget cap shows
// "Confidence: Not confirmed" and can still carry this deduction, so a
// sentence about a check being weaker would describe something that never
// happened. It describes the rows.
const ROW_SENTENCE =
  'A source reported that the rows behind it are not a clean answer to the question asked.';
// Its own sentence, not the row one: running past the end of a retained sample
// says nothing about the quality of the rows that WERE kept. They may answer
// the query perfectly; there were simply not enough of them to finish on.
const SAMPLE_SENTENCE =
  'Reading went past the end of the rows kept from that step, so part of it could not be finished.';
const CLAIM_SENTENCE =
  'A claim it makes about rank, count or trend does not hold over the rows it cites.';

/**
 * What counted against a document, one sentence per kind of deduction it
 * actually carries — so a card shows one, two or three lines and never a count
 * that spans kinds.
 *
 * A dock code this build does not know falls back to the engine's own stored
 * label for it, which is the only honest thing available: a newer engine's
 * deduction is not silently dropped, and it is not described by a sentence
 * written for a different one either.
 */
export function dockWords(docks: ConfidenceDock[] | undefined): string[] {
  if (!docks || docks.length === 0) return [];
  const out: string[] = [];

  // "Some", with no count. A dock is not a figure: the engine charges ONE
  // `refuted_arithmetic` deduction however many of a document's figures failed
  // to reproduce, and ONE `unresolved_figure` however many references went
  // unsupplied. Counting the docks would report "1 of the figures" for a
  // document with three broken ones, and the number of affected figures is
  // not on the document to count.
  if (docks.some((d) => FIGURE_DOCKS.has(d.code))) out.push(FIGURE_SENTENCE);
  if (docks.some((d) => ROW_DOCKS.has(d.code))) out.push(ROW_SENTENCE);
  if (docks.some((d) => SAMPLE_DOCKS.has(d.code))) out.push(SAMPLE_SENTENCE);
  if (docks.some((d) => CLAIM_DOCKS.has(d.code))) out.push(CLAIM_SENTENCE);

  for (const d of docks) {
    if (FIGURE_DOCKS.has(d.code) || ROW_DOCKS.has(d.code) || SAMPLE_DOCKS.has(d.code)
      || CLAIM_DOCKS.has(d.code)) continue;
    if (d.label) out.push(d.label);
  }
  return out;
}
