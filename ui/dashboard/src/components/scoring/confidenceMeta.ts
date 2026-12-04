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
import type { ConfidenceBand, ConfidenceDock } from '@/lib/api';

// Re-exported, not re-declared. This module used to define its own copy of the
// band union, identical to the API's by coincidence rather than by
// construction -- so `Record<ConfidenceBand, …>` below bound to the local copy
// and enforced nothing about what the API can actually send. Two definitions
// of one thing, which is the same shape as the two sentences per band this
// file already had.
export type { ConfidenceBand };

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

const BAND_SENTENCE: Record<string, string> = {
  high: 'The evidence behind this is strong.',
  medium: 'The evidence behind this is mixed.',
  low: 'The evidence behind this is weak.',
  // Not "nothing in the cited evidence could check this": the verifier also
  // returns `unverifiable` when its own output enumerates no claims at all
  // (verifier/agent.go), which establishes nothing about the evidence. What
  // the band supports is that validation reached no conclusion.
  unverifiable: 'Validation could not reach a conclusion about this finding.',
  // `not_confirmed` is deliberately absent. Nothing has checked the finding,
  // and NoValidationCard already owns that case with its "Run validation"
  // action — a second sentence here would say the same thing without the one
  // thing a reader can do about it.
};

// A band's gloss IS its sentence. They were two independent strings saying the
// same thing, and only one of them was ever audited: BAND_SENTENCE carries the
// note above about three rounds establishing that a band cannot claim rows
// were checked, while the glosses beside it still read "Checked against
// warehouse rows and held up" and "Checked, with something against it" -- which
// a malformed `partial`, scored into Medium with no row read at all, does not
// support. One string per band, so there is no second surface to drift.
//
// `not_confirmed` has no BAND_SENTENCE on purpose (NoValidationCard owns that
// case with the action a reader can take), so it keeps a gloss of its own --
// a tooltip has no card to defer to.
// A statement about what the RANKING did, not about the world -- the same
// discipline priorityWords follows, and for the same reason: every stronger
// wording has turned out to be false for one of the cases that reach here.
//
// `bandFor` returns this band for `validation_disabled`, `skipped_budget_cap`,
// an empty status, a legacy one, or anything unrecognised. So:
//   - "nothing has checked this finding" is wrong, because the figure and
//     quantifier checks run independently of document validation: with
//     validation off, one card can carry this band AND a refuted-figure
//     deduction.
//   - "no validation verdict has been recorded" is wrong for a legacy or
//     unrecognised status, where one WAS recorded and this build cannot read
//     it.
// What is true of all of them is that the ranking did not count the finding
// as checked.
const NOT_CONFIRMED_GLOSS = 'The ranking does not count this finding as checked.';

function glossFor(band: string): string {
  return BAND_SENTENCE[band] ?? NOT_CONFIRMED_GLOSS;
}

// Typed as a Record over the API's own union, NOT `Record<string, …>`. That
// is what makes `Object.keys(META)` below genuinely exhaustive: a band added
// to the union in lib/api.ts fails tsc HERE until it is given an entry, and
// source files are typechecked even though test files are not (tsconfig
// excludes __tests__, and jest strips types). The cast on the exported list
// was unchecked before, so a band could reach the UI as "Unknown" with every
// guard still green.
const META: Record<ConfidenceBand, ConfidenceMeta> = {
  high: {
    label: 'High confidence',
    short: 'High',
    gloss: glossFor('high'),
    tone: 'green',
  },
  medium: {
    label: 'Medium confidence',
    short: 'Medium',
    gloss: glossFor('medium'),
    tone: 'amber',
  },
  low: {
    label: 'Low confidence',
    short: 'Low',
    gloss: glossFor('low'),
    tone: 'red',
  },
  // Terminal, and deliberately not "low": nothing was checked, which is a
  // different statement from something having been checked and found weak.
  not_confirmed: {
    label: 'Not confirmed',
    short: 'Not confirmed',
    gloss: NOT_CONFIRMED_GLOSS,
    tone: 'grey',
  },
  unverifiable: {
    label: 'Unverifiable',
    short: 'Unverifiable',
    gloss: glossFor('unverifiable'),
    tone: 'grey',
  },
};

const FALLBACK: ConfidenceMeta = {
  label: 'Unknown',
    short: 'Unknown',
  gloss: 'Band not recognised — this document was scored by a newer version.',
  tone: 'grey',
};

// Every band this module knows, derived from META rather than written out
// again. A guard that iterates a hand-kept copy of this list silently stops
// covering a band the moment one is added -- and tests here are not
// typechecked (tsconfig excludes __tests__ and jest strips types), so no
// compile-time exhaustiveness check can catch that either.
export const CONFIDENCE_BANDS = Object.keys(META) as ConfidenceBand[];

export function confidenceMeta(band: string | undefined): ConfidenceMeta {
  if (!band) return FALLBACK;
  return META[band as ConfidenceBand] ?? FALLBACK;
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
/** The sentence for a band, or '' where the band has no new copy. */
export function confidenceWords(band: string | undefined): string {
  if (!band) return '';
  return BAND_SENTENCE[band] ?? '';
}

// The five deductions the engine charges, each described by what it is
// actually about. One shared sentence was wrong for three of them in turn,
// and each round of that is recorded here so the next edit has the cases:
//
//   - a REFUTED figure need not be one the finding quotes. The scoring phase
//     passes every figure verdict whole and deliberately ("that deduction is
//     about what the check found", scoring_phase.go), so "the figures it
//     cites" casts doubt on numbers the reader can see when the one that
//     failed is not among them.
//   - an UNRESOLVED reference is counted off the prose that ships, so that one
//     IS in what the reader sees -- but it means a PLACEHOLDER survived, not
//     that the number was missing: `unresolvedRefsInInsight` counts
//     `{{revenue-total}}` even when a figure was declared under that id,
//     because the renderer rejects hyphens in figure ids. "Never supplied"
//     gave the reader the wrong reason for the deduction.
//   - DEGRADED evidence comes from a source's own quality caveats, which a
//     step reports whether or not validation ran at all.
//   - an EXHAUSTED sample says a read went past the retained rows. A validator
//     can hit that and still finish through another query -- the engine has a
//     test pairing the flag with a CONFIRMED verdict -- so it claims nothing
//     about the check having failed.
//   - a REFUTED quantifier is a claim about rank, count or trend, which is
//     neither a figure nor a row.
//
// And none of them carries a count: the engine charges ONE deduction per kind
// however many figures or references were affected.
const DOCK_SENTENCE: Record<string, string> = {
  refuted_arithmetic: 'A figure behind it did not reproduce when it was re-checked.',
  unresolved_figure: 'It carries a figure reference that could not be resolved.',
  degraded_evidence: 'A source reported that the rows behind it are not a clean answer to the question asked.',
  sample_ended_early: 'Reading went past the end of the rows kept from that step.',
  refuted_quantifier: 'A claim it makes about rank, count or trend does not hold over the rows it cites.',
};

// The order the sentences appear in, which is the engine's own dock order: the
// refutations first, because a refuted number is the more serious fact.
const DOCK_ORDER = [
  'refuted_arithmetic',
  'refuted_quantifier',
  'unresolved_figure',
  'degraded_evidence',
  'sample_ended_early',
];

/**
 * What counted against a document: one sentence per KIND of deduction it
 * carries, so a card shows between one and five lines and none of them
 * describes a deduction the document does not have.
 *
 * A dock code this build does not know falls back to the engine's own stored
 * label for it, which is the only honest thing available: a newer engine's
 * deduction is not dropped silently, and it is not described by a sentence
 * written for a different one either.
 */
export function dockWords(docks: ConfidenceDock[] | undefined): string[] {
  if (!docks || docks.length === 0) return [];
  const present = new Set(docks.map((d) => d.code));
  const out = DOCK_ORDER.filter((code) => present.has(code)).map((code) => DOCK_SENTENCE[code]);
  for (const d of docks) {
    if (DOCK_SENTENCE[d.code]) continue;
    if (d.label && !out.includes(d.label)) out.push(d.label);
  }
  return out;
}
