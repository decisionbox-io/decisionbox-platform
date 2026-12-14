import type { Recommendation } from '@/lib/api';
import { priorityMeta } from '@/components/scoring/priorityMeta';
import { toneToMantineColor } from '@/components/validation/statusMeta';

// The badge for a related recommendation on the finding page (#631).
//
// A recommendation the scorer graded shows its priority tier, with the same
// label and colours as its own page and the lists (PriorityCell /
// PriorityBadge): `priorityMeta` for the words, `toneToMantineColor` for the
// Mantine colour, so `Investigate` is yellow here exactly as it is there.
//
// A recommendation written before the tiers — no `evidence_scoring`, so no
// tier — keeps the legacy treatment used elsewhere: the em dash PriorityCell
// renders for an ungraded document, in grey, rather than an invented tier.
// The old `P{n}` label is not kept: the finding page was the only surface
// still using it for a recommendation, so there is no legacy `P{n}` treatment
// left to keep.
export function relatedRecBadge(rec: Recommendation): { label: string; color?: string } {
  const tier = rec.evidence_scoring?.priority_tier;
  if (!tier) return { label: '—', color: 'gray' };
  const meta = priorityMeta(tier);
  return { label: meta.label, color: toneToMantineColor(meta.tone) };
}
