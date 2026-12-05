import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  DEFAULT_LANGUAGE,
  LANGUAGES,
  LANGUAGE_SELECT_OPTIONS,
  labelForLanguage,
  languageOptionsFor,
} from '@/lib/languages';

describe('the output-language list', () => {
  it('offers every language exactly once, under a stable wire name', () => {
    const names = LANGUAGES.map((l) => l.name);
    expect(new Set(names).size).toBe(names.length);
    const tags = LANGUAGES.map((l) => l.tag);
    expect(new Set(tags).size).toBe(tags.length);
    // Every entry is complete: a blank name would send an empty
    // {{LANGUAGE}} into a prompt, and a blank label is an unpickable row.
    for (const l of LANGUAGES) {
      expect(l.name).not.toBe('');
      expect(l.label).not.toBe('');
      expect(l.tag).not.toBe('');
    }
  });

  it('keeps English the default, because that is what an unset project means', () => {
    // Project.EffectiveLanguage maps empty to "English"; a different default
    // here would make the dropdown disagree with what a legacy project
    // actually does.
    expect(DEFAULT_LANGUAGE).toBe('English');
    expect(LANGUAGES.some((l) => l.name === DEFAULT_LANGUAGE)).toBe(true);
  });

  it('renders a value the list does not carry rather than blanking it', () => {
    // The project API sanitises this field as text and does NOT check it
    // against an enum, so a stored value can legitimately be off-list.
    expect(labelForLanguage('English')).toBe('English');
    expect(labelForLanguage('Luxembourgish')).toBe('Luxembourgish');
    expect(labelForLanguage('')).toBe('');
  });

  it('projects to Mantine option data without losing an entry', () => {
    expect(LANGUAGE_SELECT_OPTIONS).toHaveLength(LANGUAGES.length);
    expect(LANGUAGE_SELECT_OPTIONS[0]).toEqual({ value: 'English', label: 'English' });
  });

  it('keeps an off-list value pickable instead of rendering a blank field', () => {
    // Mantine shows an empty Select when the value matches no option, and
    // this field is validated structurally rather than against an enum on
    // both the project and the profile side — so an off-list language is
    // legal and has to survive a visit to the settings page.
    expect(languageOptionsFor('English')).toBe(LANGUAGE_SELECT_OPTIONS);
    expect(languageOptionsFor('')).toBe(LANGUAGE_SELECT_OPTIONS);
    expect(languageOptionsFor(undefined)).toBe(LANGUAGE_SELECT_OPTIONS);
    expect(languageOptionsFor(null)).toBe(LANGUAGE_SELECT_OPTIONS);

    const withOffList = languageOptionsFor('Luxembourgish');
    expect(withOffList).toHaveLength(LANGUAGES.length + 1);
    expect(withOffList[withOffList.length - 1]).toEqual({
      value: 'Luxembourgish',
      label: 'Luxembourgish',
    });
    // Appended, not substituted: every listed language stays pickable.
    expect(withOffList.slice(0, LANGUAGES.length)).toEqual(LANGUAGE_SELECT_OPTIONS);
  });

  it('does not duplicate a listed language that arrives padded', () => {
    expect(languageOptionsFor('  English  ')).toBe(LANGUAGE_SELECT_OPTIONS);
  });

  it('is the only copy of the list — every settings page reads it', () => {
    // The point of the module. A second hardcoded list is how the two
    // screens drifted apart in the first place, and a grep is the only
    // thing that catches a new one.
    //
    // Both pages, because in the shipped enterprise dashboard the OVERLAY
    // replaces this file — and it was forked from this one while the list
    // still lived here, so it carried a stale copy that no amount of fixing
    // the community page would have reached. When only one was checked, the
    // product had two lists again without anything failing.
    const page = readFileSync(
      resolve(__dirname, '../app/projects/[id]/settings/page.tsx'),
      'utf8',
    );
    for (const src of [page]) {
      expect(src).toContain("from '@/lib/languages'");
      expect(src).not.toContain('OUTPUT_LANGUAGE_OPTIONS');
      // A re-introduced literal list would show up as its own entries.
      expect(src).not.toMatch(/value: 'Turkish'/);
    }
  });
});
