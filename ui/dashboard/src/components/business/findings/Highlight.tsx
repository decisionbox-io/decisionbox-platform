'use client';

// The words of a search, marked where a result says them (Eren, 25 Dec: "in
// the search results, let's highlight the matched words in content (i.e.
// light yellow background)"). The text is the finding's own; only the marks
// are added. The search goes by meaning, so a result may hold none of them.

import { Fragment } from 'react';

/**
 * The words worth marking in [query]: three letters or more, or a short one
 * that is a number or an acronym ("Q4", "AI"), so "of" and "in" are not lit
 * up everywhere.
 */
export function searchTerms(query: string): string[] {
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  const kept = words.filter((w) => w.length >= 3 || /\p{N}/u.test(w) || (w.length === 2 && w === w.toUpperCase()));
  return [...new Set(kept.map((w) => w.toLowerCase()))];
}

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** [text] with every one of [terms] in it marked, matched whatever its case. */
export function Highlighted({ text, terms }: { text: string; terms?: string[] }) {
  if (!terms || terms.length === 0 || !text) return <>{text}</>;
  // Longest first, so "dips" is marked whole rather than as "dip" and an "s".
  const pattern = new RegExp(`(${[...terms].sort((a, b) => b.length - a.length).map(escape).join('|')})`, 'giu');
  // Split on a capturing group: every odd part is a match.
  return (
    <>
      {text.split(pattern).map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="dbx-b-mark">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}
