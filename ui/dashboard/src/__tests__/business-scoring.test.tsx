/**
 * @jest-environment jsdom
 */

/**
 * The derived grade in the business view (#519, after epic #453).
 *
 * Three things are being held here —
 *
 *   the LABELS are the dashboard's, not a second set written for this view:
 *     a finding that reads "Act now" over there has to read "Act now" here,
 *     and the sentences under it have to be the engine's own words;
 *   the ARITHMETIC never crosses over. The dashboard's breakdown hides
 *     magnitudes, weight multipliers, deduction amounts and band cutoffs
 *     behind a disclosure; a business reader is deciding whether to act, so
 *     this view carries the sentences and none of the derivation;
 *   a document the scorer never touched still reads, by the analysis model's
 *     own severity word — which is the only thing that falls back.
 */

import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import FindingsList from '@/components/business/findings/FindingsList';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import {
  byPriority,
  byRanking,
  type BusinessFinding,
  type Severity,
} from '@/lib/business/finding';
import {
  confidenceChip,
  hasDerivedSeverity,
  isScored,
  priorityChip,
  priorityTierRank,
  scoringChips,
  severityChip,
} from '@/lib/business/scoring';
import type { Scoring } from '@/lib/api';

let mockQuery = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockQuery,
  usePathname: () => '/b/insights',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
let mockRead = new Set<string>();
jest.mock('@/lib/readState', () => ({ useReadSet: () => mockRead, markRead: jest.fn() }));
jest.mock('@/lib/business/last-read', () => ({
  readLastOpened: () => null,
  rememberLastOpened: jest.fn(),
}));

let mockBusiness: unknown;
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => mockBusiness,
}));

/** A fully graded document: top tier, high severity off a checked figure. */
const SCORED: Scoring = {
  confidence_band: 'high',
  confidence_base: 0.9,
  confidence_score: 0.85,
  confidence_reason: 'confirmed verdict, one figure refuted',
  confidence_docks: [{ code: 'refuted_arithmetic', label: 'A figure did not reproduce', amount: 0.05 }],
  magnitude_score: 0.5,
  severity_band: 'high',
  severity_score: 1,
  severity_driver: {
    kind: 'share',
    quantified: true,
    figure: { figure_id: 'churn', display: '34.0%', value: 0.34, verdict: 'holds' },
  },
  area_weight: 2,
  weight_source: { kind: 'category', category: 'compliance' },
  priority_tier: 'critical',
  priority_score: 1.12,
  engine_version: 3,
};

function insight(id: string, severity: Severity, scoring?: Scoring): BusinessFinding {
  return {
    id,
    kind: 'insight',
    headline: `Insight ${id}`,
    description: '',
    severity,
    analysisArea: 'customer_retention',
    actions: [],
    relatedInsightIds: [],
    scoring,
  };
}

function asSet(findings: BusinessFinding[]) {
  return followedBy(EMPTY_SET, findings, {
    complete: true,
    consumed: findings.length,
    unreadable: 0,
  });
}

function renderList(
  findings: BusinessFinding[],
  kind: 'insight' | 'recommendation' = 'insight',
  // A recommendation's area is RESOLVED from the insights it cites, not
  // stored on it — so a test that filters a recommendation list by area has
  // to load the insights it points at.
  alsoInsights: BusinessFinding[] = [],
) {
  const set = asSet(findings);
  mockBusiness = {
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    insights: kind === 'insight' ? set : asSet(alsoInsights),
    recommendations: kind === 'recommendation' ? set : EMPTY_SET,
    errorFor: () => null,
    loadingFor: () => false,
    reloadFindings: jest.fn(),
    loadMore: jest.fn(),
  };
  return render(
    <MantineProvider>
      <FindingsList kind={kind} />
    </MantineProvider>,
  );
}

/** A recommendation at one of the four tiers, with the integer it projects onto. */
function recommendation(id: string, tier: string, priority: number): BusinessFinding {
  return {
    ...insight(id, 'other', { priority_tier: tier as never, severity_band: 'low', engine_version: 3 }),
    kind: 'recommendation',
    priority,
  };
}

beforeEach(() => {
  mockQuery = new URLSearchParams();
  window.history.replaceState({}, '', '/b/insights');
  localStorage.clear();
});

describe('what a graded document says', () => {
  it('names each axis and gives the engine’s own sentence for it', () => {
    const chips = scoringChips(SCORED, { analysisArea: 'customer_retention' });
    expect(chips.map((c) => `${c.axis}: ${c.value}`)).toEqual([
      'Priority: Act now',
      'Severity: High',
      'Confidence: High',
    ]);
    // Verbatim from the dashboard's copy modules. Asserted as the strings a
    // reader sees, because the point of importing them is that these two
    // surfaces cannot drift — if the dashboard rewords a band, this fails and
    // someone looks.
    expect(chips[0].lines).toEqual([
      'Top of the list: it rates high on severity, with confidence the ranking counts as trusted.',
    ]);
    expect(chips[1].lines).toEqual([
      'Driven by 34.0%, re-checked against your warehouse rows.',
      'Scored with compliance findings counted 2×, which raised its severity.',
    ]);
    expect(chips[2].lines).toEqual([
      'The evidence behind this is strong.',
      'A figure behind it did not reproduce when it was re-checked.',
    ]);
  });

  it('carries no arithmetic at all', () => {
    // The whole difference between this view and the dashboard's breakdown.
    // Every number in the block above is in the fixture; none of them may
    // reach a sentence.
    const said = scoringChips(SCORED, { analysisArea: 'customer_retention' })
      .flatMap((c) => c.lines)
      .join(' ');
    for (const arithmetic of ['0.5', '0.85', '0.90', '1.00', '0.05', '66%', 'engine', 'base']) {
      expect([arithmetic, said.includes(arithmetic)]).toEqual([arithmetic, false]);
    }
    // The weight is the one multiplier that IS said, because it is a
    // statement about the project rather than a step of the derivation.
    expect(said).toContain('2×');
  });

  it('says a recommendation’s severity is not its own', () => {
    // It takes the highest of the insights it cites, so the figure in the
    // driver sentence belongs to that insight — a card that does not say so
    // can contradict the recommendation's own citations.
    const chip = severityChip(SCORED, { inherited: true });
    expect(chip?.lines[0]).toBe(
      'Taken from the most severe insight this cites, not measured here:',
    );
  });

  it('explains a band nothing could check, where the badge has no card to defer to', () => {
    // `confidenceWords` is deliberately silent for `not_confirmed` on the
    // dashboard's detail page, which carries a card with the one action a
    // reader can take. A chip has no such card, so the gloss fills in.
    const chip = confidenceChip({ confidence_band: 'not_confirmed', engine_version: 3 });
    expect(chip?.value).toBe('Not confirmed');
    expect(chip?.lines).toEqual(['The ranking does not count this finding as checked.']);
  });
});

describe('a document the scorer never graded', () => {
  it('offers no axis at all', () => {
    expect(scoringChips(undefined)).toEqual([]);
    expect(priorityChip(undefined)).toBeNull();
    expect(severityChip(undefined)).toBeNull();
    expect(confidenceChip(undefined)).toBeNull();
    expect(isScored(undefined)).toBe(false);
  });

  it('is told apart from one graded on confidence alone', () => {
    // An earlier engine version scored confidence and nothing else. Reading
    // "has a scoring block" as "has a derived severity" is what labels that
    // document's model-written word as the engine's.
    const early: Scoring = { confidence_band: 'medium', engine_version: 1 };
    expect(isScored(early)).toBe(true);
    expect(hasDerivedSeverity(early)).toBe(false);
    expect(scoringChips(early).map((c) => c.axis)).toEqual(['Confidence']);
  });
});

describe('the order a reader meets insights in', () => {
  it('ranks by the tier before the severity word', () => {
    // The case the tier exists for: a severe finding nothing has checked does
    // NOT outrank a smaller one the warehouse confirmed.
    const unchecked = insight('unchecked', 'high', {
      severity_band: 'high',
      confidence_band: 'not_confirmed',
      priority_tier: 'investigate',
      engine_version: 3,
    });
    const confirmed = insight('confirmed', 'high', SCORED);
    expect([confirmed, unchecked].sort(byRanking).map((f) => f.id)).toEqual([
      'confirmed',
      'unchecked',
    ]);
    expect([unchecked, confirmed].sort(byRanking).map((f) => f.id)).toEqual([
      'confirmed',
      'unchecked',
    ]);
  });

  it('ranks recommendations by the tier their cards show, not the model’s number', () => {
    // The two are different things: the tier is derived, `priority` is the
    // analysis model's ordering of its own output. A list that sorts by the
    // second while its rows show the first contradicts itself.
    const legacyTop: BusinessFinding = {
      ...insight('legacy-1', 'other'),
      kind: 'recommendation',
      priority: 1,
    };
    const scoredLower: BusinessFinding = {
      ...insight('scored', 'other', {
        severity_band: 'high',
        confidence_band: 'not_confirmed',
        priority_tier: 'investigate',
        engine_version: 3,
      }),
      kind: 'recommendation',
      priority: 9,
    };
    expect([legacyTop, scoredLower].sort(byPriority).map((f) => f.id)).toEqual([
      'scored',
      'legacy-1',
    ]);
  });

  it('puts a document the engine never ranked after every one it did', () => {
    expect(priorityTierRank(undefined)).toBeGreaterThan(priorityTierRank({ priority_tier: 'low', engine_version: 3 }));
    const legacy = insight('legacy', 'critical');
    const ranked = insight('ranked', 'low', { priority_tier: 'low', engine_version: 3 });
    expect([legacy, ranked].sort(byRanking).map((f) => f.id)).toEqual(['ranked', 'legacy']);
  });
});

describe('the filter a reader triages a recommendation list with', () => {
  it('labels each chip with the tier its rows show', () => {
    // The engine projects its tier onto the same integer the analysis model
    // used, so the numeric filter keeps working — but a chip saying "Top
    // priority" above cards saying "Act now" is a list arguing with itself.
    renderList(
      [recommendation('r1', 'critical', 1), recommendation('r2', 'investigate', 2)],
      'recommendation',
    );
    expect(screen.getByTestId('b-filter-priority-1')).toHaveTextContent('Act now');
    expect(screen.getByTestId('b-filter-priority-2')).toHaveTextContent('Investigate');
  });

  it('offers the bottom tier at all', () => {
    // It projects onto priority 4, and the chips stopped at 3 — so the Low
    // bucket could not be reached.
    renderList([recommendation('r4', 'low', 4)], 'recommendation');
    expect(screen.getByTestId('b-filter-priority-4')).toHaveTextContent('Low');
  });

  it('reads the same rows its count does', () => {
    // The label scanned every loaded row while the count honoured the other
    // filters, so a legacy row in an area the reader has filtered out could
    // name a bucket that would show none of it.
    mockQuery = new URLSearchParams('area=pricing');
    window.history.replaceState({}, '', '/b/recommendations?area=pricing');
    renderList(
      [
        { ...recommendation('scored', 'investigate', 2), relatedInsightIds: ['i-pricing'] },
        {
          ...insight('legacy', 'other'),
          kind: 'recommendation',
          priority: 2,
          relatedInsightIds: ['i-stock'],
        },
      ],
      'recommendation',
      [
        { ...insight('i-pricing', 'high'), analysisArea: 'pricing' },
        { ...insight('i-stock', 'high'), analysisArea: 'stock' },
      ],
    );
    expect(screen.getByTestId('b-filter-priority-2')).toHaveTextContent('Investigate');
  });

  it('does not call a legacy ranking a tier', () => {
    // A document from before the scorer carries the model's own integer, and
    // labelling it "Act now" attributes a judgement the engine never made.
    renderList(
      [{ ...insight('r5', 'other'), kind: 'recommendation', priority: 1 }],
      'recommendation',
    );
    expect(screen.getByTestId('b-filter-priority-1')).toHaveTextContent('Top priority');
  });
});

describe('the card a reader scans', () => {
  it('is the default, and is the card the business view first had', () => {
    // Can, 25 Dec: "cards default just like previous version".
    renderList([insight('i1', 'high', SCORED)]);
    expect(screen.queryByTestId('b-findings-head')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Cards' })).toHaveAttribute('aria-checked', 'true');
    const card = screen.getByTestId('b-finding-i1');
    expect(card).toHaveAttribute('href', expect.stringContaining('/b/insights/i1'));
    // The heading says the priority, so the card under it does not (Eren,
    // 25 Dec), as a row does not.
    expect(screen.getByTestId('b-reading-group')).toHaveTextContent('Act now');
    expect(card).not.toHaveTextContent('Act now');
    expect(card).toHaveTextContent('Severity High');
    expect(card).toHaveTextContent('Customer retention');
    expect(within(card).getByLabelText('Unread')).toBeInTheDocument();
  });

  it('says what the check found, and nothing where validation is off', () => {
    renderList([
      { ...insight('ok', 'high', SCORED), validation: { combined: 'supported' } as never },
      { ...insight('off', 'high', SCORED), validation: { status: 'validation_disabled' } as never },
    ]);
    expect(within(screen.getByTestId('b-finding-ok')).getByTestId('b-verdict-badge')).toHaveTextContent('Supported');
    expect(within(screen.getByTestId('b-finding-off')).queryByTestId('b-verdict-badge')).not.toBeInTheDocument();
  });

  it('turns into the table on List, and stays so', () => {
    const { unmount } = renderList([insight('i1', 'high', SCORED)]);
    fireEvent.click(screen.getByRole('radio', { name: 'List' }));
    expect(screen.getByTestId('b-findings-head')).toBeInTheDocument();
    expect(within(screen.getByTestId('b-finding-i1')).getByTestId('b-fcell-severity')).toBeInTheDocument();
    unmount();
    renderList([insight('i1', 'high', SCORED)]);
    expect(screen.getByTestId('b-findings-head')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true');
  });

  it('still switches where the browser will not store the choice', () => {
    const refuse = () => {
      throw new Error('denied');
    };
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
    const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    try {
      renderList([insight('i1', 'high', SCORED)]);
      fireEvent.click(screen.getByRole('radio', { name: 'List' }));
      expect(screen.getByTestId('b-findings-head')).toBeInTheDocument();
      // Back to the default, for the tests after this one.
      fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
      expect(screen.queryByTestId('b-findings-head')).not.toBeInTheDocument();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});

describe('the row a reader scans', () => {
  // The List view: the table.
  beforeEach(() => localStorage.setItem('dbx-b-view-findings', 'list'));

  it('sits under its tier, with the band in its own column', () => {
    // The group heading says the priority tier and what the evidence check
    // found; the row says how big it is, as a pill under the Severity
    // column (a table like the full view's, Can, 24 Dec).
    renderList([insight('i1', 'high', SCORED)]);
    expect(screen.getByTestId('b-reading-group')).toHaveTextContent('Act now');
    expect(screen.getByTestId('b-findings-head')).toHaveTextContent('Severity');
    const card = screen.getByTestId('b-finding-i1');
    // The axis stays in the text, for a screen reader and a phone.
    expect(within(card).getByTestId('b-fcell-severity')).toHaveTextContent(/^Severity: High$/);
    // No topic in a list row (Can, 24 Dec).
    expect(card).not.toHaveTextContent('Customer retention');
    // Not read yet: the blue dot; the title is bold either way.
    expect(within(card).getByLabelText('Unread')).toBeInTheDocument();
    expect(card.querySelector('.dbx-b-ftitle')).toHaveStyle({ fontWeight: '600', lineHeight: '19px' });
    expect(card).not.toHaveTextContent('Act now');
    // The sentence rides as the native tooltip on the fact it explains.
    expect(card.querySelector('[title*="re-checked against your warehouse rows"]')).not.toBeNull();
  });

  it('keeps a read finding’s title bold, and only the dot says unread', () => {
    // Eren, 25 Dec: "keep title with bold font weight always ... use other
    // indicators (like the blue dot) to show the unread status".
    mockRead = new Set(['read1']);
    try {
      renderList([insight('read1', 'high', SCORED), insight('new1', 'high', SCORED)]);
      const card = (id: string) => screen.getByTestId(`b-finding-${id}`);
      const title = (id: string) => card(id).querySelector('.dbx-b-ftitle');
      expect(title('read1')).toHaveStyle({ fontWeight: '600' });
      expect(title('new1')).toHaveStyle({ fontWeight: '600' });
      expect(within(card('read1')).queryByLabelText('Unread')).toBeNull();
      expect(within(card('new1')).getByLabelText('Unread')).toBeInTheDocument();
    } finally {
      mockRead = new Set();
    }
  });

  it('falls back to the model’s word on a document from before the scorer', () => {
    renderList([insight('i2', 'critical')]);
    const card = screen.getByTestId('b-finding-i2');
    expect(card).toHaveTextContent('Critical');
    expect(card).not.toHaveTextContent('Act now');
    expect(card).not.toHaveTextContent('Severity');
  });

  it('marks a word the engine did not write, and says why', () => {
    // A project mid-rollout holds both kinds, and the graded ones sort above
    // the rest whatever word the others carry — so "Critical" sits below
    // "Act now" and needs to say why it is not on the same scale.
    renderList([insight('old', 'critical'), insight('new', 'high', SCORED)]);
    const legacy = screen.getByTestId('b-finding-old');
    expect(legacy).toHaveTextContent('Critical *');
    expect(
      legacy.querySelector('[title^="Written by the analysis model before severity"]'),
    ).not.toBeNull();
    // And the graded one carries no marker at all.
    expect(screen.getByTestId('b-finding-new')).not.toHaveTextContent('*');
  });

  it('names the axis the word actually is', () => {
    // A recommendation has no severity word of its own: the pill beside it
    // is the analysis model's own ordering of its output.
    renderList(
      [{ ...insight('r1', 'other'), kind: 'recommendation', priority: 1 }],
      'recommendation',
    );
    expect(
      screen
        .getByTestId('b-finding-r1')
        .querySelector('[title^="Written by the analysis model before priority"]'),
    ).not.toBeNull();
  });

  it('keeps the word on a document graded on confidence alone', () => {
    // An earlier engine version scored that axis and no other. The word is
    // still the only thing saying how big the finding is, so dropping it
    // leaves the row saying less than it did before the scorer existed.
    renderList([insight('i3', 'critical', { confidence_band: 'medium', engine_version: 1 })]);
    const card = screen.getByTestId('b-finding-i3');
    expect(card).toHaveTextContent('Critical');
    expect(card).not.toHaveTextContent('Severity');
  });
});

describe('what a recommendation’s weight sentence may claim', () => {
  it('names the category, and never an area it cannot be sure of', () => {
    // Its band is inherited from the most severe insight it cites, and the
    // area in hand is resolved from whichever citation loaded first — so an
    // area override is reported without naming one. A CATEGORY weight is on
    // the document itself and is named.
    const area = severityChip(SCORED, { inherited: true });
    expect(area?.lines).toContain('Scored with compliance findings counted 2×, which raised its severity.');

    const override = severityChip(
      { ...SCORED, weight_source: { kind: 'area_override' } },
      { inherited: true },
    );
    expect(override?.lines.some((l) => l.includes('this analysis area'))).toBe(true);
    expect(override?.lines.some((l) => l.includes('customer retention'))).toBe(false);
  });
});
