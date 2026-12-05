// The product's output-language list, in one place.
//
// Two screens offer it and they need different wire formats, which is why
// this is a list of records rather than a list of Mantine options:
//
//   - project settings sends the human-readable NAME, because the agent and
//     API splice it directly into prompt text through {{LANGUAGE}}. The
//     `name` strings are therefore a wire contract — renaming one changes
//     what every future run of that project is told to write in.
//   - a person's profile stores the same name as a stated preference.
//
// Neither side is an allow-list: the project API sanitises the value as
// printable text rather than checking it against an enum (handler
// sanitizeLanguage), deliberately, so a customer can ask for a dialect
// nobody pre-listed. This list is what the UI OFFERS, not what is legal.
//
// `tag` is the BCP-47 tag for the same language, kept beside the name so a
// future locale-aware surface has one table to read instead of inventing a
// second mapping.

export interface Language {
  /** Wire value: what the prompt directive is given. */
  name: string;
  /** What a person reads in the dropdown — native first, then English. */
  label: string;
  /** BCP-47 tag for the same language. */
  tag: string;
}

export const LANGUAGES: Language[] = [
  { name: 'English', label: 'English', tag: 'en' },
  { name: 'Turkish', label: 'Türkçe (Turkish)', tag: 'tr' },
  { name: 'German', label: 'Deutsch (German)', tag: 'de' },
  { name: 'Spanish', label: 'Español (Spanish)', tag: 'es' },
  { name: 'French', label: 'Français (French)', tag: 'fr' },
  { name: 'Italian', label: 'Italiano (Italian)', tag: 'it' },
  { name: 'Portuguese', label: 'Português (Portuguese)', tag: 'pt' },
  { name: 'Dutch', label: 'Nederlands (Dutch)', tag: 'nl' },
  { name: 'Polish', label: 'Polski (Polish)', tag: 'pl' },
  { name: 'Russian', label: 'Русский (Russian)', tag: 'ru' },
  { name: 'Arabic', label: 'العربية (Arabic)', tag: 'ar' },
  { name: 'Hebrew', label: 'עברית (Hebrew)', tag: 'he' },
  { name: 'Japanese', label: '日本語 (Japanese)', tag: 'ja' },
  { name: 'Korean', label: '한국어 (Korean)', tag: 'ko' },
  { name: 'Chinese (Simplified)', label: '简体中文 (Chinese — Simplified)', tag: 'zh-Hans' },
  { name: 'Chinese (Traditional)', label: '繁體中文 (Chinese — Traditional)', tag: 'zh-Hant' },
  { name: 'Hindi', label: 'हिन्दी (Hindi)', tag: 'hi' },
  { name: 'Indonesian', label: 'Bahasa Indonesia (Indonesian)', tag: 'id' },
  { name: 'Vietnamese', label: 'Tiếng Việt (Vietnamese)', tag: 'vi' },
  { name: 'Thai', label: 'ไทย (Thai)', tag: 'th' },
];

/** The default every surface falls back to, matching Project.EffectiveLanguage. */
export const DEFAULT_LANGUAGE = 'English';

/** Mantine Select/SegmentedControl data keyed by the prompt wire value. */
export const LANGUAGE_SELECT_OPTIONS: { value: string; label: string }[] =
  LANGUAGES.map((l) => ({ value: l.name, label: l.label }));

/**
 * labelForLanguage renders a stored value for display. A value that is not
 * in the list is returned as it stands rather than hidden: the field accepts
 * names this list does not carry, and showing a blank where somebody typed
 * "Luxembourgish" would read as data loss.
 */
export function labelForLanguage(name: string): string {
  return LANGUAGES.find((l) => l.name === name)?.label ?? name;
}

/**
 * languageOptionsFor is what a Select should be given: the list, plus the
 * current value when the list does not carry it.
 *
 * Mantine renders a value with no matching option as an EMPTY field, and the
 * value here is validated structurally rather than against an enum on both
 * the project and the profile side — so an off-list language is legal, and
 * showing it as blank both hides what is stored and invites the next save to
 * overwrite it with whatever the person picks instead.
 */
export function languageOptionsFor(current?: string | null): { value: string; label: string }[] {
  const v = (current ?? '').trim();
  if (v === '' || LANGUAGES.some((l) => l.name === v)) {
    return LANGUAGE_SELECT_OPTIONS;
  }
  return [...LANGUAGE_SELECT_OPTIONS, { value: v, label: v }];
}
