import { relatedRecBadge } from '@/components/lists/relatedRecBadge';
import type { Recommendation } from '@/lib/api';

// Finding page: related recommendations still labelled P1/P2/P3 instead of
// the priority tier (issue #631). A graded recommendation shows its tier
// with the same label and colours as its own page and the lists; a
// recommendation written before the tiers keeps the legacy em dash.
const base: Recommendation = {
  id: 'rec-1',
  category: 'analysis',
  title: 'Tighten the warehouse filter',
  description: 'Narrow the scan to the billed warehouse.',
  priority: 3,
  target_segment: 'all queries',
  segment_size: 1200,
  expected_impact: { metric: 'cost', estimated_improvement: '-12%', reasoning: 'fewer rows scanned' },
  actions: ['Add a warehouse filter'],
  confidence: 0.8,
};

const graded = (tier: string) =>
  ({ ...base, evidence_scoring: { engine_version: 2, priority_tier: tier } }) as unknown as Recommendation;

describe('relatedRecBadge', () => {
  it('shows critical as Act now in red', () => {
    expect(relatedRecBadge(graded('critical'))).toEqual({ label: 'Act now', color: 'red' });
  });

  it('shows investigate as Investigate in yellow', () => {
    expect(relatedRecBadge(graded('investigate'))).toEqual({ label: 'Investigate', color: 'yellow' });
  });

  it('shows high as High in blue', () => {
    expect(relatedRecBadge(graded('high'))).toEqual({ label: 'High', color: 'blue' });
  });

  it('shows low as Low in grey', () => {
    expect(relatedRecBadge(graded('low'))).toEqual({ label: 'Low', color: 'gray' });
  });

  it('renders an em dash in grey for a recommendation written before the tiers', () => {
    expect(relatedRecBadge(base)).toEqual({ label: '\u2014', color: 'gray' });
  });

  it('renders an em dash when scoring exists but carries no tier', () => {
    expect(
      relatedRecBadge({ ...base, evidence_scoring: { engine_version: 2 } } as unknown as Recommendation),
    ).toEqual({ label: '\u2014', color: 'gray' });
  });
});
