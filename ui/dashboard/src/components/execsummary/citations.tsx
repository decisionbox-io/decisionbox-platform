'use client';

/**
 * Citation resolver for the newspaper page.
 *
 * The LLM emits prose with inline `{{I:insight-id}}` / `{{R:rec-id}}`
 * tokens. At render time we walk the document in reading order,
 * assign a unique number to every cited (type, id) pair, swap the
 * tokens for numbered superscript links, and let the page render a
 * sources footer at the bottom listing each cited item.
 *
 * The numbering is global across one rendered page (lead, themed
 * section, or action) so a reader following a citation back from
 * the footer never sees two numbered entries with the same number.
 */

import React from 'react';
import { CitationLink } from '@/components/citations/CitationLink';
import type { Citation } from '@/lib/exec-summary-api';

// citationToken matches a single `{{I:id[,id...]}}` or `{{R:id}}`
// inline citation. The id capture supports comma-separated lists
// inside one token so the generator can group citations without
// bloating the prose.
export const citationToken = /\{\{([IR]):([^}]+)\}\}/g;

// inlineTag matches a small allowlist of inline HTML tags the model
// emits inside prose ("`<b>Rhode Island</b>`", "`<em>OOP gap</em>`").
// We render these as proper React nodes instead of leaking the raw
// markup into the page. Anything outside this allowlist is left as
// literal text — no dangerouslySetInnerHTML, so there is no XSS
// surface even when the model is wrong.
const inlineTag = /<(\/?)(b|strong|em|i)\b[^>]*>/gi;

type inlineTagName = 'b' | 'em';

function normaliseInlineTag(raw: string): inlineTagName {
  const lower = raw.toLowerCase();
  return lower === 'strong' || lower === 'b' ? 'b' : 'em';
}

/**
 * renderInline turns a plain text segment into React nodes, parsing
 * the inline-tag allowlist (`<b>`, `<strong>`, `<em>`, `<i>`). The
 * model intermittently emits these inside prose; without this helper
 * the dashboard renders the markup as literal characters. Unknown
 * tags fall through as text — this is intentional so a misbehaving
 * model can't smuggle arbitrary HTML into the page.
 *
 * keyPrefix is used to namespace React keys when this function is
 * called for many segments from one parent.
 */
export function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  if (!text) return [];
  if (!text.includes('<')) return [text];

  type token = { type: 'text'; value: string } | { type: 'open' | 'close'; tag: inlineTagName };
  const tokens: token[] = [];
  let last = 0;
  for (const m of text.matchAll(inlineTag)) {
    const idx = m.index ?? 0;
    if (idx > last) tokens.push({ type: 'text', value: text.slice(last, idx) });
    tokens.push({
      type: m[1] === '/' ? 'close' : 'open',
      tag: normaliseInlineTag(m[2]),
    });
    last = idx + m[0].length;
  }
  if (last < text.length) tokens.push({ type: 'text', value: text.slice(last) });

  const out: React.ReactNode[] = [];
  let open: { tag: inlineTagName; children: React.ReactNode[] } | null = null;
  let keyN = 0;
  const flushOpen = () => {
    if (!open) return;
    const tag = open.tag;
    const children = open.children;
    open = null;
    out.push(
      React.createElement(
        tag,
        { key: `${keyPrefix}-i-${keyN++}` },
        children.length === 1 ? children[0] : children,
      ),
    );
  };
  for (const t of tokens) {
    if (t.type === 'text') {
      (open ? open.children : out).push(t.value);
    } else if (t.type === 'open') {
      // Nesting (`<b><em>x</em></b>`) is rare in editorial prose
      // and complex to handle without a full parser. Flatten by
      // closing any current open tag before starting a new one;
      // the rare nested case still produces readable output, just
      // without the inner emphasis.
      flushOpen();
      open = { tag: t.tag, children: [] };
    } else {
      if (open && open.tag === t.tag) {
        flushOpen();
      } else {
        // Stray close tag — emit verbatim so we don't silently drop
        // content the model placed there.
        (open ? open.children : out).push(`</${t.tag}>`);
      }
    }
  }
  flushOpen();
  return out;
}

/**
 * SourceLookup is the read-only mapping from citation ID to the
 * insight or recommendation it points at. The page builds one from
 * the discovery's full insight + recommendation lists and hands it
 * to every renderer that needs to look up names, severities, or
 * deep-link targets.
 */
export interface SourceEntry {
  id: string;
  type: 'insight' | 'recommendation';
  name: string;
  severity?: string;
  analysisArea?: string;
  description?: string;
}

export type SourceLookup = Record<string, SourceEntry>;

// indexKey is the key shape used inside SourceLookup so insights and
// recommendations sharing an ID (rare but possible — they live in
// different collections) stay distinct.
export function indexKey(c: Citation): string {
  return `${c.type}::${c.id}`;
}

/**
 * NumberedCitation pairs a citation with the number assigned to it
 * in reading order. The newspaper renderer also keeps the resolved
 * SourceEntry so the footer can render without a second lookup.
 */
export interface NumberedCitation {
  number: number;
  citation: Citation;
  source?: SourceEntry;
}

/**
 * CitationNumberer accumulates citations in reading order, hands out
 * sequential numbers, and dedupes by `(type, id)`. The newspaper
 * renderer creates one per page so each page's footer starts at 1.
 */
export class CitationNumberer {
  private byKey: Map<string, NumberedCitation> = new Map();
  private ordered: NumberedCitation[] = [];

  constructor(private readonly lookup: SourceLookup) {}

  /**
   * record assigns or recalls the entry for a citation. Returning
   * the full NumberedCitation (not just a number) lets renderers
   * read the resolved source without a follow-up scan over list().
   */
  record(c: Citation): NumberedCitation {
    const key = indexKey(c);
    const existing = this.byKey.get(key);
    if (existing) return existing;
    const entry: NumberedCitation = {
      number: this.ordered.length + 1,
      citation: c,
      source: this.lookup[key],
    };
    this.byKey.set(key, entry);
    this.ordered.push(entry);
    return entry;
  }

  /** ordered returns every distinct citation in first-seen order. */
  list(): NumberedCitation[] {
    return [...this.ordered];
  }
}

/**
 * sourceHref produces the deep link from a citation back to the
 * underlying insight or recommendation. discoveryId is needed
 * because the community routes nest under /discoveries/{id}/.
 */
export function sourceHref(projectId: string, discoveryId: string, c: Citation): string {
  const seg = c.type === 'insight' ? 'insights' : 'recommendations';
  return `/projects/${projectId}/discoveries/${discoveryId}/${seg}/${c.id}`;
}

/**
 * renderProse takes a raw paragraph string and returns React nodes
 * with every `{{I:id}}` / `{{R:id}}` token swapped for a numbered
 * superscript link. The numberer is mutated as a side effect so the
 * footer at the bottom of the page sees every cited entry in the
 * order it appeared in the prose.
 *
 * IDs that don't resolve in the SourceLookup still get a number —
 * the renderer falls back to the raw ID + an "unknown" badge so
 * silent staleness is visible.
 */
export function renderProse(
  text: string,
  numberer: CitationNumberer,
  projectId: string,
  discoveryId: string,
): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let counter = 0;
  for (const match of text.matchAll(citationToken)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(...renderInline(text.slice(lastIndex, start), `seg-${counter}`));
    }
    const kind = match[1] as 'I' | 'R';
    const ids = match[2]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    nodes.push(
      <span
        key={`cite-${counter++}`}
        data-testid="exec-summary-citation"
      >
        {ids.map((id, i) => {
          const citation: Citation = {
            type: kind === 'I' ? 'insight' : 'recommendation',
            id,
          };
          const entry = numberer.record(citation);
          // Key includes the array index so a malformed token with
          // duplicate IDs (e.g. `{{I:a,a}}`) doesn't collide on the
          // raw id and produce a React duplicate-key warning. The
          // numberer dedupes citations themselves; one badge per
          // token occurrence is intentional so a reader sees the
          // group visually.
          return (
            <CitationLink
              key={`${id}-${i}`}
              number={entry.number}
              href={sourceHref(projectId, discoveryId, citation)}
              name={entry.source?.name}
              severity={entry.source?.severity}
              description={entry.source?.description}
            />
          );
        })}
      </span>,
    );
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) {
    nodes.push(...renderInline(text.slice(lastIndex), `seg-${counter}`));
  }
  return nodes;
}

/**
 * renderCitationNumbers turns an explicit `Citation[]` array (the
 * ones that hang off cards, stat cells, story / sub-story, bar
 * items, action items) into clickable badges with the shared CSS
 * hover tooltip — the same component the Ask page uses, so the two
 * surfaces look and behave identically.
 *
 * Returns null when there are no citations so callers can call this
 * unconditionally.
 */
export function renderCitationNumbers(
  numberer: CitationNumberer,
  citations: Citation[] | undefined,
  projectId: string,
  discoveryId: string,
  keyPrefix: string,
): React.ReactNode {
  if (!citations || citations.length === 0) return null;
  return (
    <>
      {citations.map((c, i) => {
        const entry = numberer.record(c);
        return (
          <CitationLink
            key={`${keyPrefix}-${i}-${c.type}-${c.id}`}
            number={entry.number}
            href={sourceHref(projectId, discoveryId, c)}
            name={entry.source?.name}
            severity={entry.source?.severity}
            description={entry.source?.description}
          />
        );
      })}
    </>
  );
}

/**
 * recordCitations walks a citation array and registers each entry
 * with the numberer — used for the explicit `Citation[]` fields on
 * cards, stat rows, stories, bar items, action items. Returns the
 * numbers assigned, in the same order as the input.
 */
export function recordCitations(numberer: CitationNumberer, arr: Citation[] | undefined): number[] {
  if (!arr || arr.length === 0) return [];
  return arr.map((c) => numberer.record(c).number);
}

// walkProseString is a counting-only sibling of renderProse — used
// by tests that need to verify which IDs appear inside a prose
// string without going through the React render path. The renderer
// itself drives numbering at render time via numberer.record(),
// so production code does not need a separate pre-walk pass.
export function walkProseString(numberer: CitationNumberer, text: string): void {
  for (const match of text.matchAll(citationToken)) {
    const kind = match[1] as 'I' | 'R';
    for (const raw of match[2].split(',')) {
      const id = raw.trim();
      if (!id) continue;
      numberer.record({
        type: kind === 'I' ? 'insight' : 'recommendation',
        id,
      });
    }
  }
}
