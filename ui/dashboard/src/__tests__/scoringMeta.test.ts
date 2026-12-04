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
  driverParts,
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

// driverParts is what SeverityBadge reads: the figure and the baseline marker
// as separate facts. driverSummary used to compose them into one string and
// was left with only test callers once the badge stopped using it -- a
// parallel implementation whose assertions could stay green while the badge
// rendered something else -- so it is gone.
describe('driverParts', () => {
  it('leads with the amount when the document carries one', () => {
    const d = { kind: 'amount', quantified: true,
      amount: { display: '$2.40M', value: 2400000 } } as unknown as SeverityDriver;
    expect(driverParts(d)).toEqual({ figure: '$2.40M', unquantified: false });
  });

  it('falls back to the banding figure when there is no amount', () => {
    const d = { kind: 'share', quantified: true,
      figure: { display: '41.2%', value: 0.412 } } as unknown as SeverityDriver;
    expect(driverParts(d)).toEqual({ figure: '41.2%', unquantified: false });
  });

  it('returns no figure when neither has a rendition', () => {
    expect(driverParts({ kind: 'share', quantified: true } as unknown as SeverityDriver))
      .toEqual({ figure: '', unquantified: false });
    expect(driverParts(undefined)).toEqual({ figure: '', unquantified: false });
  });

  // The marker and the amount are INDEPENDENT: a baseline-banded document can
  // carry a checked amount that did not rank it, and a surface that drops the
  // figure must still be able to show the marker.
  it('marks a baseline driver unquantified, and keeps its amount separate', () => {
    const withAmount = { kind: 'baseline', quantified: false,
      amount: { display: '$2.40M', value: 2400000 } } as unknown as SeverityDriver;
    expect(driverParts(withAmount)).toEqual({ figure: '$2.40M', unquantified: true });

    const bare = { kind: 'baseline', quantified: false } as unknown as SeverityDriver;
    expect(driverParts(bare)).toEqual({ figure: '', unquantified: true });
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
  it('distinguishes trusted from untrusted confidence at every severity', () => {
    expect(priorityWords('high', 'high')).toMatch(/Top of the list: it rates high on severity/);
    expect(priorityWords('high', 'low')).toMatch(/rates high on severity, but its confidence is not one the ranking trusts/);
    expect(priorityWords('medium', 'medium')).toMatch(/rates medium on severity, with confidence the ranking counts as trusted/);
    expect(priorityWords('medium', 'unverifiable')).toMatch(/rates medium on severity, and its confidence is not one the ranking trusts/);
    expect(priorityWords('low', 'high')).toMatch(/rates low on severity, with confidence the ranking counts as trusted/);
    expect(priorityWords('low', 'not_confirmed')).toMatch(/rates low on severity, and its confidence is not one the ranking trusts/);
  });

  // It names the band the matrix USED and certifies nothing about the
  // evidence. The trusted column includes Medium, where a `partial` verdict
  // lands -- including a partial returned precisely BECAUSE a verdict lacked
  // evidence, so "strong enough to act on" told a reader the opposite of what
  // validation found.
  it.each(['high', 'medium'])('does not certify the evidence for %s confidence', (band) => {
    const got = priorityWords('high', band);
    expect(got).toMatch(/confidence the ranking counts as trusted/);
    expect(got).not.toMatch(/strong enough|confirm/i);
  });

  // The band is a RATING and not always a measurement: an unquantified
  // finding on a 0.60 area baseline weighted 2.5x reaches High and Act now
  // with nothing about its impact measured, while its own severity card says
  // "not quantified". So no sentence here describes the impact.
  it.each(['high', 'medium', 'low'])('describes the rating, not the impact, for %s', (band) => {
    for (const conf of ['high', 'low']) {
      expect(priorityWords(band, conf)).toMatch(/rates \w+ on severity/);
      expect(priorityWords(band, conf)).not.toMatch(/the impact is|impact would be/);
    }
  });

  // Never "confirmed", in either direction. The trusted half of the matrix is
  // High AND Medium, and Medium is where an undocked `partial` verdict lands --
  // validation checked only some of that document's claims, so "we confirmed
  // it" would overstate what happened. The untrusted half must not claim a
  // refutation either: only one of its three bands means one.
  it.each(['low', 'unverifiable', 'not_confirmed'])('claims no refutation for %s', (band) => {
    expect(priorityWords('high', band)).not.toMatch(/contradict/i);
    expect(priorityWords('high', band)).toMatch(/not one the ranking trusts/);
  });

  it('says nothing for a severity band this build does not know', () => {
    // Inventing a sentence for a band whose meaning is not known here is the
    // one thing worse than silence; the tier label still renders.
    expect(priorityWords('severe-ish', 'high')).toBe('');
    expect(priorityWords(undefined, 'high')).toBe('');
  });

  // These used to pin the claims themselves -- "the warehouse rows back it
  // up", "the evidence does not back it" -- so the copy was wrong AND held in
  // place by a test. A gloss is read as a tier badge's tooltip and as a
  // priority card's fallback sentence, and the tier cannot evidence either
  // claim: the trusted column is High AND Medium confidence, and Medium is
  // where an undocked `partial` lands, including one returned because the
  // verdict was malformed and no row was read at all.
  it('names the bands the matrix used, and certifies nothing', () => {
    for (const tier of ['critical', 'investigate', 'high', 'low']) {
      const gloss = priorityMeta(tier).gloss;
      expect(gloss).toMatch(/rates (high|medium|low) on severity/i);
      // No claim about what validation established, and no claim about a size
      // nothing measured.
      expect(gloss).not.toMatch(/warehouse|rows back|checked|confirmed|evidence does not back/i);
      expect(gloss).not.toMatch(/^Severe\b|^Small\b|\bMaterial\b/);
    }
    // And the two halves of the matrix still read differently, so the gloss
    // says which column the tier came from.
    expect(priorityMeta('critical').gloss).toMatch(/counts as trusted/);
    expect(priorityMeta('investigate').gloss).toMatch(/not one the ranking trusts/);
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
    // No denominator for a share: the driver is whichever checked percentage
    // was largest by ABSOLUTE value, which can be a period-on-period change,
    // and "−34% of what we examined" would invent a cohort.
    expect(severityWords(driver({}))).toBe(
      'Driven by 34.00%, re-checked against your warehouse rows.');
    expect(severityWords(driver({
      kind: 'amount',
      figure: { figure_id: 'f2', display: '₺2.40M', value: 2400000, unit: 'currency', currency: '₺', verdict: 'holds' },
    }))).toBe('Driven by ₺2.40M at stake, re-checked against your warehouse rows.');
    expect(severityWords(driver({ kind: 'baseline', quantified: false, figure: undefined })))
      .toMatch(/No checked figure here qualified to set severity/);
  });

  // Not "nothing could be measured": a CHECKED count of four million produces
  // exactly this driver, because a count is neither a currency nor a
  // percentage and so sets no severity. The finding can carry verified
  // figures; none of them qualified.
  it('does not claim a baseline finding was unmeasurable', () => {
    const words = severityWords(driver({ kind: 'baseline', quantified: false, figure: undefined }));
    expect(words).not.toMatch(/could be measured|unmeasur/i);
    expect(words).toMatch(/qualified to set severity/);
  });

  // A baseline-banded document can carry a CHECKED amount: with no amount
  // thresholds configured, money ranks nothing, so a finding whose only figure
  // is money falls back to the baseline. "Nothing could be measured" there
  // contradicts the amount the calculation shows two lines down.
  it('says an amount was checked but could not rank the finding', () => {
    expect(severityWords(driver({
      kind: 'baseline', quantified: false, figure: undefined,
      amount: { figure_id: 'f3', display: '₺2.40M', value: 2400000, unit: 'currency', currency: '₺', verdict: 'holds' },
    }))).toBe('₺2.40M was checked and holds, but nothing available could rank it, so this is ranked on its area\'s baseline.');
  });

  it('says nothing without a driver, or without a figure to name', () => {
    expect(severityWords(undefined)).toBe('');
    expect(severityWords(driver({ figure: undefined }))).toBe('');
  });
});

describe('weightWords', () => {
  it('states a weight as the business fact, humanising the id', () => {
    expect(weightWords(2, { kind: 'category', category: 'support-ticket-driven' }, undefined, 0.25, 0.5))
      .toBe('Scored with support ticket driven findings counted 2×, which raised its severity.');
  });

  // What the weight did to THIS finding, never how it ranks against others.
  // A weight below 1 is legal, so a promise to outrank equally sized findings
  // elsewhere is false at 0.5× -- and the comparison depends on every other
  // finding's weight, which this card cannot see.
  // The direction comes from the STORED numbers, never from the multiplier.
  it('says what the weight did, read from the magnitude and the score', () => {
    expect(weightWords(0.5, { kind: 'category', category: 'engagement' }, undefined, 0.6, 0.3))
      .toBe('Scored with engagement findings counted 0.5×, which lowered its severity.');
    expect(weightWords(3, { kind: 'category', category: 'compliance' }, undefined, 0.25, 0.75))
      .toMatch(/raised its severity/);
    for (const w of [0.5, 2, 3]) {
      expect(weightWords(w, { kind: 'category', category: 'compliance' }, undefined, 0.6, 0.3))
        .not.toMatch(/ranks above/);
    }
  });

  // A weight above 1 does not necessarily raise anything: magnitude 1.00 at 2x
  // is still 1.00, because the clamp holds it there -- and the calculation
  // right below says so. Claiming a rise the arithmetic contradicts is the one
  // thing this card must not do.
  it('claims no direction when the score did not move', () => {
    expect(weightWords(2, { kind: 'category', category: 'compliance' }, undefined, 1, 1))
      .toBe('Scored with compliance findings counted 2×.');
    // Nor when the move vanishes into the two decimals both are shown at.
    // The engine stores both rounded to 2dp, so this is a guard against a
    // future caller handing over unrounded values rather than a case the
    // current data produces.
    expect(weightWords(1.01, { kind: 'category', category: 'compliance' }, undefined, 0.5, 0.502))
      .toBe('Scored with compliance findings counted 1.01×.');
  });

  // A legal weight of 0.01 on a magnitude of 0.25 scores 0.00, and Go omits a
  // zero float -- so the score arrives ABSENT, not unscored. The caller reads
  // it as zero on a document that has a severity band, and the sentence has to
  // report the drop the calculation prints as 0.00.
  it('reports a weight that took severity to zero', () => {
    expect(weightWords(0.01, { kind: 'category', category: 'engagement' }, undefined, 0.25, 0))
      .toBe('Scored with engagement findings counted 0.01×, which lowered its severity.');
  });

  it('claims no direction when the caller has no stored values to read', () => {
    expect(weightWords(2, { kind: 'category', category: 'compliance' }))
      .toBe('Scored with compliance findings counted 2×.');
  });

  // "Scored with", not "this project counts". The weight comes off the
  // document and a stored score keeps the weight its run pinned -- so after an
  // admin drops compliance from 2x to 0.5x, an older finding still carries 2x
  // and a sentence about what the project counts would be false about the
  // project.
  it('describes what was applied to this finding, not current policy', () => {
    for (const w of [0.5, 2, 3]) {
      const got = weightWords(w, { kind: 'category', category: 'compliance' }, undefined, 0.3, 0.6);
      expect(got).toMatch(/^Scored with /);
      expect(got).not.toMatch(/This project counts/);
    }
  });

  it('names the area for an override, and degrades without one', () => {
    expect(weightWords(1.5, { kind: 'area_override' }, 'payment-failure-analysis', 0.4, 0.6))
      .toBe('Scored with payment failure analysis findings counted 1.5×, which raised its severity.');
    expect(weightWords(1.5, { kind: 'area_override' }, undefined, 0.4, 0.6))
      .toBe('Scored with this analysis area findings counted 1.5×, which raised its severity.');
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
  it('says how much to trust the finding, per band', () => {
    expect(confidenceWords('high')).toBe('The evidence behind this is strong.');
    expect(confidenceWords('medium')).toBe('The evidence behind this is mixed.');
    expect(confidenceWords('low')).toBe('The evidence behind this is weak.');
    // Not "nothing in the cited evidence could check this": the verifier also
    // returns `unverifiable` when its own output enumerates no claims, which
    // establishes nothing about the evidence.
    expect(confidenceWords('unverifiable')).toMatch(/could not reach a conclusion/);
    expect(confidenceWords('unverifiable')).not.toMatch(/evidence|cited/i);
  });

  // Not even "checked against your warehouse rows", which is what the issue's
  // own suggested copy said. A `partial` verdict can come back for a malformed
  // verdict with NO row read at all, and an undocked partial scores 55% --
  // Medium. The three scored bands therefore claim nothing about a check
  // having happened.
  it.each(['high', 'medium', 'low'])('does not claim a row check happened for %s', (band) => {
    expect(confidenceWords(band)).not.toMatch(/checked|rows|re-ran/i);
  });

  // Each sentence is about the BAND and says nothing about what the checks
  // found, because the band does not carry it: a High score survives a refuted
  // figure (85% in the shipped v2 parity case), a Medium is reachable from a
  // confirmed verdict that took evidence-quality deductions, and a Low from a
  // partial verdict docked twice with nothing refuted. The stored verdict and
  // each deduction's own label say what happened, inside the calculation.
  it.each(['high', 'medium', 'low', 'unverifiable'])('claims nothing about the checks for %s', (band) => {
    const w = confidenceWords(band);
    expect(w).not.toMatch(/most of them|all of them|\d+ of|held up|agreed|contradict/i);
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

  // One sentence per kind, each describing what that deduction is ABOUT. A
  // shared sentence was wrong for three of these in turn, so each case is
  // pinned with the reason.
  it.each([
    // A refuted figure need NOT be one the finding quotes: the scoring phase
    // passes every figure verdict whole, deliberately. "The figures it cites"
    // cast doubt on numbers the reader can see when the failure was elsewhere.
    ['refuted_arithmetic', 'A figure behind it did not reproduce when it was re-checked.'],
    // This one IS counted off the prose that ships, so it alone earns "refers".
    ['unresolved_figure', 'It carries a figure reference that could not be resolved.'],
    // Charged from a source's own quality caveats, which a step reports
    // whether or not validation ran -- so it says nothing about a check.
    ['degraded_evidence', 'A source reported that the rows behind it are not a clean answer to the question asked.'],
    // A read going past the retained rows. A validator can hit this and still
    // finish through another query; the engine pairs the flag with a CONFIRMED
    // verdict in its own test, so the sentence ends at the sample limit.
    ['sample_ended_early', 'Reading went past the end of the rows kept from that step.'],
    ['refuted_quantifier', 'A claim it makes about rank, count or trend does not hold over the rows it cites.'],
  ])('describes %s as what it is about', (code, sentence) => {
    expect(dockWords([dock(code)])).toEqual([sentence]);
  });

  it('reserves the reader-visible phrasing for the deduction counted off the prose', () => {
    // A refuted figure need not be in what the reader sees; an unresolved
    // reference is, by construction.
    expect(dockWords([dock('refuted_arithmetic')])[0]).not.toMatch(/cites|carries/);
    expect(dockWords([dock('unresolved_figure')])[0]).toMatch(/carries a figure reference/);
  });

  // It means a PLACEHOLDER survived into the published text, not that the
  // number was missing: the count picks up `{{revenue-total}}` even when a
  // figure was declared under that id, because the renderer rejects hyphens in
  // figure ids. "Never supplied" gave the reader the wrong reason.
  it('does not claim an unresolved reference had no number', () => {
    expect(dockWords([dock('unresolved_figure')])[0]).not.toMatch(/never supplied|was absent|missing/i);
  });

  it.each(['degraded_evidence', 'sample_ended_early', 'refuted_quantifier', 'refuted_arithmetic'])(
    'does not claim a check happened or failed for %s', (code) => {
      expect(dockWords([dock(code)])[0]).not.toMatch(/\bcheck was|\bthe check\b|could not be finished/i);
    },
  );

  // No count, ever: the engine charges ONE deduction per kind however many
  // figures or references were affected, so a number here would be invented.
  it('carries no count', () => {
    for (const code of ['refuted_arithmetic', 'unresolved_figure', 'degraded_evidence']) {
      expect(dockWords([dock(code)])[0]).not.toMatch(/\d/);
    }
  });

  it('says one line per kind, in the engine\'s dock order, with no repeats', () => {
    const got = dockWords([
      dock('sample_ended_early'), dock('degraded_evidence'), dock('degraded_evidence'),
      dock('refuted_quantifier'), dock('refuted_arithmetic'),
    ]);
    expect(got).toHaveLength(4);
    expect(got[0]).toMatch(/^A figure behind it/);
    expect(got[1]).toMatch(/^A claim it makes/);
  });

  it('falls back to the engine label for a code this build does not know', () => {
    expect(dockWords([dock('some_newer_dock')])).toEqual(['LABEL-some_newer_dock']);
  });

  it('says nothing for a document that took no deductions', () => {
    expect(dockWords([])).toEqual([]);
    expect(dockWords(undefined)).toEqual([]);
  });
});
