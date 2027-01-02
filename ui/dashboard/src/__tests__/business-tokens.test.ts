/**
 * The business view's palette is the mobile client's palette (#519).
 *
 * `DbxColors` in `decisionbox-chat-app/lib/src/shared/theme/app_colors.dart`
 * is the source of truth, and the expectations below are transcribed from it —
 * both columns, every field. The two are not a shared codebase and they will
 * drift; this is what makes a drift visible here rather than on a customer's
 * screen, and the acceptance criterion the issue states ("colours, type and
 * severity/verdict treatments match DbxColors, in both light and dark") is
 * exactly this assertion.
 *
 * It also guards the boundary: the business tokens must not redefine a `--db-*`
 * token, or the business view would restyle the dashboard it is an option
 * beside.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '..', 'styles', 'business.css'), 'utf8');

/**
 * One palette block, by the selector that opens it.
 *
 * Dark is written TWICE — once for a reader who has chosen nothing (the
 * media query) and once for a reader who asked for it (`data-dbx-theme`) —
 * because CSS cannot share a declaration list between a media query and a
 * selector. The two are compared below, so a hue edited in one is a failing
 * test rather than a colour half the readers never see.
 */
const SELECTOR = {
  light: '.dbx-b {',
  dark: '.dbx-b:not([data-dbx-theme]) {',
  'dark-chosen': ".dbx-b[data-dbx-theme='dark'] {",
} as const;

type Column = keyof typeof SELECTOR;

/**
 * The at-rule a selector sits inside, found by walking back through the
 * braces — so a test can say "this palette is inside that media query"
 * rather than "both strings appear in the file". Comments are stripped
 * first; none of them carries a brace, and this keeps it that way.
 */
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** One at-rule's body, brace-matched forward from its opening. */
function atRule(opening: string): string {
  const at = bare.indexOf(opening);
  expect(at).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = at + opening.length - 1; i < bare.length; i++) {
    if (bare[i] === '{') depth += 1;
    else if (bare[i] === '}') {
      depth -= 1;
      if (depth === 0) return bare.slice(at, i);
    }
  }
  return '';
}

/** The declarations of the rule a selector belongs to, within one scope. */
function ruleFor(scope: string, selector: string): string {
  const at = scope.indexOf(selector);
  if (at < 0) return '';
  const open = scope.indexOf('{', at);
  if (open < 0) return '';
  return scope.slice(open + 1, scope.indexOf('}', open)).trim();
}

function enclosing(selector: string): string {
  const at = bare.indexOf(selector);
  if (at < 0) return '';
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (bare[i] === '}') depth += 1;
    else if (bare[i] === '{') {
      if (depth === 0) return bare.slice(bare.lastIndexOf('}', i) + 1, i).trim();
      depth -= 1;
    }
  }
  return '';
}

function block(which: Column): string {
  const start = css.indexOf(SELECTOR[which]);
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('}', start));
}

function declared(which: Column): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of block(which).split('\n')) {
    const match = line.match(/^\s*(--[a-z0-9-]+):\s*([^;]+);/);
    if (match) out[match[1]] = match[2].trim();
  }
  return out;
}

// The business UI redesign (Can, 21 Dec 2026): a white canvas, a quiet grey
// rail, dark slate text and the #008AD7 brand blue.
const LIGHT: Record<string, string> = {
  '--dbx-bg-page': '#F5F7FA',
  '--dbx-surface': '#FFFFFF',
  '--dbx-surface-muted': '#F6F7F7',
  '--dbx-surface-hover': '#EEF4FB',
  '--dbx-surface-selected': '#D2E8F8',
  // The cloud portal's touches (Can, 22 Dec).
  '--dbx-sidebar-bg': '#F5F7FA',
  '--dbx-icon-accent': '#0079BF',
  '--dbx-tab-active': '#534AB7',
  '--dbx-ink': '#0B1324',
  '--dbx-group-rule': '#BBDDEF',
  '--dbx-text-primary': '#0B1324',
  '--dbx-text-secondary': '#475467',
  '--dbx-text-tertiary': '#6B7689',
  '--dbx-link': '#008AD7',
  '--dbx-accent': '#008AD7',
  '--dbx-accent-text': '#FFFFFF',
  '--dbx-accent-bright': '#4CC3FF',
  '--dbx-accent-soft': '#E6F4FC',
  '--dbx-hero-base': '#0D0F14',
  '--dbx-indigo': '#8B9DFF',
  '--dbx-border-default': '#E4E8EF',
  '--dbx-border-strong': '#D0D6E0',
  '--dbx-positive': '#067647',
  '--dbx-positive-surface': '#DCFAE6',
  '--dbx-caution': '#93370D',
  '--dbx-caution-surface': '#FEF0C7',
  '--dbx-critical': '#B42318',
  '--dbx-critical-surface': '#FEE4E2',
};

// Dark (the redesign's mapping): canvas, rail, selected row, rules, text and
// links, with a light-blue accent that keeps AA contrast and dark text on it.
const DARK: Record<string, string> = {
  '--dbx-bg-page': '#15191D',
  '--dbx-surface': '#1B2025',
  '--dbx-surface-muted': '#1B2025',
  '--dbx-surface-hover': '#22292F',
  '--dbx-surface-selected': '#24435C',
  '--dbx-sidebar-bg': '#1B2025',
  '--dbx-icon-accent': '#4CC3FF',
  '--dbx-tab-active': '#8B9DFF',
  '--dbx-ink': '#F5F7FA',
  '--dbx-group-rule': '#34536B',
  '--dbx-text-primary': '#F3F5F6',
  '--dbx-text-secondary': '#BBC5CE',
  '--dbx-text-tertiary': '#95A2AD',
  '--dbx-link': '#73C9FA',
  '--dbx-accent': '#73C9FA',
  '--dbx-accent-text': '#15191D',
  '--dbx-accent-bright': '#4CC3FF',
  '--dbx-accent-soft': '#38B2F529',
  '--dbx-hero-base': '#0A0C11',
  '--dbx-indigo': '#8B9DFF',
  '--dbx-border-default': '#37424C',
  '--dbx-border-strong': '#46535E',
  '--dbx-positive': '#6CE9A6',
  '--dbx-positive-surface': '#6CE9A61F',
  '--dbx-caution': '#FEC84B',
  '--dbx-caution-surface': '#FEC84B1F',
  '--dbx-critical': '#FDA29B',
  '--dbx-critical-surface': '#FDA29B1F',
};

// severity_style.dart: the high-severity orange, and the website's vivid hues
// for marks that carry no text.
const SEVERITY_LIGHT = { '--dbx-high': '#C4320A', '--dbx-high-surface': '#FFEAD5' };
const SEVERITY_DARK = { '--dbx-high': '#F79009', '--dbx-high-surface': '#F790091F' };
const VIVID = {
  '--dbx-vivid-critical': '#F04438',
  '--dbx-vivid-high': '#FB6514',
  '--dbx-vivid-medium': '#FDB022',
  '--dbx-vivid-low': '#12B76A',
};

// chart_palette.dart: eight hues in a FIXED order, never cycled, each column
// selected for its own surface. The dark slot 1 is NOT the dark accent — at
// its lightness it failed the band, so it is the brand blue snapped to the
// nearest passing step.
const CHART_LIGHT = ['#008AD7', '#EB6834', '#1BAF7A', '#EDA100', '#E87BA4', '#008300', '#6250D6', '#E34948'];
const CHART_DARK = ['#1B9FE0', '#D95926', '#199E70', '#C98500', '#D55181', '#0CA30C', '#9085E9', '#E66767'];

describe('the business tokens are DbxColors', () => {
  const light = declared('light');
  const dark = declared('dark');

  it.each(Object.entries(LIGHT))('light %s is %s', (token, value) => {
    expect(light[token]).toBe(value);
  });

  it.each(Object.entries(DARK))('dark %s is %s', (token, value) => {
    expect(dark[token]).toBe(value);
  });

  it('declares every DbxColors field in BOTH columns', () => {
    // A token with no dark value renders a light colour on a dark surface.
    for (const token of Object.keys(LIGHT)) {
      expect(dark[token]).toBeDefined();
    }
  });

  it('carries the severity scale, including its light/dark split', () => {
    for (const [token, value] of Object.entries(SEVERITY_LIGHT)) expect(light[token]).toBe(value);
    for (const [token, value] of Object.entries(SEVERITY_DARK)) expect(dark[token]).toBe(value);
    // The vivid hues carry no text, so they are the same in both themes.
    for (const [token, value] of Object.entries(VIVID)) expect(light[token]).toBe(value);
  });

  it('carries the chart palette, in order, for each surface', () => {
    CHART_LIGHT.forEach((hue, i) => expect(light[`--dbx-chart-${i + 1}`]).toBe(hue));
    CHART_DARK.forEach((hue, i) => expect(dark[`--dbx-chart-${i + 1}`]).toBe(hue));
  });

  it('carries the redesign’s radii and layout numbers', () => {
    // The portal's corners (Can, 22 Dec): 10px controls, 14px panels, and the
    // chat bar a pill; a 1120px column beside a 266px rail (Can, 22 Dec: more compact).
    expect(light['--dbx-radius']).toBe('10px');
    expect(light['--dbx-radius-lg']).toBe('14px');
    expect(light['--dbx-radius-xl']).toBe('14px');
    expect(light['--dbx-radius-pill']).toBe('999px');
    expect(light['--dbx-content-max-width']).toBe('1120px');
    expect(light['--dbx-sidebar-width']).toBe('266px');
  });

  it('draws no shadows, in either theme', () => {
    // Surfaces are told apart by a hairline border (enterprise#579).
    for (const column of ['light', 'dark', 'dark-chosen'] as const) {
      const tokens = declared(column);
      expect([column, tokens['--dbx-shadow-card'], tokens['--dbx-shadow-raised']]).toEqual([column, 'none', 'none']);
    }
  });

  it('switches the colour scheme so form controls and scrollbars follow', () => {
    expect(block('dark')).toContain('color-scheme: dark');
  });

  it('gives a reader who CHOSE dark the same palette as one who inherited it', () => {
    // The two blocks are a copy of each other by necessity (see SELECTOR).
    // Declaration for declaration, or dark means two different things
    // depending on how the reader got there.
    expect(declared('dark-chosen')).toEqual(declared('dark'));
    expect(block('dark-chosen')).toContain('color-scheme: dark');
  });

  it('leaves a reader who chose LIGHT on the light palette', () => {
    // The media query must not reach them — which is the whole job of
    // `:not([data-dbx-theme])`, since there is no light block to win with.
    expect(css).not.toMatch(/\[data-dbx-theme='light'\]\s*\{/);
    expect(SELECTOR.dark).toContain(':not([data-dbx-theme])');
  });
});

describe('the Mantine variables the reused primitives read', () => {
  // Mantine's dark palette is defined under
  // `:root[data-mantine-color-scheme='dark']`, so a subtree cannot inherit it.
  // These are the `:root`-anchored semantic variables the components this view
  // mounts actually read; its component rules use the unanchored ancestor
  // selector and follow the wrapper's attribute by themselves.
  const needed = [
    '--mantine-color-body',
    '--mantine-color-text',
    '--mantine-color-dimmed',
    '--mantine-color-bright',
    '--mantine-color-default',
    '--mantine-color-default-hover',
    '--mantine-color-default-color',
    '--mantine-color-default-border',
    '--mantine-color-placeholder',
    '--mantine-color-anchor',
  ];

  it.each(needed)('%s is redefined on the business wrapper', (token) => {
    expect(declared('light')[token]).toBeDefined();
  });

  it('points each at a business token rather than a literal colour', () => {
    // They then follow the media query above with everything else, instead of
    // needing a second dark block of their own.
    for (const token of needed) {
      expect(declared('light')[token]).toMatch(/^var\(--dbx-/);
    }
  });
});

describe('the boundary with the existing dashboard', () => {
  it('never defines a token at :root', () => {
    // The dashboard is an option beside this view, not a thing it restyles.
    expect(css).not.toMatch(/:root\s*\{/);
  });

  it('redefines a --db-* token only for the embedded full-view panel', () => {
    // The Ask panel is the full view's, and it draws from the dashboard's
    // light-only `--db-*` tokens — so inside the business view those names
    // have to mean the business palette, or it renders near-black text on a
    // near-black card. That mapping is allowed in exactly one place.
    const embedStart = css.indexOf('.dbx-b-embed {');
    expect(embedStart).toBeGreaterThan(-1);
    const embedEnd = css.indexOf('}', embedStart);
    const outside = css.slice(0, embedStart) + css.slice(embedEnd);
    expect(outside).not.toMatch(/^\s*--db-[a-z-]+:/m);
    // And every one of them points at a business token rather than a colour
    // of its own, so the two cannot drift apart.
    const embed = css.slice(embedStart, embedEnd);
    for (const line of embed.split('\n')) {
      const match = line.match(/^\s*(--db-[a-z0-9-]+):\s*([^;]+);/);
      if (match) expect(match[2].trim()).toMatch(/^var\(--dbx-/);
    }
  });

  it('maps every token the embedded full-view components read', () => {
    // The two the business view mounts whole: the Ask panel's renderer and
    // the executive summary's. A name they read and the map does not define
    // falls through to the dashboard's light-only value, which in dark mode
    // is a white card, white paper, or black text on near-black.
    const embedStart = css.indexOf('.dbx-b-embed {');
    const mapped = new Set(
      css.slice(embedStart, css.indexOf('}', embedStart)).match(/--db-[a-z0-9-]+(?=:)/g) ?? [],
    );
    for (const file of ['Newspaper.tsx', 'citations.tsx']) {
      const source = readFileSync(join(__dirname, '..', 'components', 'execsummary', file), 'utf8');
      for (const token of new Set(source.match(/--db-[a-z0-9-]+/g) ?? [])) {
        expect([file, token, mapped.has(token)]).toEqual([file, token, true]);
      }
      // And no colour written as a literal, which no mapping can reach: the
      // document's section nav drew white lettering on `--db-text-primary`,
      // so in dark mode the open section read white on near-white.
      expect(source).not.toMatch(/'(white|#fff(fff)?)'/i);
    }
  });

  it('follows the system theme rather than storing a preference', () => {
    // The mobile app has no theme toggle: MaterialApp gets theme + darkTheme
    // and no themeMode, which is ThemeMode.system.
    expect(css).toContain('(prefers-color-scheme: dark)');
  });

  it('leaves both dark palettes out of print', () => {
    // Paper is white in every theme, and a browser prints background
    // graphics only if the reader asks — so a dark page reaches the printer
    // as its text alone: near-white ink on white. The executive summary is
    // the screen this matters on, because it is a document and has a print
    // stylesheet, written against the light palette.
    //
    // Asserted as ENCLOSURE, not as text somewhere in the file: the queries
    // could both be present and empty with the dark blocks back outside
    // them, which is exactly the bug.
    expect(enclosing(SELECTOR.dark)).toBe('@media screen and (prefers-color-scheme: dark)');
    expect(enclosing(SELECTOR['dark-chosen'])).toBe('@media screen');
  });

  it('prints reversed lettering as ink, and lets prose paginate', () => {
    const print = atRule('@media print {');
    // A printer drops the colour behind reversed lettering unless the reader
    // asks for background graphics, so on paper the token is ink. Otherwise
    // a recommendation's step numbers print white on white — which the light
    // palette has always done.
    expect(ruleFor(print, '.dbx-b {')).toContain(`--dbx-accent-text: ${DARK['--dbx-accent-text']};`);
    // And the newspaper's own rule, which keeps whole articles off a page
    // boundary, is held to the cards it was meant for. One extra class, so
    // the full view keeps printing its own way.
    expect(ruleFor(print, '.dbx-b [data-newspaper] article {')).toBe('break-inside: auto;');
  });

  it('does not print the shell', () => {
    // A sidebar is a way to move around a page and there is nowhere to move
    // to on paper — and its reversed controls lose the background a printer
    // drops, which leaves white lettering alone on white.
    const print = atRule('@media print {');
    for (const hidden of ['.dbx-b-sidebar', '.dbx-b-topbar', '.dbx-b-scrim']) {
      // The rule each one is actually IN, not "the selector appears and
      // `display: none` appears": those two pass with the sidebar moved to a
      // rule of its own that shows it.
      expect([hidden, ruleFor(print, hidden)]).toEqual([hidden, 'display: none;']);
    }
    // Last in the file, because these are overrides and every rule they
    // override is a single class too — at equal specificity, order decides.
    expect(bare.indexOf('@media print {')).toBeGreaterThan(bare.lastIndexOf('.dbx-b-sidebar {'));
  });

  it('keeps the desktop breakpoint the app’s', () => {
    // AppShell.sidebarBreakpoint — a permanent sidebar at and above it, a
    // slide-out drawer below.
    expect(css).toContain('@media (min-width: 960px)');
  });
});
