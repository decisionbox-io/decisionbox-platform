/**
 * @jest-environment node
 */
import { confidenceMeta } from '@/components/scoring/confidenceMeta';
import { severityMeta } from '@/components/scoring/severityMeta';
import { priorityMeta, TIER_ORDER } from '@/components/scoring/priorityMeta';

// A GLOSS is read from a band or tier ALONE. It is the tooltip on a badge and
// the fallback sentence on a scoring card, and neither has the document's
// driver or verdict in hand -- so a gloss cannot say that anything was
// checked, re-checked, confirmed or measured, and cannot assert a size.
//
// This is a guard on the class, not on four sentences. The same defect has now
// been written three times in three modules, each time beside a carefully
// audited sentence function that does NOT make the claim:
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
// them to one rule. This does. A new band or tier cannot be added with copy of
// that shape without failing here.
//
// Sentence FUNCTIONS are deliberately not covered: severityWords has the
// driver and may say "re-checked against your warehouse rows" for a share or
// amount driver, because there it is true.

// Claims about what validation or measurement established.
const CHECK_CLAIMS = /\b(checked|re-checked|rechecked|confirmed|verified|validated|warehouse|rows back|backs it up|proven|held up)\b/i;

// Claims about a size nothing on this axis measured. A severity band is a
// rating: an unquantified finding on a 0.60 area baseline weighted 2.5x
// reaches High without its impact having been measured at all.
const SIZE_CLAIMS = /\b(severe|material|small|large|huge|minor|significant)\b/i;

function glosses(): { where: string; gloss: string }[] {
  const out: { where: string; gloss: string }[] = [];
  for (const band of ['high', 'medium', 'low', 'not_confirmed', 'unverifiable']) {
    out.push({ where: `confidence:${band}`, gloss: confidenceMeta(band).gloss });
  }
  for (const band of ['high', 'medium', 'low']) {
    out.push({ where: `severity:${band}`, gloss: severityMeta(band).gloss });
  }
  for (const tier of TIER_ORDER) {
    out.push({ where: `priority:${tier}`, gloss: priorityMeta(tier).gloss });
  }
  return out;
}

describe('a scoring gloss claims only what its band or tier can evidence', () => {
  it('covers every band and tier, so a new one cannot slip past', () => {
    // 5 confidence + 3 severity + 4 priority.
    expect(glosses()).toHaveLength(12);
    for (const { where, gloss } of glosses()) {
      expect(`${where}: ${gloss}`).toMatch(/\S/);
    }
  });

  it.each(glosses())('$where claims nothing about what validation established', ({ where, gloss }) => {
    // `not_confirmed` and `unverifiable` are the two bands that MAY speak
    // about checking, because saying nothing checked the finding is their
    // entire meaning -- and neither claims anything was.
    if (where === 'confidence:not_confirmed' || where === 'confidence:unverifiable') {
      expect(gloss).toMatch(/nothing/i);
      return;
    }
    expect(gloss).not.toMatch(CHECK_CLAIMS);
  });

  it.each(glosses())('$where asserts no size nothing measured', ({ where, gloss }) => {
    expect(gloss).not.toMatch(SIZE_CLAIMS);
  });
});

// The confidence gloss and the confidence card sentence are ONE string, so
// they cannot drift apart again. They were two, and only the card's was
// audited.
describe('a confidence band has one sentence, not two', () => {
  it.each(['high', 'medium', 'low', 'unverifiable'])('%s reads the same on the badge as on the card', (band) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { confidenceWords } = require('@/components/scoring/confidenceMeta');
    expect(confidenceMeta(band).gloss).toBe(confidenceWords(band));
  });
});
