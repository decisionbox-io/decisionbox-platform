/**
 * The pure copy helpers behind the severity and priority surfaces.
 *
 * Separate from SeverityAndPriority.test.tsx, which drives the rendered
 * components: these are the fallback arms a component test reaches only by
 * accident, and each one answers "what does a reader see when the document
 * does not carry what this function wants". An empty string on screen is the
 * shape all of them exist to avoid.
 */
import {
  driverSummary,
  figureWords,
  humaniseId,
  isLegacySeverityWord,
  notQuantified,
  severityBandOrder,
  severityMeta,
  severityWords,
  weightWords,
} from '@/components/scoring/severityMeta';
import {
  isTrustedConfidence,
  matrixCellWords,
  priorityMeta,
  priorityTierOrder,
  priorityWords,
} from '@/components/scoring/priorityMeta';
import { confidenceMeta, confidenceWords, dockWords } from '@/components/scoring/confidenceMeta';
import type { SeverityDriver } from '@/lib/api';

describe('driverSummary', () => {
  const amount = { figure_id: 'rev', display: '$2.40M', value: 2400000, unit: 'currency', currency: '$', verdict: 'holds' };
  const share = { figure_id: 'pct', display: '41.2%', value: 41.2, unit: 'percent', verdict: 'holds' };

  it('leads with the amount when the document carries one', () => {
    const d = { kind: 'share', quantified: true, figure: share, amount } as unknown as SeverityDriver;
    expect(driverSummary(d)).toBe('$2.40M');
  });

  // The share-banded case with no amount: the row shows the number that
  // actually ranked the finding, which is the only number there is.
  it('falls back to the banding figure when there is no amount', () => {
    const d = { kind: 'share', quantified: true, figure: share } as unknown as SeverityDriver;
    expect(driverSummary(d)).toBe('41.2%');
  });

  // A driver with neither display is a document an older engine wrote, or one
  // whose verdict carried no rendition. An empty string is correct here: the
  // row renders nothing rather than the word "undefined".
  it('returns empty when neither figure has a rendition', () => {
    expect(driverSummary({ kind: 'share', quantified: true } as unknown as SeverityDriver)).toBe('');
    expect(driverSummary(undefined)).toBe('');
  });

  // The baseline cases are the pair that must not read alike: an amount that
  // exists but could not rank the finding, and no figure at all.
  it('marks a baseline driver not quantified, with its amount when it has one', () => {
    const withAmount = { kind: 'baseline', quantified: false, amount } as unknown as SeverityDriver;
    expect(driverSummary(withAmount)).toBe('$2.40M · not quantified');
    const bare = { kind: 'baseline', quantified: false } as unknown as SeverityDriver;
    expect(driverSummary(bare)).toBe('not quantified');
  });
});

describe('notQuantified', () => {
  it('is true only for an explicit false', () => {
    expect(notQuantified({ kind: 'baseline', quantified: false } as unknown as SeverityDriver)).toBe(true);
    expect(notQuantified({ kind: 'share', quantified: true } as unknown as SeverityDriver)).toBe(false);
    // Absent, not false: a document with no driver has not told us it could
    // not be measured, so the marker stays off.
    expect(notQuantified(undefined)).toBe(false);
  });
});

describe('figureWords', () => {
  it('prefers the rendition, falls back to the reference, then to nothing', () => {
    expect(figureWords({ display: '41.2%', verdict: 'holds' } as never)).toBe('41.2% (holds)');
    expect(figureWords({ display: '41.2%' } as never)).toBe('41.2%');
    expect(figureWords({ figure_id: 'pct', verdict: 'fails' } as never)).toBe('figure pct (fails)');
    expect(figureWords({} as never)).toBe('');
    expect(figureWords(undefined)).toBe('');
  });
});

// isLegacySeverityWord gates the legacy badge. `critical` is the single word
// the vocabulary change moved, so nothing else may claim to be legacy -- a
// false positive here renders a current band as an old one.
describe('isLegacySeverityWord', () => {
  it('is true for critical and nothing else', () => {
    expect(isLegacySeverityWord('critical')).toBe(true);
    for (const w of ['high', 'medium', 'low', 'info', '', undefined]) {
      expect(isLegacySeverityWord(w)).toBe(false);
    }
  });
});

describe('the band and tier fallbacks', () => {
  it('severityMeta answers for an absent or unknown band', () => {
    expect(severityMeta(undefined).label).toBe('Unknown severity');
    expect(severityMeta('severe-ish').label).toBe('Unknown severity');
    expect(severityMeta('high').label).toBe('High severity');
    // The gloss says WHY it is unknown, so a reader on an older dashboard is
    // not left thinking the grade is missing.
    expect(severityMeta('severe-ish').gloss).toMatch(/newer version/);
  });

  it('confidenceMeta answers for an absent or unknown band', () => {
    expect(confidenceMeta(undefined).label).toBe('Unknown');
    expect(confidenceMeta('quite-sure').label).toBe('Unknown');
    expect(confidenceMeta(undefined).gloss).toMatch(/newer version/);
  });

  it('priorityMeta answers for an absent or unknown tier', () => {
    expect(priorityMeta(undefined).label).toBe('Unknown');
    expect(priorityMeta('urgent').label).toBe('Unknown');
    expect(priorityMeta('critical').label).toBe('Act now');
  });

  // Sort helpers put anything they do not recognise last rather than first:
  // an unrecognised grade must not outrank a real one.
  it('sorts unknown values last', () => {
    expect(severityBandOrder(undefined)).toBeGreaterThan(severityBandOrder('low'));
    expect(severityBandOrder('severe-ish')).toBeGreaterThan(severityBandOrder('low'));
    expect(priorityTierOrder(undefined)).toBeGreaterThan(priorityTierOrder('low'));
    expect(priorityTierOrder('urgent')).toBeGreaterThan(priorityTierOrder('low'));
    // `critical` ties with `high` so a legacy document does not sort below a
    // new one that uses the newer word for the same thing.
    expect(severityBandOrder('critical')).toBe(severityBandOrder('high'));
  });
});

describe('isTrustedConfidence', () => {
  it('is the two-group collapse, and an absent band is not trusted', () => {
    expect(isTrustedConfidence('high')).toBe(true);
    expect(isTrustedConfidence('medium')).toBe(true);
    for (const b of ['low', 'unverifiable', 'not_confirmed']) {
      expect(isTrustedConfidence(b)).toBe(false);
    }
    // Absent means nothing has checked it, which is the untrusted column --
    // defaulting the other way would promote an ungraded document.
    expect(isTrustedConfidence(undefined)).toBe(false);
  });
});

describe('matrixCellWords', () => {
  it('names both halves of the cell', () => {
    expect(matrixCellWords('high', 'high')).toBe('high severity × evidence that held up');
    expect(matrixCellWords('high', 'unverifiable'))
      .toBe('high severity × evidence that did not hold up, or was never checked');
  });

  // Without a severity band there is no cell, and a half-sentence about
  // confidence alone would describe a grade the document does not have.
  it('says nothing without a severity band', () => {
    expect(matrixCellWords(undefined, 'high')).toBe('');
    expect(matrixCellWords('', 'high')).toBe('');
  });
});

// The priority sentence is keyed on the two bands the matrix reads, which is
// what lets one tier cover several cells without describing the wrong one.
describe('priorityWords', () => {
  it('distinguishes confirmed from unconfirmed at every severity', () => {
    expect(priorityWords('high', 'high')).toMatch(/Top of the list/);
    expect(priorityWords('high', 'low')).toMatch(/would be large, but we could not confirm/);
    expect(priorityWords('medium', 'medium')).toMatch(/moderate and we confirmed/);
    expect(priorityWords('medium', 'unverifiable')).toMatch(/moderate and we could not confirm/);
    expect(priorityWords('low', 'high')).toMatch(/small, and we confirmed/);
    expect(priorityWords('low', 'not_confirmed')).toMatch(/small and we could not confirm/);
  });

  // The three untrusted bands share one sentence on purpose: it says the
  // impact was not CONFIRMED, which is true of all three, rather than
  // asserting a refutation that only one of them means.
  it.each(['low', 'unverifiable', 'not_confirmed'])('claims no refutation for %s', (band) => {
    expect(priorityWords('high', band)).not.toMatch(/contradict/i);
    expect(priorityWords('high', band)).toMatch(/could not confirm/);
  });

  it('says nothing for a severity band this build does not know', () => {
    // Inventing a sentence for a band whose meaning is not known here is the
    // one thing worse than silence; the tier label still renders.
    expect(priorityWords('severe-ish', 'high')).toBe('');
    expect(priorityWords(undefined, 'high')).toBe('');
  });

  it('keeps the tier gloss about the tier alone', () => {
    expect(priorityMeta('critical').gloss).toMatch(/warehouse rows back it up/);
    expect(priorityMeta('investigate').gloss).toMatch(/does not back it/);
  });
});

// --- The copy the default cards state (#527 R2) ---------------------------
//
// Pure functions over what the document stores, so each sentence is checked
// here without a render and the component's own tests are about which SHAPE
// shows what.

describe('severityWords', () => {
  const driver = (over: Partial<SeverityDriver>): SeverityDriver => ({
    kind: 'share', quantified: true,
    figure: { figure_id: 'f1', display: '34.00%', value: 34, unit: 'percent', verdict: 'holds' },
    ...over,
  } as SeverityDriver);

  it('names the share, the amount, or the baseline that stood in for both', () => {
    expect(severityWords(driver({}))).toBe(
      'Driven by 34.00% of what we examined, re-checked against your warehouse rows.');
    expect(severityWords(driver({
      kind: 'amount',
      figure: { figure_id: 'f2', display: '₺2.40M', value: 2400000, unit: 'currency', currency: '₺', verdict: 'holds' },
    }))).toBe('Driven by ₺2.40M at stake, re-checked against your warehouse rows.');
    expect(severityWords(driver({ kind: 'baseline', quantified: false, figure: undefined })))
      .toMatch(/Nothing in this finding could be measured/);
  });

  it('says nothing without a driver, or without a figure to name', () => {
    expect(severityWords(undefined)).toBe('');
    expect(severityWords(driver({ figure: undefined }))).toBe('');
  });
});

describe('weightWords', () => {
  it('states a weight as the business fact, humanising the id', () => {
    expect(weightWords(2, { kind: 'category', category: 'support-ticket-driven' }))
      .toBe('This project counts support ticket driven findings 2× — so it ranks above equally sized findings elsewhere.');
    expect(weightWords(0.5, { kind: 'category', category: 'engagement' }))
      .toMatch(/counts engagement findings 0.5×/);
  });

  it('names the area for an override, and degrades without one', () => {
    expect(weightWords(1.5, { kind: 'area_override' }, 'payment-failure-analysis'))
      .toBe('This project counts payment failure analysis findings 1.5×.');
    expect(weightWords(1.5, { kind: 'area_override' }))
      .toBe('This project counts this analysis area findings 1.5×.');
  });

  it('says nothing when nothing is weighted', () => {
    // A weight of exactly 1 is not a weight. "Counts them 1×" is engine noise
    // dressed as information, and it was on every unweighted finding.
    expect(weightWords(1, { kind: 'default' })).toBe('');
    expect(weightWords(undefined, { kind: 'category', category: 'compliance' })).toBe('');
    // A category source with no category id: nothing to name, so nothing said,
    // rather than "counts  findings 2×".
    expect(weightWords(2, { kind: 'category' })).toBe('');
    expect(weightWords(2, undefined)).toBe('');
  });

  it('humanises both separators and leaves a plain id alone', () => {
    expect(humaniseId('support-ticket-driven')).toBe('support ticket driven');
    expect(humaniseId('data_quality')).toBe('data quality');
    expect(humaniseId('compliance')).toBe('compliance');
  });
});

describe('confidenceWords', () => {
  it('says what the check found, per band', () => {
    expect(confidenceWords('high')).toMatch(/and they agreed/);
    expect(confidenceWords('medium')).toMatch(/most of them agreed/);
    expect(confidenceWords('low')).toMatch(/most of them did not agree/);
    expect(confidenceWords('unverifiable')).toMatch(/could check this finding/);
  });

  it('says nothing for a band that has its own surface, or none this build knows', () => {
    expect(confidenceWords('not_confirmed')).toBe('');
    expect(confidenceWords('calibrated_by_vibes')).toBe('');
    expect(confidenceWords(undefined)).toBe('');
  });
});

// dockWords is where the engine's five deductions become something a reader
// can act on -- and the reason it groups them is that "<n> of the figures it
// cites could not be confirmed" is true of two of them and FALSE of the other
// three. A withheld row sample is not a figure; neither is a refuted claim
// about rank or count.
describe('dockWords', () => {
  const dock = (code: string) => ({ code, label: `LABEL-${code}`, amount: 0.1 });

  it('counts only the figure deductions into the figure sentence', () => {
    expect(dockWords([dock('refuted_arithmetic')]))
      .toEqual(['1 of the figures it cites could not be confirmed.']);
    expect(dockWords([dock('refuted_arithmetic'), dock('unresolved_figure')]))
      .toEqual(['2 of the figures it cites could not be confirmed.']);
  });

  it('describes a row-quality deduction as what it is, and counts no figures', () => {
    const got = dockWords([dock('degraded_evidence')]);
    expect(got).toEqual(['The rows behind it were not a clean answer to the question asked, so the check was weaker than usual.']);
    expect(got.join(' ')).not.toMatch(/figures/);
    expect(dockWords([dock('sample_ended_early')])).toEqual(got);
  });

  it('describes a refuted claim as a claim, which is neither of the other two', () => {
    expect(dockWords([dock('refuted_quantifier')]))
      .toEqual(['A claim it makes about rank, count or trend does not hold over the rows it cites.']);
  });

  it('says one line per kind a document actually carries', () => {
    const got = dockWords([
      dock('refuted_arithmetic'), dock('degraded_evidence'), dock('refuted_quantifier'),
    ]);
    expect(got).toHaveLength(3);
    expect(got[0]).toMatch(/^1 of the figures/);
  });

  // Two caveats of one kind are two docks, and the engine charges them
  // separately -- but they are one row-quality fact, so one sentence.
  it('does not repeat a sentence for two docks of the same kind', () => {
    expect(dockWords([dock('degraded_evidence'), dock('degraded_evidence')])).toHaveLength(1);
  });

  it('falls back to the engine label for a code this build does not know', () => {
    // A newer engine's deduction is not dropped silently, and it is not
    // described by a sentence written for a different one either.
    expect(dockWords([dock('some_newer_dock')])).toEqual(['LABEL-some_newer_dock']);
  });

  it('says nothing for a document that took no deductions', () => {
    expect(dockWords([])).toEqual([]);
    expect(dockWords(undefined)).toEqual([]);
  });
});
