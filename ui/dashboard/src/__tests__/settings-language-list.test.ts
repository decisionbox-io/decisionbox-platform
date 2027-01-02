import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The enterprise overlay REPLACES the community project-settings page, so a
// fix to that page never reaches the shipped enterprise dashboard. This
// overlay was forked while the output-language list still lived inline, and
// carried a stale copy of it — two lists again, with nothing failing.
//
// A grep, because that is the only thing that catches a copy coming back.
describe('the project settings overlay', () => {
  const page = readFileSync(
    resolve(__dirname, '../app/projects/[id]/settings/page.tsx'),
    'utf8',
  );

  it('reads the shared output-language list rather than its own', () => {
    expect(page).toContain("from '@/lib/languages'");
    expect(page).not.toContain('OUTPUT_LANGUAGE_OPTIONS');
    expect(page).not.toMatch(/value: 'Turkish'/);
  });

  it('keeps an off-list language pickable, like the page it overlays', () => {
    expect(page).toContain('languageOptionsFor(');
  });
});
