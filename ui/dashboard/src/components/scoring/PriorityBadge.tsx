'use client';

import { Badge, HoverCard } from '@mantine/core';
import { toneToMantineColor } from '@/components/validation/statusMeta';
import type { Scoring } from '@/lib/api';
import { priorityMeta } from './priorityMeta';
import { noShrink } from './badgeStyle';
import { ScoringBreakdown } from './ScoringBreakdown';

// The priority tier, with the matrix cell that selected it one hover away.
//
// A tier rather than a number, because the number is a sort key: it folds a
// tier weight together with two small refinements, and showing "1.1225" would
// invite a reader to compare it with "1.1150" as though the difference were a
// judgement. The tier is the judgement; the score only orders findings inside
// it.

export function PriorityBadge({
  scoring,
  size = 'sm',
}: {
  scoring: Scoring;
  size?: 'xs' | 'sm' | 'md';
}) {
  const meta = priorityMeta(scoring.priority_tier);

  // flip is OFF on this card, and that is about the control inside it.
  // Expanding "Show the calculation" makes the card taller; a card that then
  // flips above the badge moves out from under the pointer, and the next pixel
  // of movement closes it and resets the disclosure. `shift` keeps it on
  // screen instead. The container is still the wrong one for a control -- see
  // decisionbox-io/decisionbox-platform#621 -- but it no longer moves while
  // someone is reading it.
  return (
    <HoverCard
      width="auto"
      shadow="md"
      withinPortal
      position="bottom-start"
      openDelay={120}
      middlewares={{ flip: false, shift: true }}
    >
      <HoverCard.Target>
        <span style={{ display: 'inline-flex', alignItems: 'center', cursor: 'help' }}>
          <Badge
            size={size}
            variant="light"
            color={toneToMantineColor(meta.tone)}
            style={noShrink}
            data-testid="priority-tier"
            data-tier={scoring.priority_tier ?? ''}
          >
            {meta.label}
          </Badge>
        </span>
      </HoverCard.Target>
      <HoverCard.Dropdown>
        <ScoringBreakdown scoring={scoring} axis="priority" />
      </HoverCard.Dropdown>
    </HoverCard>
  );
}
