/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { SeverityCell } from '@/components/scoring/SeverityCell';
import { PriorityCell } from '@/components/scoring/PriorityCell';
import { ScoringBreakdown } from '@/components/scoring/ScoringBreakdown';
import { TierTally, countTiers } from '@/components/scoring/TierTally';
import { resetScoringEnginesCache } from '@/components/scoring/useScoringEngines';
import { severityBandOrder } from '@/components/scoring/severityMeta';
import { priorityTierOrder } from '@/components/scoring/priorityMeta';
import type { Scoring, ScoringEngines } from '@/lib/api';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { getScoringEngines: jest.fn() },
}));

// The shipped calibration, including the empty amount bands. The empty array
// is load-bearing in these tests for the same reason it is on the wire: it is
// what explains a share-banded magnitude beside a grounded amount.
const engines: ScoringEngines = {
  current_version: 1,
  engines: [{
    version: 1,
    confidence: {
      bases: { confirmed: 0.95, supported: 0.8, partial: 0.55, rejected: 0.05, unverifiable: 0.2 },
      default: 0.25,
      cutoffs: { high: 0.75, medium: 0.4 },
      floor: 0.05,
      docks: [],
    },
    severity: {
      amount_bands: [],
      share_bands: [{ at: 20, band: 'high' }, { at: 5, band: 'medium' }],
      magnitudes: { high: 1, medium: 0.6, low: 0.25 },
      baseline: 0.6,
      cutoffs: { high: 0.66, medium: 0.33 },
      default_weight: 1,
    },
    priority: {
      tiers: [
        { tier: 'critical', weight: 3, priority: 1 },
        { tier: 'investigate', weight: 2, priority: 2 },
        { tier: 'high', weight: 1, priority: 3 },
        { tier: 'low', weight: 0, priority: 4 },
      ],
      trusted_confidence_bands: ['high', 'medium'],
      matrix: [
        { severity: 'high', confidence: 'trusted', tier: 'critical' },
        { severity: 'high', confidence: 'untrusted', tier: 'investigate' },
        { severity: 'medium', confidence: 'trusted', tier: 'high' },
        { severity: 'medium', confidence: 'untrusted', tier: 'low' },
        { severity: 'low', confidence: 'trusted', tier: 'low' },
        { severity: 'low', confidence: 'untrusted', tier: 'low' },
      ],
      severity_coeff: 0.15,
      confidence_coeff: 0.05,
    },
  }],
};

function wrap(ui: React.ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

// shareBanded is the usual shape the engine writes with the shipped
// calibration: the magnitude came from a checked share, and a checked amount
// in the home currency is carried alongside as the money at stake.
function shareBanded(partial: Partial<Scoring> = {}): Scoring {
  return {
    confidence_band: 'high',
    confidence_base: 0.95,
    confidence_score: 0.95,
    confidence_reason: 'Warehouse rows matched every claim exactly.',
    magnitude_score: 1,
    severity_band: 'high',
    severity_score: 1,
    severity_reason: 'High — banded on 34.00%, with ₺2.40M at stake. Both checked against warehouse rows.',
    severity_driver: {
      kind: 'share',
      quantified: true,
      figure: { figure_id: 'f1', display: '34.00%', value: 34, unit: 'percent', verdict: 'holds' },
      amount: { figure_id: 'f3', display: '₺2.40M', value: 2400000, unit: 'currency', currency: '₺', verdict: 'holds' },
    },
    area_weight: 1,
    weight_source: { kind: 'default' },
    priority_tier: 'critical',
    priority_score: 3.1975,
    engine_version: 1,
    ...partial,
  };
}

function notQuantified(partial: Partial<Scoring> = {}): Scoring {
  return shareBanded({
    magnitude_score: 0.6,
    severity_band: 'medium',
    severity_score: 0.6,
    severity_reason: 'Medium — not quantified: this finding states no checked figure to measure it by, '
      + 'so the area baseline applies.',
    severity_driver: { kind: 'baseline', quantified: false },
    priority_tier: 'high',
    priority_score: 1.1375,
    ...partial,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  resetScoringEnginesCache();
  (api.getScoringEngines as jest.Mock).mockResolvedValue(engines);
});

// --- The band and its driver -----------------------------------------------

// Every band label in the insights table was being clipped by its column —
// `ACT NOW` rendered into 34px of the 53px it needs, `HIGH SEVERITY` into 35px
// of 80. Mantine's badge label carries `overflow:hidden; text-overflow:
// ellipsis`, so a shrunk badge is a truncated word and the reader cannot tell
// one tier from another without opening the row. These pin the contract that
// stops it; the pixel measurement itself is beyond jsdom.
describe('a band label is not what gives way in a narrow column', () => {
  it('severity', () => {
    wrap(<SeverityCell scoring={shareBanded()} severity="high" />);
    expect(screen.getByTestId('severity-band')).toHaveStyle({ flexShrink: '0', minWidth: 'max-content' });
  });

  it('priority', () => {
    wrap(<PriorityCell scoring={shareBanded()} />);
    expect(screen.getByTestId('priority-tier')).toHaveStyle({ flexShrink: '0', minWidth: 'max-content' });
  });

  it('the legacy severity marker', () => {
    wrap(<SeverityCell scoring={undefined} severity="critical" />);
    expect(screen.getByTestId('severity-legacy')).toHaveStyle({ flexShrink: '0', minWidth: 'max-content' });
  });
});

// A column headed SEVERITY does not need every cell to say "severity" again,
// and the repetition costs the column width the figure underneath could use.
describe('the short label form', () => {
  it('drops the axis word for severity', () => {
    wrap(<SeverityCell scoring={shareBanded()} severity="high" labelForm="short" />);
    expect(screen.getByTestId('severity-band')).toHaveTextContent(/^High$/);
  });

  it('keeps the full label by default, for surfaces with no column header', () => {
    wrap(<SeverityCell scoring={shareBanded()} severity="high" />);
    expect(screen.getByTestId('severity-band')).toHaveTextContent('High severity');
  });
});

describe('SeverityCell', () => {
  it('renders the band with the number beside it', () => {
    wrap(<SeverityCell scoring={shareBanded()} severity="high" />);

    expect(screen.getByTestId('severity-band')).toHaveTextContent('High severity');
    expect(screen.getByTestId('severity-band')).toHaveAttribute('data-band', 'high');
    // The AMOUNT is what a reader is shown, not the share that banded it: the
    // money at stake is the number they care about, and the breakdown is
    // where the distinction lives.
    expect(screen.getByTestId('severity-driver')).toHaveTextContent('₺2.40M');
  });

  it('marks a missing magnitude as not quantified rather than as a low band', () => {
    wrap(<SeverityCell scoring={notQuantified()} severity="medium" />);

    // The band is NOT low. "We could not measure this" is not evidence that
    // the thing is small, and banding it low would hide exactly the finding
    // whose numbers a model failed to declare.
    expect(screen.getByTestId('severity-band')).toHaveTextContent('Medium severity');
    expect(screen.getByTestId('severity-driver')).toHaveTextContent('not quantified');
  });

  it('renders a document written before the derivation as a legacy word', () => {
    // No severity_band — an insight from before severity was derived. Its
    // `critical` is the analysis model's own assessment, and nothing
    // recalculates it.
    wrap(<SeverityCell scoring={undefined} severity="critical" />);

    expect(screen.getByTestId('severity-legacy')).toHaveTextContent('legacy');
    expect(screen.queryByTestId('severity-band')).not.toBeInTheDocument();
    expect(screen.getByText('critical')).toBeInTheDocument();
  });

  it('renders a confidence-only sub-document as legacy too', () => {
    // The trap the SeverityCell branch exists for: a document an earlier
    // engine version scored on the confidence axis alone HAS a scoring block
    // and no severity half. Branching on "is there a scoring block" would
    // label its model-written word as derived.
    const confidenceOnly: Scoring = {
      confidence_band: 'high',
      confidence_score: 0.95,
      engine_version: 1,
    };
    wrap(<SeverityCell scoring={confidenceOnly} severity="critical" />);

    expect(screen.getByTestId('severity-legacy')).toBeInTheDocument();
    expect(screen.queryByTestId('severity-band')).not.toBeInTheDocument();
  });
});

// --- The tier --------------------------------------------------------------

describe('PriorityCell', () => {
  it('renders the tier by what a reader should do about it', () => {
    wrap(<PriorityCell scoring={shareBanded()} />);
    const badge = screen.getByTestId('priority-tier');
    expect(badge).toHaveTextContent('Act now');
    expect(badge).toHaveAttribute('data-tier', 'critical');
  });

  it('renders Investigate for a severe finding nothing could check', () => {
    wrap(<PriorityCell scoring={shareBanded({
      confidence_band: 'unverifiable',
      priority_tier: 'investigate',
    })} />);
    expect(screen.getByTestId('priority-tier')).toHaveTextContent('Investigate');
  });

  it('renders nothing but a dash for a document with no tier', () => {
    // Priority is a rollup of two bands, so a document missing the severity
    // half has no cell to be in. A tier here — "low", say — would claim it
    // had been triaged and found unimportant.
    wrap(<PriorityCell scoring={{ confidence_band: 'high', engine_version: 1 }} />);
    expect(screen.getByTestId('priority-ungraded')).toHaveTextContent('—');
    expect(screen.queryByTestId('priority-tier')).not.toBeInTheDocument();
  });
});

// Every number is behind "Show the calculation" (#527 R2), so a test of the
// arithmetic opens it first and a test of the default card does not.
async function openCalculation() {
  await userEvent.click(await screen.findByTestId('scoring-disclosure'));
}

// --- The breakdown ---------------------------------------------------------

describe('ScoringBreakdown, severity axis', () => {
  it('shows magnitude, the final and the cutoff crossed', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    expect(screen.getByTestId('severity-magnitude')).toHaveTextContent('1.00');
    expect(screen.getByTestId('severity-final')).toHaveTextContent('1.00');
    // A weight of 1 is not a weight: the row is omitted rather than stating
    // a multiplication by one.
    expect(screen.queryByTestId('severity-weight')).not.toBeInTheDocument();

    // The cutoff comes from the engine the document says scored it, as a
    // parenthetical on the score it explains.
    await waitFor(() => {
      expect(screen.getByTestId('severity-cutoff')).toHaveTextContent('at or above 66%');
    });
  });

  it('answers the axis question on the default card, with no engine quantity on it', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="severity" />);

    expect(screen.getByTestId('severity-heading')).toHaveTextContent('Severity: High');
    expect(screen.getByTestId('severity-words'))
      .toHaveTextContent('Driven by 34.00%, re-checked against your warehouse rows.');

    for (const id of ['severity-magnitude', 'severity-final', 'severity-cutoff', 'severity-weight',
      'severity-banded-by', 'severity-amount', 'scoring-engine']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    // And no stray engine arithmetic in the prose either.
    expect(screen.queryByText(/Magnitude|at or above|\(holds\)/)).not.toBeInTheDocument();
    // Nor is the calibration even fetched. Only the derivation's cutoff lines
    // read it and those are the detail card's, so a hover that requested it
    // would be asking the API for something it cannot display.
    expect(api.getScoringEngines).not.toHaveBeenCalled();
  });

  it('shows the checked figure behind the number, with its verdict', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    // The figure that banded it, and the amount, as two separate lines —
    // because with amount bands unconfigured they are two different figures,
    // and conflating them would claim the money set the band.
    expect(screen.getByTestId('severity-banded-by')).toHaveTextContent('34.00% (holds)');
    expect(screen.getByTestId('severity-amount')).toHaveTextContent('₺2.40M (holds)');
  });

  it('explains why a grounded amount did not set the band', async () => {
    // The case a reader would otherwise read as a bug: a finding with a real
    // ₺2.4M banded off a share. An absolute money cutoff is a property of a
    // business, so the engine ships none, and the breakdown has to say so.
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    await waitFor(() => {
      expect(screen.getByTestId('severity-no-amount-bands'))
        .toHaveTextContent(/no amount thresholds are configured/i);
    });
  });

  it('names the area baseline when nothing could be measured', async () => {
    wrap(<ScoringBreakdown scoring={notQuantified()} axis="all" />);

    // On the default card: no checked figure QUALIFIED, which is not the same
    // as nothing having been checked -- a verified count produces this very
    // driver, because a count sets no severity.
    expect(screen.getByTestId('severity-words'))
      .toHaveTextContent('No checked figure here qualified to set severity');

    await openCalculation();
    expect(screen.getByText(/area baseline — not quantified/i)).toBeInTheDocument();
    expect(screen.queryByTestId('severity-banded-by')).not.toBeInTheDocument();
  });

  it('omits the cutoff rather than faking it for an unknown engine version', async () => {
    // A document scored by a newer agent than this API. Everything a reader
    // needs is on the document; only the cutoff line is not, so that line
    // goes and nothing else does.
    wrap(<ScoringBreakdown scoring={shareBanded({ engine_version: 99 })} axis="all" />);
    await openCalculation();

    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
    expect(screen.queryByTestId('severity-cutoff')).not.toBeInTheDocument();
    expect(screen.getByTestId('severity-final')).toHaveTextContent('1.00');
  });

  it('survives a calibration it cannot fetch', async () => {
    (api.getScoringEngines as jest.Mock).mockRejectedValue(new Error('offline'));
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
    expect(screen.getByTestId('severity-magnitude')).toHaveTextContent('1.00');
    expect(screen.queryByTestId('severity-cutoff')).not.toBeInTheDocument();
  });

  // The weight as the business fact, on the default card, and as the
  // arithmetic inside the calculation. Both, because the sentence is what a
  // reader acts on and the row is what reconciles.
  it('states a category weight as a business fact, and as arithmetic inside', async () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ area_weight: 2, weight_source: { kind: 'category', category: 'support-ticket-driven' } })}
      axis="all"
    />);

    // The fixture's magnitude is 1.00 and its score is clamped to 1.00, so the
    // weight moved nothing and the sentence claims no direction -- which is
    // what the calculation below it shows.
    expect(screen.getByTestId('severity-weight-words')).toHaveTextContent(
      'Scored with support ticket driven findings counted 2×.',
    );
    // The multiplier form is not on the default card.
    expect(screen.queryByText(/× 2 weight/)).not.toBeInTheDocument();

    await openCalculation();
    expect(screen.getByText('× 2 (support-ticket-driven)')).toBeInTheDocument();
    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
  });

  // The clamp, which the old card hid: a magnitude of 1.00 at ×2 is 2.00 and
  // the score is held to 1.00. Showing the 1.00 alone left the arithmetic not
  // adding up for the one reader who went looking for it.
  it('renders the clamp as the pre-clamp product and the cap', async () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ area_weight: 2, severity_score: 1, weight_source: { kind: 'category', category: 'compliance' } })}
      axis="all"
    />);
    await openCalculation();

    expect(screen.getByText('× 2 (compliance)')).toBeInTheDocument();
    expect(screen.getByTestId('severity-weight')).toHaveTextContent('= 2.00');
    expect(screen.getByTestId('severity-cap')).toHaveTextContent('capped at 1.00');
    expect(screen.getByTestId('severity-final')).toHaveTextContent('1.00');
    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
  });

  // Uncapped, the product is not restated: the score row IS the product, and
  // a second rendering of it is a second chance to disagree.
  it('states no cap when the product was not clamped', async () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ magnitude_score: 0.25, area_weight: 2, severity_score: 0.5,
        severity_band: 'medium', weight_source: { kind: 'category', category: 'compliance' } })}
      axis="all"
    />);
    await openCalculation();

    expect(screen.queryByTestId('severity-cap')).not.toBeInTheDocument();
    expect(screen.getByTestId('severity-magnitude')).toHaveTextContent('0.25');
    expect(screen.getByTestId('severity-final')).toHaveTextContent('0.50');
    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
  });

  // An area override says the AREA was weighted, not the category, and the
  // stored block names no area -- so the caller passes one, and the sentence
  // degrades rather than inventing a name when it does not.
  it('names the area for an override, and says "this analysis area" without one', () => {
    const scoring = shareBanded({ area_weight: 1.5, weight_source: { kind: 'area_override' } });
    const { unmount } = wrap(<ScoringBreakdown scoring={scoring} axis="severity" analysisArea="payment-failure-analysis" />);
    expect(screen.getByTestId('severity-weight-words'))
      .toHaveTextContent('Scored with payment failure analysis findings counted 1.5×');
    unmount();

    wrap(<ScoringBreakdown scoring={scoring} axis="severity" />);
    expect(screen.getByTestId('severity-weight-words'))
      .toHaveTextContent('Scored with this analysis area findings counted 1.5×');
  });
});

describe('ScoringBreakdown, priority axis', () => {
  it('answers the axis question, and keeps the matrix cell inside the calculation', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);

    expect(screen.getByTestId('priority-heading')).toHaveTextContent('Priority: Act now');
    expect(screen.getByTestId('priority-words'))
      .toHaveTextContent('Top of the list: it rates high on severity, with confidence the ranking counts as trusted.');
    expect(screen.queryByTestId('priority-cell')).not.toBeInTheDocument();

    await openCalculation();
    expect(screen.getByTestId('priority-cell'))
      .toHaveTextContent('high severity × evidence that held up');
  });

  // One tier, several cells: `investigate` holds a severe finding nothing
  // could check AND one the warehouse contradicted. The sentence is keyed on
  // the two bands for exactly that reason.
  it('says the evidence is not strong enough yet, for the untrusted column', () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ confidence_band: 'unverifiable', priority_tier: 'investigate' })}
      axis="priority"
    />);
    expect(screen.getByTestId('priority-words'))
      .toHaveTextContent('It rates high on severity, but its confidence is not one the ranking trusts');
  });

  it.each([
    ['medium', 'high', 'It rates medium on severity, with confidence the ranking counts as trusted.'],
    ['medium', 'low', 'It rates medium on severity, and its confidence is not one the ranking trusts.'],
    ['low', 'medium', 'It rates low on severity, with confidence the ranking counts as trusted.'],
    ['low', 'not_confirmed', 'It rates low on severity, and its confidence is not one the ranking trusts.'],
  ])('covers the %s severity / %s confidence cell', (severity, confidence, sentence) => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({
        severity_band: severity as SeverityBand,
        confidence_band: confidence as ConfidenceBand,
        priority_tier: 'high',
      })}
      axis="priority"
    />);
    expect(screen.getByTestId('priority-words')).toHaveTextContent(sentence);
  });

  it('renders all three axes on a detail page, under ONE disclosure', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);

    // Three headings and three sentences, and one control for the lot --
    // asserted by COUNT, because "a disclosure renders" would pass with three.
    for (const id of ['priority-heading', 'severity-heading', 'confidence-heading']) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    expect(screen.getAllByTestId('scoring-disclosure')).toHaveLength(1);
    expect(screen.getByText('How this was scored')).toBeInTheDocument();

    await openCalculation();
    expect(screen.getByTestId('severity-final')).toBeInTheDocument();
    expect(screen.getByTestId('scoring-final')).toBeInTheDocument();
    expect(screen.getByTestId('priority-cell')).toBeInTheDocument();
    expect(screen.getByTestId('scoring-engine')).toHaveTextContent('v1');
  });

  // The condition the two shapes differ on, asserted in BOTH directions: a
  // test that only checked the detail page would pass with it inverted.
  //
  // The arithmetic is the detail page's alone (#621). A hover card cannot host
  // the control that opens it -- it is dismissed by pointer-out and
  // repositions as the content grows -- so the hover is the sentences and
  // nothing else.
  it('the detail card carries the calculation, the engine reasons and the version; a hover carries none of them', async () => {
    const scoring = shareBanded({
      severity_reason: 'SEVERITY-REASON-FROM-THE-ENGINE',
      confidence_reason: 'CONFIDENCE-REASON-FROM-THE-ENGINE',
    });

    const { unmount } = wrap(<ScoringBreakdown scoring={scoring} axis="all" />);
    await openCalculation();
    expect(screen.getByTestId('severity-reason')).toHaveTextContent('SEVERITY-REASON-FROM-THE-ENGINE');
    expect(screen.getByTestId('confidence-reason')).toHaveTextContent('CONFIDENCE-REASON-FROM-THE-ENGINE');
    expect(screen.getByTestId('scoring-engine')).toBeInTheDocument();
    expect(screen.getByTestId('severity-magnitude')).toBeInTheDocument();
    unmount();

    wrap(<ScoringBreakdown scoring={scoring} axis="severity" />);
    // No control to open, and nothing it would have opened.
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByTestId('severity-magnitude')).not.toBeInTheDocument();
    expect(screen.queryByTestId('severity-reason')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scoring-engine')).not.toBeInTheDocument();
    // The SENTENCE is there, so the absences are a choice rather than a card
    // that rendered nothing.
    expect(screen.getByTestId('severity-heading')).toBeInTheDocument();
    expect(screen.getByTestId('severity-words')).toBeInTheDocument();
  });

  it('skips the severity and priority sections on a confidence-only document', async () => {
    wrap(<ScoringBreakdown
      scoring={{ confidence_band: 'high', confidence_base: 0.95, confidence_score: 0.95, engine_version: 1 }}
      axis="all"
    />);

    expect(screen.getByTestId('confidence-heading')).toBeInTheDocument();
    expect(screen.queryByTestId('severity-heading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('priority-heading')).not.toBeInTheDocument();

    await openCalculation();
    expect(screen.getByTestId('scoring-final')).toBeInTheDocument();
    expect(screen.queryByTestId('severity-final')).not.toBeInTheDocument();
    expect(screen.queryByTestId('priority-cell')).not.toBeInTheDocument();
  });
});

// --- The hover, which is how a list row reaches a breakdown ----------------

describe('the badges open their own axis', () => {
  // The badge path is the one #621 was opened about: the hover target has
  // never been focusable, so a control reachable only from here is reachable
  // only by pointer. The hover answers the axis; the numbers are the detail
  // page's.
  it('answers the severity axis from the badge, and offers no calculation there', async () => {
    const user = userEvent.setup();
    wrap(<SeverityCell scoring={shareBanded()} severity="high" />);

    await user.hover(screen.getByTestId('severity-band'));
    // The hover's own heading, which is what tells a reader WHICH High this
    // is -- the card no longer leads with "How this was scored".
    await waitFor(() => {
      expect(screen.getByTestId('severity-heading')).toHaveTextContent('Severity: High');
    });
    expect(screen.queryByText('How this was scored')).not.toBeInTheDocument();
    expect(screen.getByTestId('severity-words')).toBeInTheDocument();
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByTestId('severity-magnitude')).not.toBeInTheDocument();
  });

  // The badge's hover is pointer-only and always has been (#621). What has to
  // stay true is that the keyboard path EXISTS: the detail-page shape renders
  // the same component inline, where its disclosure is an ordinary focusable
  // button carrying more than the hover does.
  // A recommendation does not measure its own severity: it takes the highest
  // of the insights it cites. Without saying so, the card describes another
  // document's driver and weight as if they were this one's -- and can report
  // "no checked figure qualified" on a recommendation that cites a percentage.
  it('says a recommendation inherited its severity, and an insight does not', () => {
    const { unmount } = wrap(<ScoringBreakdown scoring={shareBanded()} axis="severity" inherited />);
    expect(screen.getByTestId('severity-inherited'))
      .toHaveTextContent('Taken from the most severe insight this cites, not measured here');
    // The driver sentence is still there, now attributed.
    expect(screen.getByTestId('severity-words')).toHaveTextContent('Driven by 34.00%');
    unmount();

    wrap(<ScoringBreakdown scoring={shareBanded()} axis="severity" />);
    expect(screen.queryByTestId('severity-inherited')).not.toBeInTheDocument();
  });

  it('reaches the calculation by keyboard where the card is rendered inline', async () => {
    const user = userEvent.setup();
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);

    const control = screen.getByTestId('scoring-disclosure');
    await user.tab();
    expect(control).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('severity-magnitude')).toBeInTheDocument();
    expect(screen.getByTestId('scoring-engine')).toBeInTheDocument();
  });

  it('answers the priority axis from the badge, and offers no calculation there', async () => {
    const user = userEvent.setup();
    wrap(<PriorityCell scoring={shareBanded()} />);

    await user.hover(screen.getByTestId('priority-tier'));
    await waitFor(() => {
      expect(screen.getByTestId('priority-heading')).toHaveTextContent('Priority: Act now');
    });
    expect(screen.getByTestId('priority-words')).toBeInTheDocument();
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByTestId('priority-cell')).not.toBeInTheDocument();
  });
});

// --- The per-run tally -----------------------------------------------------

describe('TierTally', () => {
  const insight = (tier?: string, confidence?: string) => ({
    evidence_scoring: tier || confidence
      ? ({
        priority_tier: tier as never,
        confidence_band: confidence as never,
        engine_version: 1,
      } as Scoring)
      : undefined,
  });

  it('counts the four tiers plus the unverifiable band', () => {
    const counts = countTiers([
      insight('critical', 'high'),
      insight('critical', 'medium'),
      insight('investigate', 'unverifiable'),
      insight('high', 'high'),
      insight('low', 'low'),
    ]);

    expect(counts.tiers).toEqual([
      { tier: 'critical', count: 2 },
      { tier: 'investigate', count: 1 },
      { tier: 'high', count: 1 },
      { tier: 'low', count: 1 },
    ]);
    // Beside the tiers rather than inside them: a tier says what to do, this
    // says how much of the run nothing could check.
    expect(counts.unverifiable).toBe(1);
    expect(counts.ungraded).toBe(0);
  });

  it('reports legacy insights as ungraded rather than folding them into a tier', () => {
    // The run header is a statement about this run. Mapping an old severity
    // word onto a tier the document was never triaged by would overstate what
    // is known about it.
    const counts = countTiers([insight('critical', 'high'), insight(), insight()]);
    expect(counts.ungraded).toBe(2);
    expect(counts.tiers.find(t => t.tier === 'critical')?.count).toBe(1);
  });

  it('renders the tally with a zero column kept rather than dropped', () => {
    wrap(<TierTally insights={[insight('critical', 'high')]} />);

    expect(screen.getByTestId('tier-tally')).toBeInTheDocument();
    expect(screen.getByTestId('tier-tally-critical')).toHaveTextContent('1 Act now');
    // Zero is information, and a tally whose columns come and go cannot be
    // compared between two runs at a glance.
    expect(screen.getByTestId('tier-tally-low')).toHaveTextContent('0 Low');
  });

  // THE invariant: every row lands in exactly one bucket.
  //
  // A row with a tier this build does not know -- a document scored by a newer
  // engine -- used to land in none. Not `ungraded`, because it has a tier; not
  // displayed, because its tier is absent from TIER_ORDER. The tally counted
  // fewer rows than the table showed, and no test noticed because each bucket
  // was only ever checked on its own.
  it.each([
    ['nothing scored', [insight(), insight()]],
    ['a tier from a newer engine', [insight('critical', 'high'), insight('cataclysmic'), insight()]],
    ['a mix of every shape', [
      insight('critical', 'high'), insight('low', 'medium'), insight('from-the-future'),
      insight(), insight(undefined, 'unverifiable'),
    ]],
  ])('accounts for every row: %s', (_name, rows) => {
    const c = countTiers(rows);
    const tallied = c.tiers.reduce((n, t) => n + t.count, 0) + c.unrecognised + c.ungraded;
    expect(tallied).toBe(rows.length);
  });

  it('drops the tier badges when nothing is graded, and keeps the count', () => {
    // A row of zeroes would say less than nothing, so the tiers go. The
    // ungraded count is then the WHOLE story and has to stay: on the project
    // list, which spans a project's history, a filter can leave a full table
    // of documents that predate the scorer.
    wrap(<TierTally insights={[insight(), insight()]} />);
    expect(screen.getByTestId('tier-tally-ungraded')).toHaveTextContent('2 not graded');
    for (const tier of ['critical', 'investigate', 'high', 'low']) {
      expect(screen.queryByTestId(`tier-tally-${tier}`)).not.toBeInTheDocument();
    }
  });

  it('renders nothing at all when there is nothing to count', () => {
    wrap(<TierTally insights={[]} />);
    expect(screen.queryByTestId('tier-tally')).not.toBeInTheDocument();
  });

  // The three groups are independent. Dropping the tier badges when nothing is
  // graded must not take the unverifiable count with them: those rows are
  // still on screen, and "nothing could check these" is the one thing a
  // reader of an ungraded list most needs.
  it('keeps the unverifiable count when no row has a tier', () => {
    const unverifiable = insight();
    unverifiable.evidence_scoring = { confidence_band: 'unverifiable' } as never;
    wrap(<TierTally insights={[unverifiable, insight()]} />);

    expect(screen.getByTestId('tier-tally-unverifiable')).toHaveTextContent('1 unverifiable');
    expect(screen.getByTestId('tier-tally-ungraded')).toHaveTextContent('2 not graded');
    for (const tier of ['critical', 'investigate', 'high', 'low']) {
      expect(screen.queryByTestId(`tier-tally-${tier}`)).not.toBeInTheDocument();
    }
  });
});

// --- The orderings the lists sort by ---------------------------------------

describe('client-side ordering', () => {
  it('ranks the tiers critical > investigate > high > low, and an ungraded document last', () => {
    const order = ['critical', 'investigate', 'high', 'low'].map(priorityTierOrder);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(priorityTierOrder(undefined)).toBeGreaterThan(priorityTierOrder('low'));
    // A tier from a newer engine sorts with the ungraded rather than at the
    // top: this build cannot know where it belongs.
    expect(priorityTierOrder('something_newer')).toBeGreaterThan(priorityTierOrder('low'));
  });

  it('ties a legacy critical severity with a derived high', () => {
    // The same tie the ledger's own rank makes, and for the same reason: a new
    // finding must not sort below an old one that used the older word for the
    // same thing.
    expect(severityBandOrder('critical')).toBe(severityBandOrder('high'));
    expect(severityBandOrder('high')).toBeLessThan(severityBandOrder('medium'));
    expect(severityBandOrder('medium')).toBeLessThan(severityBandOrder('low'));
    expect(severityBandOrder(undefined)).toBeGreaterThan(severityBandOrder('low'));
  });
});

// --- The one row shape that could read as a different claim ---------------

describe('a baseline band with a real amount beside it', () => {
  // Reachable with the shipped calibration: a checked amount in the home
  // currency, on a document with no percentage figure and no amount
  // thresholds configured. The amount is real and worth showing, but it did
  // not rank the finding — and a bare "₺2.40M" in the driver slot would read
  // as though it had.
  const baselineWithAmount = (): Scoring => shareBanded({
    magnitude_score: 0.6,
    severity_band: 'medium',
    severity_score: 0.6,
    severity_reason: 'Medium — not quantified, so the area baseline applies. ₺2.40M is at '
      + 'stake but no amount bands are configured to rank it.',
    severity_driver: {
      kind: 'baseline',
      quantified: false,
      amount: {
        figure_id: 'f3', display: '₺2.40M', value: 2400000,
        unit: 'currency', currency: '₺', verdict: 'holds',
      },
    },
    priority_tier: 'high',
  });

  it('says both the amount and that it did not rank the finding', () => {
    wrap(<SeverityCell scoring={baselineWithAmount()} severity="medium" />);
    const driver = screen.getByTestId('severity-driver');
    expect(driver).toHaveTextContent('₺2.40M');
    expect(driver).toHaveTextContent('not quantified');
  });

  // The default card has to agree with the calculation under it. Saying
  // "nothing could be measured" above an "Amount at stake ₺2.40M (holds)" row
  // is the card contradicting itself, which is the one thing it must never do.
  it('says the amount was checked but could not rank the finding', () => {
    wrap(<ScoringBreakdown scoring={baselineWithAmount()} axis="severity" />);
    const words = screen.getByTestId('severity-words');
    expect(words).toHaveTextContent('₺2.40M was checked and holds, but nothing available could rank it');
    expect(words).not.toHaveTextContent('No checked figure here qualified');
  });

  it('shows the amount in the breakdown and names no banding figure', async () => {
    wrap(<ScoringBreakdown scoring={baselineWithAmount()} axis="all" />);
    await openCalculation();

    expect(screen.getByText(/area baseline — not quantified/i)).toBeInTheDocument();
    expect(screen.queryByTestId('severity-banded-by')).not.toBeInTheDocument();
    expect(screen.getByTestId('severity-amount')).toHaveTextContent('₺2.40M (holds)');
    await waitFor(() => {
      expect(screen.getByTestId('severity-no-amount-bands')).toBeInTheDocument();
    });
  });
});

// --- Copy that was saying something the document did not ------------------

describe('the priority sentence follows what the evidence actually did', () => {
  // The three untrusted confidence bands reach the Investigate tier for three
  // different reasons, and only one of them is "nobody looked". Calling a
  // finding the warehouse CONTRADICTED an unchecked one, or an unchecked one
  // contradicted, is the mistake this copy has to avoid in both directions.
  //
  // One sentence covers all three now, and that is why: it says the impact was
  // not CONFIRMED, which is true of every one of them, and claims nothing
  // about which way the evidence went. The old wording was keyed on the band
  // and needed a per-band specialisation to stop asserting a refutation that
  // had not happened.
  it.each([
    // A partial verdict docked below the cutoff by source-quality caveats:
    // 0.55 − 0.10 − 0.10 = 0.35, under the 0.40 medium cutoff. Nothing here
    // was refuted at all.
    ['low', [
      { code: 'degraded_evidence', label: 'A source reported the rows behind this are not a faithful answer to the query', amount: 0.1 },
      { code: 'degraded_evidence', label: 'A source reported the rows behind this are not a faithful answer to the query', amount: 0.1 },
    ]],
    ['unverifiable', undefined],
    ['not_confirmed', undefined],
  ])('claims no refutation for the %s band', async (band, docks) => {
    const user = userEvent.setup();
    wrap(<PriorityCell scoring={shareBanded({
      confidence_band: band as ConfidenceBand,
      priority_tier: 'investigate',
      confidence_base: 0.55,
      confidence_score: 0.35,
      confidence_docks: docks as Scoring['confidence_docks'],
    })} />);

    await user.hover(screen.getByTestId('priority-tier'));
    await waitFor(() => {
      expect(screen.getByTestId('priority-words'))
        .toHaveTextContent('It rates high on severity, but its confidence is not one the ranking trusts');
    });
    // Specifically does NOT assert a refutation, for any of the three.
    expect(screen.queryByText(/contradict/i)).not.toBeInTheDocument();
  });

  // The confidence card is where what the check actually found is said, and
  // it says a different thing per band -- which is the half the priority
  // sentence deliberately does not carry.
  it.each([
    ['low', 'The evidence behind this is weak.'],
    ['unverifiable', 'Validation could not reach a conclusion about this finding'],
  ])('the confidence card distinguishes the %s band', (band, sentence) => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ confidence_band: band as ConfidenceBand })}
      axis="all"
    />);
    expect(screen.getByTestId('confidence-words')).toHaveTextContent(sentence);
  });

  // `not_confirmed` gets no sentence of its own on the DETAIL card:
  // NoValidationCard owns that case there, with its "Run validation" action,
  // and a second wording beside it would say the same thing without the one
  // thing a reader can do about it.
  //
  // The two shapes were conflated here: this asserted silence while rendering
  // the HOVER, which has no such card, so the hover showed a heading that
  // repeated the badge and nothing else.
  it('says nothing new on the detail card, where NoValidationCard is', () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ confidence_band: 'not_confirmed' })}
      axis="all"
    />);
    expect(screen.getByTestId('confidence-heading')).toHaveTextContent('Confidence: Not confirmed');
    expect(screen.queryByTestId('confidence-words')).not.toBeInTheDocument();
  });

  it('still says something on a hover, which has no card to defer to', () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({ confidence_band: 'not_confirmed' })}
      axis="confidence"
    />);
    expect(screen.getByTestId('confidence-heading')).toHaveTextContent('Confidence: Not confirmed');
    expect(screen.getByTestId('confidence-words')).toHaveTextContent(/does not count this finding as checked/i);
  });
});


describe('the amount explanation matches the band it explains', () => {
  // `kind !== 'amount'` also matches `baseline`, so a baseline-banded document
  // was told its band came from the share — contradicting the "not quantified"
  // line directly above it.
  it('names the share only when the share banded it', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();
    await waitFor(() => {
      expect(screen.getByTestId('severity-no-amount-bands'))
        .toHaveTextContent(/the band comes from the share/i);
    });
  });

  it('says nothing could rank the amount when the baseline applied', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded({
      severity_driver: {
        kind: 'baseline',
        quantified: false,
        amount: { figure_id: 'f3', display: '₺2.40M', value: 2400000, unit: 'currency', currency: '₺', verdict: 'holds' },
      },
    })} axis="all" />);
    await openCalculation();

    await waitFor(() => {
      const note = screen.getByTestId('severity-no-amount-bands');
      expect(note).toHaveTextContent(/nothing could rank the amount/i);
      expect(note).not.toHaveTextContent(/the band comes from the share/i);
    });
  });
});

// --- An API older than the agent ------------------------------------------

describe('a confidence-only calibration response', () => {
  // The sharpest consequence of this build keeping engine version 1: an API
  // from before the severity axis shipped serves version 1 with a
  // `confidence` object and nothing else, and version 1 is what this build's
  // own documents carry — so the lookup by version MATCHES it and hands back
  // an engine with no severity calibration at all.
  //
  // Missing calibration has to cost the lines that depend on it and nothing
  // else. It used to throw, which took the whole detail-page breakdown with
  // it.
  const confidenceOnly = {
    current_version: 1,
    engines: [{
      version: 1,
      confidence: {
        bases: { confirmed: 0.95 },
        default: 0.25,
        cutoffs: { high: 0.75, medium: 0.4 },
        floor: 0.05,
        docks: [],
      },
    }],
  } as unknown as ScoringEngines;

  beforeEach(() => {
    (api.getScoringEngines as jest.Mock).mockResolvedValue(confidenceOnly);
  });

  it('renders the severity derivation without its cutoff line', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
    // Everything that comes off the document is still there.
    expect(screen.getByTestId('severity-magnitude')).toHaveTextContent('1.00');
    expect(screen.getByTestId('severity-final')).toHaveTextContent('1.00');
    expect(screen.getByTestId('severity-banded-by')).toBeInTheDocument();
    // The two lines that need the calibration are omitted, not faked.
    expect(screen.queryByTestId('severity-cutoff')).not.toBeInTheDocument();
    expect(screen.queryByTestId('severity-no-amount-bands')).not.toBeInTheDocument();
  });

  it('renders all three axes without throwing', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded()} axis="all" />);
    await openCalculation();

    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
    expect(screen.getByTestId('priority-heading')).toBeInTheDocument();
    expect(screen.getByTestId('severity-final')).toBeInTheDocument();
    expect(screen.getByTestId('scoring-final')).toBeInTheDocument();
    // The confidence cutoff still renders: that half of the calibration IS
    // present, which is the whole point of degrading per section.
    expect(screen.getByTestId('scoring-cutoff')).toBeInTheDocument();
  });
});

// --- A band this build has no cutoff line for -------------------------------

describe('a severity band the dashboard does not recognise', () => {
  beforeEach(() => {
    (api.getScoringEngines as jest.Mock).mockResolvedValue(engines);
  });

  // A document scored by a newer calibration. Everything stored on the
  // document still renders; the one line that needs a cutoff for THIS band
  // is omitted rather than guessed at. Naming a boundary the score was never
  // measured against is the failure here, not a missing line.
  it('renders the derivation without inventing a cutoff', async () => {
    wrap(<ScoringBreakdown scoring={shareBanded({ severity_band: 'severe-ish' })} axis="all" />);
    // The default card has no sentence for a band it does not know either: it
    // falls back to the band's own "scored by a newer version" gloss rather
    // than describing a meaning it cannot be sure of.
    expect(screen.getByTestId('severity-words'))
      .toHaveTextContent('Driven by 34.00%, re-checked against your warehouse rows.');
    await openCalculation();

    await waitFor(() => expect(api.getScoringEngines).toHaveBeenCalled());
    expect(screen.getByTestId('severity-magnitude')).toHaveTextContent('1.00');
    expect(screen.getByTestId('severity-final')).toHaveTextContent('1.00');
    expect(screen.getByTestId('severity-banded-by')).toBeInTheDocument();
    expect(screen.queryByTestId('severity-cutoff')).not.toBeInTheDocument();
  });

  // The low arm of the cutoff line, which the other fixtures never reach:
  // a low band is described by the cutoff it fell BELOW, not one it cleared.
  it('describes a low band by the cutoff it fell below', async () => {
    wrap(<ScoringBreakdown
      scoring={shareBanded({
        severity_band: 'low',
        severity_score: 0.25,
        magnitude_score: 0.25,
        priority_tier: 'low',
        priority_score: 0.0875,
      })}
      axis="all"
    />);
    await openCalculation();

    // findBy, not getBy after waiting on the fetch: the calibration arrives in
    // a state update after the promise resolves, so asserting a line's
    // PRESENCE has to wait for the element, not for the call.
    expect(await screen.findByTestId('severity-cutoff')).toHaveTextContent('below 33%');
  });
});// The figure and the "not quantified" marker are independent facts, and a
// dense list suppresses only the first. Every existing test either used a
// share driver or left showDriver on, so all of them passed when
// `showDriver={false}` hid the marker too -- which is how a baseline-banded
// finding came to look identical to one derived from re-checked figures.
describe('a dense list drops the figure and keeps the baseline marker', () => {
  it('shows "not quantified" and hides the amount', () => {
    const scoring = shareBanded({
      severity_driver: {
        kind: 'baseline', quantified: false,
        amount: { display: '$2.40M', value: 2400000 },
      },
    });
    wrap(<SeverityCell scoring={scoring} severity="high" showDriver={false} />);

    const driver = screen.getByTestId('severity-driver');
    expect(driver).toHaveTextContent('not quantified');
    // The amount is the part the dense list is removing; the marker is not.
    expect(driver).not.toHaveTextContent('$2.40M');
  });

  // The marker has its own gate, used on exactly one surface: the insight
  // page's header, a row of badges where a second line under one of them makes
  // that item taller than its neighbours -- and where the Assessment panel
  // below states it anyway. The default stays ON, because everywhere else a
  // band from an area baseline must not look like a measured one.
  it('suppresses the marker only where a surface asks', () => {
    const scoring = shareBanded({
      severity_driver: {
        kind: 'baseline', quantified: false,
        amount: { display: '$2.40M', value: 2400000 },
      },
    });
    const { unmount } = wrap(
      <SeverityCell scoring={scoring} severity="high" showDriver={false} showBaselineMarker={false} />,
    );
    expect(screen.queryByTestId('severity-driver')).not.toBeInTheDocument();
    unmount();

    // Default: still there, which is what keeps the lists honest.
    wrap(<SeverityCell scoring={scoring} severity="high" showDriver={false} />);
    expect(screen.getByTestId('severity-driver')).toHaveTextContent('not quantified');
  });

  it('shows both where there is room', () => {
    const scoring = shareBanded({
      severity_driver: {
        kind: 'baseline', quantified: false,
        amount: { display: '$2.40M', value: 2400000 },
      },
    });
    wrap(<SeverityCell scoring={scoring} severity="high" />);
    expect(screen.getByTestId('severity-driver')).toHaveTextContent('$2.40M · not quantified');
  });
});


