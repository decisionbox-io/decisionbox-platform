/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ConfidenceCell } from '@/components/scoring/ConfidenceCell';
import { ScoringBreakdown } from '@/components/scoring/ScoringBreakdown';
import { resetScoringEnginesCache } from '@/components/scoring/useScoringEngines';
import type { Scoring, ScoringEngines } from '@/lib/api';
import { api } from '@/lib/api';

jest.mock('@/lib/api', () => ({
  api: { getScoringEngines: jest.fn() },
}));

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
    // Carried so the fixture is a whole ScoringEngine rather than the
    // confidence half of one. Nothing in this file reads it; a fixture that
    // does not match its own type is a trap for whoever adds the next case.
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
      matrix: [],
      severity_coeff: 0.15,
      confidence_coeff: 0.05,
    },
  }],
};

function wrap(ui: React.ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

// scored builds a sub-document the way the engine writes one: the amounts
// always sum to exactly the drop the score took.
function scored(partial: Partial<Scoring>): Scoring {
  return {
    confidence_band: 'medium',
    confidence_base: 0.8,
    confidence_score: 0.65,
    confidence_reason: 'Warehouse rows are consistent with the claims that were checked.',
    confidence_docks: [
      { code: 'refuted_arithmetic', label: "A number's own arithmetic does not reproduce it", amount: 0.1 },
      { code: 'unresolved_figure', label: 'The text still carries a reference to a number that was never supplied', amount: 0.05 },
    ],
    engine_version: 1,
    ...partial,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetScoringEnginesCache();
  (api.getScoringEngines as jest.Mock).mockResolvedValue(engines);
});

// The calibration arrives asynchronously and only the cutoff line needs it, so
// a breakdown rendered directly asserts on the document's own numbers before
// the fetch lands. Flushing at the end of such a test keeps that state update
// inside the test rather than after it.
async function flushCalibration() {
  await waitFor(() => {
    expect(api.getScoringEngines).toHaveBeenCalled();
  });
}

// Every number is behind "Show the calculation" now (#527 R2): the default
// card is an answer, and the derivation is one click in. A test that asserts
// on the arithmetic opens it first; one that asserts the default card is quiet
// does not.
async function openCalculation(within?: HTMLElement) {
  const control = within
    ? await waitFor(() => within.querySelector('[data-testid="scoring-disclosure"]') as HTMLElement)
    : await screen.findByTestId('scoring-disclosure');
  await userEvent.click(control);
}

describe('the confidence band', () => {
  it.each([
    ['high', 'High confidence'],
    ['medium', 'Medium confidence'],
    ['low', 'Low confidence'],
    ['not_confirmed', 'Not confirmed'],
    ['unverifiable', 'Unverifiable'],
  ])('renders %s as %s', (band, label) => {
    wrap(
      <ConfidenceCell
        scoring={scored({ confidence_band: band as Scoring['confidence_band'], confidence_reason: 'REASON-FROM-THE-ENGINE' })}
        confidence={0.65}
      />,
    );
    expect(screen.getByTestId('confidence-band')).toHaveTextContent(label);
    // The badge states the band and nothing else. The reason belongs to the
    // breakdown, which the badge opens and the detail page renders in full:
    // printed beside the badge as well it was the same sentence twice on one
    // screen, three times counting the hover.
    expect(screen.queryByTestId('confidence-reason')).not.toBeInTheDocument();
  });

  it('renders unverifiable as its own state rather than as low confidence', () => {
    wrap(<ConfidenceCell scoring={scored({ confidence_band: 'unverifiable', confidence_score: 0.2 })} confidence={0.2} />);
    const badge = screen.getByTestId('confidence-band');
    expect(badge).toHaveTextContent('Unverifiable');
    expect(badge).not.toHaveTextContent(/Low/);
    expect(badge).toHaveAttribute('data-band', 'unverifiable');
  });

  it('renders a band this build does not know without inventing a label for it', () => {
    wrap(<ConfidenceCell scoring={scored({ confidence_band: 'calibrated_by_vibes' as Scoring['confidence_band'] })} confidence={0.5} />);
    expect(screen.getByTestId('confidence-band')).toHaveTextContent('Unknown');
  });
});

describe('the short label form', () => {
  it('drops the axis word for a degree', () => {
    wrap(<ConfidenceCell scoring={{ confidence_band: 'high', confidence_score: 0.95, engine_version: 1 }} confidence={0.95} labelForm="short" />);
    expect(screen.getByTestId('confidence-band')).toHaveTextContent(/^High$/);
  });

  // "Not confirmed" and "Unverifiable" are states, not degrees: there is no
  // axis word to drop, and shortening them would change what they say.
  it.each([
    ['not_confirmed', 'Not confirmed'],
    ['unverifiable', 'Unverifiable'],
  ])('leaves %s alone', (band, text) => {
    wrap(<ConfidenceCell scoring={{ confidence_band: band, confidence_score: 0.2, engine_version: 1 }} confidence={0.2} labelForm="short" />);
    expect(screen.getByTestId('confidence-band')).toHaveTextContent(text);
  });
});

describe('a legacy document', () => {
  it('shows its stored number marked legacy, not a band', () => {
    wrap(<ConfidenceCell scoring={undefined} confidence={0.93} />);
    expect(screen.getByTestId('confidence-legacy')).toHaveTextContent('legacy');
    expect(screen.queryByTestId('confidence-band')).not.toBeInTheDocument();
    // And the stored number itself, unchanged — no document is rewritten.
    expect(screen.getByText('93%')).toBeInTheDocument();
  });

  // The marker is the SECOND chip in its cell, so it was the one that lost:
  // measured in the insights table, its label was rendered into 0px of the
  // 12px it needs — an empty grey oval beside the number, with the hover card
  // as the only way to learn what it meant. jsdom cannot measure that, so
  // what is pinned here is the contract that prevents it.
  it('does not let the marker be squeezed away', () => {
    wrap(<ConfidenceCell scoring={undefined} confidence={0.93} />);
    expect(screen.getByTestId('confidence-legacy')).toHaveStyle({ flexShrink: '0', minWidth: 'max-content' });
  });

  it('keeps the band label whole as well', () => {
    wrap(<ConfidenceCell scoring={{ confidence_band: 'high', confidence_score: 0.95, engine_version: 1 }} confidence={0.95} />);
    expect(screen.getByTestId('confidence-band')).toHaveStyle({ flexShrink: '0', minWidth: 'max-content' });
  });
});

describe('the "How this was scored" breakdown', () => {
  // The engine's own reason is rendered verbatim -- the dashboard holds no
  // second wording for it -- inside the disclosure, and on the DETAIL shape
  // only. A hover is opened by someone deciding whether to care, and the
  // engine's sentence is written for someone reading the arithmetic.
  it('states the reason verbatim on the detail card, inside the calculation', async () => {
    wrap(<ScoringBreakdown scoring={scored({ confidence_band: 'high', confidence_reason: 'REASON-FROM-THE-ENGINE' })} axis="all" />);
    expect(screen.queryByText('REASON-FROM-THE-ENGINE')).not.toBeInTheDocument();
    await openCalculation();
    expect(screen.getByText('REASON-FROM-THE-ENGINE')).toBeInTheDocument();
    await flushCalibration();
  });

  // A hover offers no calculation AT ALL (#621), not a calculation with the
  // reason withheld. The control that used to open one cannot live in a hover
  // card: the card is dismissed by pointer-out and repositions as its content
  // grows, so expanding the derivation moved the card out from under the
  // pointer and discarded the state.
  it('offers no calculation at all on a hover -- no control, no arithmetic, no reason', async () => {
    wrap(<ScoringBreakdown scoring={scored({ confidence_reason: 'REASON-FROM-THE-ENGINE' })} axis="confidence" />);
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByText('REASON-FROM-THE-ENGINE')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scoring-engine')).not.toBeInTheDocument();
    for (const id of ['scoring-base', 'scoring-final', 'scoring-cutoff']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    // The sentences ARE there, which is what makes the absences a choice
    // rather than a card that failed to render.
    expect(screen.getByTestId('confidence-heading')).toBeInTheDocument();
    expect(screen.getByTestId('confidence-words')).toBeInTheDocument();
  });

  it('answers the axis question on the default card, with no engine quantity on it', async () => {
    wrap(<ScoringBreakdown scoring={scored({ confidence_band: 'medium' })} axis="confidence" />);
    expect(screen.getByTestId('confidence-heading')).toHaveTextContent('Confidence: Medium');
    expect(screen.getByTestId('confidence-words'))
      .toHaveTextContent('The evidence behind this is mixed.');
    // Two deductions, two sentences, each about what IT is -- a refuted
    // figure need not be one the finding quotes, an unresolved reference is
    // counted off the prose that ships, and neither carries a count.
    expect(screen.getByTestId('confidence-dock-words-0'))
      .toHaveTextContent('A figure behind it did not reproduce when it was re-checked.');
    expect(screen.getByTestId('confidence-dock-words-1'))
      .toHaveTextContent('It carries a figure reference that could not be resolved.');

    for (const id of ['scoring-base', 'scoring-final', 'scoring-cutoff', 'scoring-engine']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    // And no way in: the arithmetic is the detail page's (#621).
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
  });

  it('shows base, every dock with its amount, the final and the cutoff crossed', async () => {
    wrap(<ScoringBreakdown scoring={scored({})} axis="all" />);
    await openCalculation();

    expect(screen.getByTestId('scoring-base')).toHaveTextContent('80%');
    expect(screen.getByTestId('scoring-dock-refuted_arithmetic')).toHaveTextContent('−10');
    expect(screen.getByTestId('scoring-dock-unresolved_figure')).toHaveTextContent('−5');
    expect(screen.getByTestId('scoring-final')).toHaveTextContent('65%');

    // Each dock's own label, rendered verbatim rather than re-worded here.
    expect(screen.getByText("A number's own arithmetic does not reproduce it")).toBeInTheDocument();

    // The cutoff line needs the engine, so it arrives after the fetch.
    await waitFor(() => {
      expect(screen.getByTestId('scoring-cutoff')).toHaveTextContent('40%');
    });
    expect(screen.getByTestId('scoring-cutoff')).toHaveTextContent(/Medium/);
  });

  it('adds up: base minus every displayed dock equals the displayed final', async () => {
    const scoring = scored({});
    wrap(<ScoringBreakdown scoring={scoring} axis="all" />);
    await openCalculation();

    const pct = (id: string) => Number(screen.getByTestId(id).textContent!.replace('%', ''));
    const dockPoints = (scoring.confidence_docks ?? []).reduce((sum, d) => {
      const shown = screen.getByTestId(`scoring-dock-${d.code}`).textContent!;
      return sum + Number(shown.replace('−', ''));
    }, 0);

    expect(pct('scoring-base') - dockPoints).toBe(pct('scoring-final'));
    await flushCalibration();
  });

  it.each(['not_confirmed', 'unverifiable'])(
    'says a %s band came from the verdict rather than leaving the cutoff line blank',
    async (band) => {
      wrap(<ScoringBreakdown scoring={scored({
        confidence_band: band as Scoring['confidence_band'],
        confidence_base: 0.25, confidence_score: 0.25, confidence_docks: undefined,
      })} axis="all" />);
      await openCalculation();
      // Present without waiting for the calibration: a terminal band's line
      // needs no cutoff from the API.
      expect(screen.getByTestId('scoring-cutoff')).toHaveTextContent(/validation verdict/);
      expect(screen.getByTestId('scoring-cutoff')).not.toHaveTextContent('%');
      await flushCalibration();
    },
  );

  it('omits only the cutoff line when the engine that scored the document is unknown to this API', async () => {
    // A document scored by a newer agent than the API serving the page.
    wrap(<ScoringBreakdown scoring={scored({ engine_version: 7 })} axis="all" />);
    await openCalculation();

    await waitFor(() => {
      expect(api.getScoringEngines).toHaveBeenCalled();
    });
    expect(screen.getByTestId('scoring-base')).toHaveTextContent('80%');
    expect(screen.getByTestId('scoring-final')).toHaveTextContent('65%');
    expect(screen.getByTestId('scoring-dock-refuted_arithmetic')).toBeInTheDocument();
    expect(screen.getByTestId('scoring-engine')).toHaveTextContent('v7');
    expect(screen.queryByTestId('scoring-cutoff')).not.toBeInTheDocument();
  });

  it('omits only the cutoff line when the calibration cannot be fetched at all', async () => {
    (api.getScoringEngines as jest.Mock).mockRejectedValue(new Error('older API'));
    wrap(<ScoringBreakdown scoring={scored({})} axis="all" />);
    await openCalculation();

    await waitFor(() => {
      expect(api.getScoringEngines).toHaveBeenCalled();
    });
    expect(screen.getByTestId('scoring-final')).toHaveTextContent('65%');
    expect(screen.queryByTestId('scoring-cutoff')).not.toBeInTheDocument();
  });

  it('shows no deductions for a document that took none', async () => {
    wrap(<ScoringBreakdown scoring={scored({
      confidence_band: 'high', confidence_base: 0.95, confidence_score: 0.95, confidence_docks: undefined,
    })} axis="all" />);
    await openCalculation();
    expect(screen.getByTestId('scoring-base')).toHaveTextContent('95%');
    expect(screen.getByTestId('scoring-final')).toHaveTextContent('95%');
    expect(screen.queryByTestId(/^scoring-dock-/)).not.toBeInTheDocument();
    await flushCalibration();
  });

  it('fetches the calibration once however many badges are on the page', async () => {
    wrap(
      <>
        <ScoringBreakdown scoring={scored({})} axis="all" />
        <ScoringBreakdown scoring={scored({})} axis="all" />
        <ScoringBreakdown scoring={scored({})} axis="all" />
      </>,
    );
    for (const control of screen.getAllByTestId('scoring-disclosure')) {
      await userEvent.click(control);
    }
    await waitFor(() => {
      expect(screen.getAllByTestId('scoring-cutoff').length).toBe(3);
    });
    expect(api.getScoringEngines).toHaveBeenCalledTimes(1);
  });

  // The badge path, which is the one #621 was opened about: its target has
  // never been focusable, so anything reachable only from here is reachable
  // only by pointer. Answering the axis is fine; hosting a control is not.
  it('opens from the band itself, and offers no control a keyboard could not reach', async () => {
    wrap(<ConfidenceCell scoring={scored({})} confidence={0.65} />);
    await userEvent.hover(screen.getByTestId('confidence-band'));
    expect(await screen.findByTestId('confidence-heading')).toHaveTextContent('Confidence: Medium');
    expect(screen.getByTestId('confidence-words')).toBeInTheDocument();
    expect(screen.queryByTestId('scoring-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scoring-final')).not.toBeInTheDocument();
  });
});
