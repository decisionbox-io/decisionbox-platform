// The derived grade, as a business reader sees it (#519, after epic #453).
//
// Since the scoring epic a finding carries three derived axes — a priority
// tier, a severity band and a confidence band — each with words the engine's
// own copy modules already phrase. This view shows the SAME words: the
// labels, the tones and the sentences come from `components/scoring/*Meta`,
// imported rather than re-written, because a finding that reads "Act now" in
// the dashboard and something else here would be two answers to one question.
//
// WHAT THIS VIEW LEAVES OUT. The dashboard's hover opens a breakdown whose
// disclosure holds the arithmetic — the magnitude, the weight multiplier, the
// deduction amounts, the band cutoffs, the engine version. None of it is
// here. A business reader is deciding whether to act on a finding, not
// auditing how it was ranked, and the full view is one click away for anyone
// who wants the derivation. So this module returns the SENTENCES only, and
// `ScoringBreakdown` is never mounted under /b.
//
// Everything takes the stored block rather than a finding, so none of it
// imports the finding model: `finding.ts` orders a list by what this module
// says, and a cycle between the two would be waiting to be a runtime one the
// first time either grew a top-level constant.
//
// A document written before the scorer has no block at all, and one scored by
// an earlier engine version can carry the confidence half alone. Every axis
// answers `null` for "this document was not graded on me", which is what lets
// a card fall back to the model's own word rather than print an empty chip.

import type { Scoring } from '@/lib/api';
import type { StatusTone } from '@/components/validation/statusMeta';
import {
  confidenceMeta,
  confidenceWords,
  dockWords,
} from '@/components/scoring/confidenceMeta';
import {
  severityMeta,
  severityWords,
  weightWords,
} from '@/components/scoring/severityMeta';
import { priorityMeta, priorityWords } from '@/components/scoring/priorityMeta';

/** One graded axis, ready to render as a chip with an explanation. */
export interface AxisChip {
  /** The axis, named — a chip that says "High" alone is a riddle. */
  axis: 'Priority' | 'Severity' | 'Confidence';
  /** The band or tier, in the words the dashboard uses for it. */
  value: string;
  tone: StatusTone;
  /**
   * What happened, in the reader's words: one to five short lines, each one
   * the engine's own copy. Never the arithmetic — see the file comment.
   */
  lines: string[];
}

/** What a severity chip needs beyond the block itself. */
export interface SeverityContext {
  /**
   * True for a recommendation, which does not measure its own severity: it
   * takes the highest of the insights it cites. The figure in the driver
   * sentence then belongs to THAT insight, and a chip that does not say so
   * can contradict the recommendation's own citations.
   */
  inherited?: boolean;
  /** Names the area in the weight sentence, where a weight was applied. */
  analysisArea?: string;
}

/**
 * Whether the derived severity axis graded this document.
 *
 * The test is the stored BAND, not the presence of a scoring block: a
 * document an earlier engine version scored on confidence alone has a block
 * and no severity half, and reading the block would label its model-written
 * word as derived. Same single fact the dashboard's `SeverityCell` branches
 * on, for the same reason.
 */
export function hasDerivedSeverity(scoring: Scoring | undefined): boolean {
  return Boolean(scoring?.severity_band);
}

/** Whether anything graded this document at all. */
export function isScored(scoring: Scoring | undefined): boolean {
  return Boolean(scoring?.confidence_band || scoring?.severity_band);
}

/**
 * Where a finding sits in the ranking, and what put it there.
 *
 * The priority tier rolls the other two axes together, which is why it leads:
 * severity alone over-ranks a severe finding nothing has checked, and that is
 * exactly the one the matrix routes to "Investigate" rather than to the top.
 */
export function priorityChip(scoring: Scoring | undefined): AxisChip | null {
  if (!scoring?.priority_tier) return null;
  const meta = priorityMeta(scoring.priority_tier);
  const words = priorityWords(scoring.severity_band, scoring.confidence_band);
  return {
    axis: 'Priority',
    value: meta.label,
    tone: meta.tone,
    lines: [words || meta.gloss],
  };
}

/** How big it is, and what the size was read from. */
export function severityChip(
  scoring: Scoring | undefined,
  context: SeverityContext = {},
): AxisChip | null {
  if (!scoring?.severity_band) return null;
  const meta = severityMeta(scoring.severity_band);
  const lines: string[] = [];
  if (context.inherited) {
    lines.push('Taken from the most severe insight this cites, not measured here:');
  }
  lines.push(severityWords(scoring.severity_driver) || meta.gloss);
  const weight = weightWords(
    scoring.area_weight,
    scoring.weight_source,
    context.analysisArea,
    // Both default to zero for the reason the dashboard's breakdown does:
    // this only renders for a document WITH a severity band, and on such a
    // document an absent score is a zero one, not an ungraded one.
    scoring.magnitude_score ?? 0,
    scoring.severity_score ?? 0,
  );
  if (weight) lines.push(weight);
  return { axis: 'Severity', value: meta.short, tone: meta.tone, lines };
}

/** How much weight to put on it, and what counted against it. */
export function confidenceChip(scoring: Scoring | undefined): AxisChip | null {
  if (!scoring?.confidence_band) return null;
  const meta = confidenceMeta(scoring.confidence_band);
  // `confidenceWords` is deliberately silent for `not_confirmed`, because the
  // dashboard's detail page carries a card that explains that case with the
  // one action a reader can take. This view has that action too — the check
  // button in the hero — but a CHIP has no card to defer to, so the gloss
  // fills in, exactly as it does on the dashboard's hover.
  return {
    axis: 'Confidence',
    value: meta.short,
    tone: meta.tone,
    lines: [
      confidenceWords(scoring.confidence_band) || meta.gloss,
      ...dockWords(scoring.confidence_docks),
    ],
  };
}

/**
 * Every axis this document was graded on, in the order the dashboard's list
 * puts them: what to do about it, how big it is, how much to trust it.
 */
export function scoringChips(
  scoring: Scoring | undefined,
  context: SeverityContext = {},
): AxisChip[] {
  return [
    priorityChip(scoring),
    severityChip(scoring, context),
    confidenceChip(scoring),
  ].filter((chip): chip is AxisChip => chip !== null);
}

/**
 * The marker on a word the engine did not write, and what it says.
 *
 * A project mid-rollout holds both kinds, and the graded ones sort above the
 * rest whatever word the others carry — so without this a reader meets
 * "Critical" sitting below "Act now" with nothing to explain it. The
 * dashboard marks the same documents with a grey `legacy` chip; this view
 * uses an asterisk and says it in a sentence, because `legacy` is a word
 * about our code rather than about their finding.
 *
 * Severity for an insight, priority for a recommendation: a recommendation
 * has no severity word of its own, and the pill beside it carries the
 * analysis model's own ordering of its output.
 */
export const LEGACY_MARK = '*';

export function legacyNote(kind: 'insight' | 'recommendation'): string {
  const axis = kind === 'insight' ? 'severity' : 'priority';
  return `Written by the analysis model before ${axis} was derived. A new learning session grades it on the current engine.`;
}

/**
 * The ranking order, highest first — the dashboard's default sort, which this
 * view now shares. A document with no tier sorts after every document that
 * has one, never before.
 */
export function priorityTierRank(scoring: Scoring | undefined): number {
  switch (scoring?.priority_tier) {
    case 'critical':
      return 0;
    case 'investigate':
      return 1;
    case 'high':
      return 2;
    case 'low':
      return 3;
    default:
      return Number.MAX_SAFE_INTEGER;
  }
}
