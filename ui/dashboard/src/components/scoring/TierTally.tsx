'use client';

import { Badge, Group, Text, Tooltip } from '@mantine/core';
import { toneToMantineColor } from '@/components/validation/statusMeta';
import type { Insight } from '@/lib/api';
import { resolveValidationStatus } from '@/components/validation/InsightValidationBadge';
import { priorityMeta, TIER_ORDER } from './priorityMeta';
import { confidenceMeta } from './confidenceMeta';

// The run header's tally: how many findings are in each priority tier, plus
// how many nothing could check.
//
// Computed where the list renders rather than persisted. It is a count over
// fields every run already writes, so storing it would be a second copy of a
// derivable number — one that goes stale the moment a document is re-validated
// from the dashboard, which is exactly when a reader is looking at it.
//
// The `unverifiable` count sits beside the tiers rather than inside them
// because it answers a different question. A tier says what to do; this says
// how much of the run nothing could check — and a run with a high one is
// telling the reader about its own evidence rather than about its findings.

export interface TierCounts {
  tiers: { tier: string; count: number }[];
  unverifiable: number;
  ungraded: number;
  /**
   * Rows whose stored tier this build does not recognise -- a document scored
   * by a NEWER engine. Counted apart from `ungraded`, which means no tier at
   * all: these were graded, by something this dashboard cannot name.
   *
   * Every row lands in exactly one of `tiers`, `unrecognised` or `ungraded`,
   * and countTiers is tested on that invariant. Without this bucket such a row
   * was in none of them -- not ungraded, because it has a tier; not displayed,
   * because its tier is absent from TIER_ORDER -- so the tally counted fewer
   * rows than the table showed.
   */
  unrecognised: number;
}

// countTiers counts by tier, and counts separately the documents that have no
// tier at all.
//
// A legacy insight is NOT folded into a tier here. The run header is a
// statement about this run, and mapping an old severity word onto a tier the
// document was never triaged by would overstate what is known about it. They
// are reported as ungraded instead, which is what they are.
export function countTiers(insights: Pick<Insight, 'evidence_scoring' | 'validation'>[]): TierCounts {
  const known = new Set<string>(TIER_ORDER);
  const byTier = new Map<string, number>();
  let unverifiable = 0;
  let ungraded = 0;
  let unrecognised = 0;

  for (const insight of insights) {
    const scoring = insight.evidence_scoring;
    // The scored band where there is one, and the stored VERDICT where there
    // is not. A document from before the scorer carries
    // `validation.combined: 'unverifiable'` and no scoring block at all, so
    // reading the band alone reported zero unverifiable on a list filtered to
    // exactly those rows -- and the project list spans a project's whole
    // history, which is where such documents live. It stays ungraded for
    // priority: a verdict is not a tier.
    const isUnverifiable = scoring?.confidence_band
      ? scoring.confidence_band === 'unverifiable'
      : resolveValidationStatus(insight.validation) === 'unverifiable';
    if (isUnverifiable) unverifiable++;
    const tier = scoring?.priority_tier;
    if (!tier) {
      ungraded++;
      continue;
    }
    if (!known.has(tier)) {
      unrecognised++;
      continue;
    }
    byTier.set(tier, (byTier.get(tier) ?? 0) + 1);
  }

  return {
    tiers: TIER_ORDER.map((tier) => ({ tier, count: byTier.get(tier) ?? 0 })),
    unverifiable,
    ungraded,
    unrecognised,
  };
}

export function TierTally({ insights }: { insights: Pick<Insight, 'evidence_scoring'>[] }) {
  const counts = countTiers(insights);

  // Three independent groups, each shown when it has something to say.
  //
  // The tier badges drop out together when nothing is graded -- a row of
  // zeroes says less than nothing -- but the other two are not theirs to take
  // with them. A first attempt special-cased "nothing graded" into its own
  // return and silently dropped the unverifiable badge with the tiers, so
  // filtering away the last tiered row hid a count whose rows were all still
  // on screen. Rendering each group on its own condition makes that shape
  // impossible rather than handled.
  const anyGraded = counts.tiers.some((t) => t.count > 0);
  if (!anyGraded && counts.unverifiable === 0 && counts.ungraded === 0
    && counts.unrecognised === 0) return null;

  return (
    <Group gap={6} wrap="wrap" data-testid="tier-tally">
      {anyGraded && counts.tiers.map(({ tier, count }) => {
        const meta = priorityMeta(tier);
        return (
          <Tooltip key={tier} label={meta.gloss} withinPortal>
            <Badge
              size="sm"
              variant="light"
              color={toneToMantineColor(meta.tone)}
              data-testid={`tier-tally-${tier}`}
              // Dimmed rather than hidden at zero: "no findings to act on now"
              // is information, and a tally whose columns come and go cannot
              // be compared between two runs at a glance.
              style={count === 0 ? { opacity: 0.45 } : undefined}
            >
              {count} {meta.label}
            </Badge>
          </Tooltip>
        );
      })}
      {counts.unverifiable > 0 && (
        <Tooltip label={confidenceMeta('unverifiable').gloss} withinPortal>
          <Badge size="sm" variant="light" color="gray" data-testid="tier-tally-unverifiable">
            {counts.unverifiable} unverifiable
          </Badge>
        </Tooltip>
      )}
      {counts.unrecognised > 0 && (
        <Tooltip label={priorityMeta('').gloss} withinPortal>
          <Badge size="sm" variant="light" color="gray" data-testid="tier-tally-unrecognised">
            {counts.unrecognised} unknown priority
          </Badge>
        </Tooltip>
      )}
      {counts.ungraded > 0 && (
        <Text size="xs" c="dimmed" data-testid="tier-tally-ungraded">
          {counts.ungraded} not graded
        </Text>
      )}
    </Group>
  );
}
