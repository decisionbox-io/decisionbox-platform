/**
 * @jest-environment node
 */
import { confidenceMeta, confidenceWords, CONFIDENCE_BANDS } from '@/components/scoring/confidenceMeta';
import { severityMeta, SEVERITY_BANDS } from '@/components/scoring/severityMeta';
import { priorityMeta, PRIORITY_TIERS } from '@/components/scoring/priorityMeta';

// A GLOSS is read from a band or tier ALONE. It is the tooltip on a badge and
// the fallback sentence on a scoring card, and neither has the document's
// driver or verdict in hand -- so a gloss cannot say that anything was
// checked, re-checked, confirmed or measured, and cannot assert a size.
//
// This is a guard on the class, not on four sentences. The same defect was
// written three times, in three modules, each beside a carefully audited
// sentence function that does NOT make the claim:
//
//   - priorityMeta: "Severe, and the warehouse rows back it up" sat ten lines
//     above priorityWords, whose own comment says it "names what the matrix
//     USED, and certifies nothing". The trusted column includes Medium, where
//     an undocked `partial` lands -- including one returned because the
//     verdict was malformed and no row was read at all.
//   - confidenceMeta: "Checked against warehouse rows and held up" sat above
//     BAND_SENTENCE, whose comment records that three review rounds
//     established a band cannot carry that claim.
//   - severityMeta: "on the figures the platform re-checked" sat above
//     severityWords, which branches on the driver precisely because a
//     baseline-banded finding has no checked figure behind it.
//
// Each was fixed on its own and the other two were left, because nothing held
// them to one rule. This does.
//
// Sentence FUNCTIONS are deliberately not covered: severityWords has the
// driver and may say "re-checked against your warehouse rows" for a share or
// amount driver, because there it is true.

// Coverage is derived from the META objects the code itself reads, via the
// band lists each module exports -- NOT from a list kept here.
//
// It cannot be a compile-time exhaustiveness check: this repo does not
// typecheck its tests. `tsconfig.json` excludes `**/__tests__/**` and
// `**/*.test.ts*`, and jest transpiles with SWC, which strips types without
// checking them. A `Record<ConfidenceBand, true>` here looks like it forces
// every band to be listed and enforces nothing -- verified by adding a fourth
// severity band to the union, which produced no error at all.
//
// The two bands that MAY speak about checking: saying nothing checked the
// finding is their entire meaning. Neither may claim anything was.
const MAY_MENTION_CHECKING = new Set(['confidence:not_confirmed', 'confidence:unverifiable']);

// Claims about what validation or measurement established.
const CHECK_CLAIMS = /\b(checked|re-checked|rechecked|confirmed|verified|validated|warehouse|rows back|backs it up|proven|held up)\b/i;

// Claims about a size nothing on this axis measured. A severity band is a
// rating: an unquantified finding on a 0.60 area baseline weighted 2.5x
// reaches High without its impact having been measured at all.
const SIZE_CLAIMS = /\b(severe|material|small|large|huge|minor|significant)\b/i;

const CASES: { where: string; gloss: string }[] = [
  ...CONFIDENCE_BANDS.map((b) => ({ where: `confidence:${b}`, gloss: confidenceMeta(b).gloss })),
  ...SEVERITY_BANDS.map((b) => ({ where: `severity:${b}`, gloss: severityMeta(b).gloss })),
  ...PRIORITY_TIERS.map((t) => ({ where: `priority:${t}`, gloss: priorityMeta(t).gloss })),
];

// The lists are the modules' own, so this is a tripwire rather than a spec: it
// fails if a module stops exporting its bands, which would silently empty the
// cases above and make every check below pass over nothing.
describe('the guard covers every band and tier the code knows', () => {
  it('has a case for each, and the lists are not empty', () => {
    expect(CONFIDENCE_BANDS.length).toBeGreaterThan(0);
    expect(SEVERITY_BANDS.length).toBeGreaterThan(0);
    expect(PRIORITY_TIERS.length).toBeGreaterThan(0);
    expect(CASES).toHaveLength(
      CONFIDENCE_BANDS.length + SEVERITY_BANDS.length + PRIORITY_TIERS.length,
    );
  });
});

describe('a scoring gloss claims only what its band or tier can evidence', () => {
  it.each(CASES)('$where has a gloss at all', ({ gloss }) => {
    // Asserted on the gloss itself. A first version matched against
    // `${where}: ${gloss}`, which is non-empty whatever the gloss is.
    expect(gloss).toMatch(/\S/);
  });

  it.each(CASES)('$where claims nothing about what validation established', ({ where, gloss }) => {
    if (MAY_MENTION_CHECKING.has(where)) {
      // These two exist to say that something did NOT happen, so they may use
      // the vocabulary the others may not -- but only in the negative, and
      // only about the process. What they may not do is say what the evidence
      // could or could not support: `unverifiable` is also returned when the
      // verifier's own output enumerates no claims, and `not_confirmed`
      // covers a legacy status this build cannot read, where a verdict WAS
      // recorded.
      expect(gloss).toMatch(/\b(not|no|nothing|cannot|could not)\b/i);
      expect(gloss).not.toMatch(/evidence|cited|rows/i);
      return;
    }
    expect(gloss).not.toMatch(CHECK_CLAIMS);
  });

  it.each(CASES)('$where asserts no size nothing measured', ({ gloss }) => {
    expect(gloss).not.toMatch(SIZE_CLAIMS);
  });
});

// The confidence gloss and the confidence card sentence are ONE string, so
// they cannot drift apart again. They were two, and only the card's was ever
// audited.
describe('a confidence band has one sentence, not two', () => {
  it.each(['high', 'medium', 'low', 'unverifiable'] as const)(
    '%s reads the same on the badge as on the card',
    (band) => {
      expect(confidenceMeta(band).gloss).toBe(confidenceWords(band));
    },
  );
});
