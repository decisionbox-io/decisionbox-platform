/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import {
  CitationNumberer,
  indexKey,
  recordCitations,
  renderCitationNumbers,
  renderInline,
  renderProse,
  sourceHref,
  walkProseString,
  type SourceEntry,
  type SourceLookup,
} from '@/components/execsummary/citations';

// ---------- indexKey ----------

describe('indexKey', () => {
  it('separates insight and recommendation namespaces', () => {
    expect(indexKey({ type: 'insight', id: 'same' })).not.toEqual(
      indexKey({ type: 'recommendation', id: 'same' }),
    );
  });
});

// ---------- CitationNumberer ----------

describe('CitationNumberer', () => {
  const lookup: SourceLookup = {
    [indexKey({ type: 'insight', id: 'a' })]: {
      id: 'a',
      type: 'insight',
      name: 'Insight A',
      severity: 'high',
    } as SourceEntry,
    [indexKey({ type: 'recommendation', id: 'r1' })]: {
      id: 'r1',
      type: 'recommendation',
      name: 'Recommendation R1',
    } as SourceEntry,
  };

  it('assigns sequential numbers in first-seen order', () => {
    const n = new CitationNumberer(lookup);
    expect(n.record({ type: 'insight', id: 'a' }).number).toBe(1);
    expect(n.record({ type: 'recommendation', id: 'r1' }).number).toBe(2);
    expect(n.record({ type: 'insight', id: 'b' }).number).toBe(3);
  });

  it('dedupes by (type, id)', () => {
    const n = new CitationNumberer(lookup);
    expect(n.record({ type: 'insight', id: 'a' }).number).toBe(1);
    expect(n.record({ type: 'insight', id: 'a' }).number).toBe(1);
    expect(n.list()).toHaveLength(1);
  });

  it('treats insight and recommendation with the same id as separate citations', () => {
    const n = new CitationNumberer(lookup);
    expect(n.record({ type: 'insight', id: 'same' }).number).toBe(1);
    expect(n.record({ type: 'recommendation', id: 'same' }).number).toBe(2);
  });

  it('embeds the resolved source on each NumberedCitation', () => {
    const n = new CitationNumberer(lookup);
    const entry = n.record({ type: 'insight', id: 'a' });
    expect(entry.source?.name).toBe('Insight A');
    expect(entry.source?.severity).toBe('high');
  });

  it('returns undefined source for unknown ids (stale references)', () => {
    const n = new CitationNumberer(lookup);
    const entry = n.record({ type: 'insight', id: 'gone' });
    expect(entry.source).toBeUndefined();
  });

  it('list() returns a copy that the caller can mutate without affecting state', () => {
    const n = new CitationNumberer(lookup);
    n.record({ type: 'insight', id: 'a' });
    const snapshot = n.list();
    snapshot.length = 0;
    expect(n.list()).toHaveLength(1);
  });
});

// ---------- sourceHref ----------

describe('sourceHref', () => {
  it('builds the insight detail URL', () => {
    expect(
      sourceHref('p-1', 'd-1', { type: 'insight', id: 'i-1' }),
    ).toBe('/projects/p-1/discoveries/d-1/insights/i-1');
  });

  it('builds the recommendation detail URL', () => {
    expect(
      sourceHref('p-1', 'd-1', { type: 'recommendation', id: 'r-1' }),
    ).toBe('/projects/p-1/discoveries/d-1/recommendations/r-1');
  });
});

// ---------- walkProseString (pure counting) ----------

describe('walkProseString', () => {
  it('records every inline token', () => {
    const n = new CitationNumberer({});
    walkProseString(n, 'Lead {{I:a}} body {{R:r-1}} end.');
    const out = n.list().map((c) => `${c.citation.type}:${c.citation.id}`);
    expect(out).toEqual(['insight:a', 'recommendation:r-1']);
  });

  it('records comma-separated lists', () => {
    const n = new CitationNumberer({});
    walkProseString(n, 'Cites {{I:a,b,c}}.');
    expect(n.list().map((c) => c.citation.id)).toEqual(['a', 'b', 'c']);
  });

  it('ignores empty token slots', () => {
    const n = new CitationNumberer({});
    walkProseString(n, 'Empty {{I:}} and trailing {{I:a,}}.');
    expect(n.list().map((c) => c.citation.id)).toEqual(['a']);
  });

  it('preserves identifiers containing dashes and colons', () => {
    const n = new CitationNumberer({});
    walkProseString(n, 'Complex {{I:ins-2026-05:42}}.');
    expect(n.list()[0].citation.id).toBe('ins-2026-05:42');
  });

  it('counts adjacent tokens separately', () => {
    const n = new CitationNumberer({});
    walkProseString(n, '{{I:a}}{{R:b}}{{I:c}}');
    expect(n.list().map((c) => c.citation.id)).toEqual(['a', 'b', 'c']);
  });
});

// ---------- recordCitations ----------

describe('recordCitations', () => {
  it('records by type and returns numbers in input order', () => {
    const n = new CitationNumberer({});
    const out = recordCitations(n, [
      { type: 'insight', id: 'a' },
      { type: 'recommendation', id: 'r1' },
      { type: 'insight', id: 'a' }, // dedupe
    ]);
    expect(out).toEqual([1, 2, 1]);
  });

  it('handles undefined / empty arrays', () => {
    const n = new CitationNumberer({});
    expect(recordCitations(n, undefined)).toEqual([]);
    expect(recordCitations(n, [])).toEqual([]);
    expect(n.list()).toHaveLength(0);
  });
});

// ---------- renderProse (React DOM smoke test) ----------
//
// The badges below are CitationLink, which styles itself with CSS
// Modules — its class names are generated, so they are not something a
// test can select on. These assertions target the rendered anchor and
// its tooltip title (<strong>) instead: stable structure that survives
// any restyling of the component.

describe('renderProse', () => {
  it('renders plain text with no citations as-is', () => {
    const n = new CitationNumberer({});
    const nodes = renderProse('Plain prose, no citations.', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    expect(container.textContent).toBe('Plain prose, no citations.');
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(n.list()).toHaveLength(0);
  });

  it('replaces tokens with sequential numbered badges', () => {
    const n = new CitationNumberer({});
    const nodes = renderProse('Lead {{I:a}} text {{R:r-1}}.', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    const badges = container.querySelectorAll('a');
    expect(badges).toHaveLength(2);
    expect(badges[0].textContent).toBe('1');
    expect(badges[1].textContent).toBe('2');
  });

  it('emits anchors that point at the insight / recommendation detail URLs', () => {
    const n = new CitationNumberer({});
    const nodes = renderProse('{{I:i-1}} and {{R:r-2}}', n, 'p-1', 'd-7');
    const { container } = render(<>{nodes}</>);
    const anchors = container.querySelectorAll('a');
    expect(anchors[0].getAttribute('href')).toBe('/projects/p-1/discoveries/d-7/insights/i-1');
    expect(anchors[1].getAttribute('href')).toBe('/projects/p-1/discoveries/d-7/recommendations/r-2');
  });

  it('renders one independent badge per id inside a comma-separated token', () => {
    const n = new CitationNumberer({});
    const nodes = renderProse('Cites {{I:a,b}} together', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    const badges = container.querySelectorAll('a');
    expect(badges).toHaveLength(2);
    expect(badges[0].textContent).toBe('1');
    expect(badges[1].textContent).toBe('2');
    expect(n.list().map((c) => c.citation.id)).toEqual(['a', 'b']);
  });

  it('reuses the existing number when the same citation reappears', () => {
    const n = new CitationNumberer({});
    const nodes = renderProse('First {{I:a}} second {{I:a}}', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    const badges = container.querySelectorAll('a');
    expect(badges).toHaveLength(2);
    expect(badges[0].textContent).toBe('1');
    expect(badges[1].textContent).toBe('1');
    expect(n.list()).toHaveLength(1);
  });

  it('handles duplicate ids inside one token without React key collisions', () => {
    // A malformed token like {{I:a,a}} duplicates the same id. The
    // numberer dedupes to a single citation but the renderer keeps
    // two visible <Link> elements (the reader sees the comma-pair).
    // The key must be unique per element to avoid React's
    // duplicate-key warning — we suffix the array index.
    const consoleErrSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const n = new CitationNumberer({});
      const nodes = renderProse('Doubled {{I:a,a}}.', n, 'p-1', 'd-1');
      render(<>{nodes}</>);
      const keyWarnings = consoleErrSpy.mock.calls.filter((call) =>
        call.some((arg) => typeof arg === 'string' && arg.includes('duplicate key')),
      );
      expect(keyWarnings).toHaveLength(0);
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it('leaves "{{X:abc}}" with an unknown kind unrecorded but rendered verbatim', () => {
    // Kinds other than I or R are not matched by the regex (we
    // restrict to [IR]), so they should appear in the output as-is.
    const n = new CitationNumberer({});
    const nodes = renderProse('Unknown {{X:abc}} ignored.', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    expect(container.textContent).toBe('Unknown {{X:abc}} ignored.');
    expect(n.list()).toHaveLength(0);
  });

  it('renders inline <b> and <em> tags inside prose as real markup', () => {
    // The LLM occasionally emits inline emphasis like
    // `<b>Rhode Island</b>`. Without the inline parser the dashboard
    // shows the raw tags. We render a small allowlist (b, strong, em,
    // i) as proper React nodes; everything else stays as text.
    const n = new CitationNumberer({});
    const nodes = renderProse('Hot in <b>Rhode Island</b> for {{I:a}}.', n, 'p-1', 'd-1');
    const { container } = render(<>{nodes}</>);
    expect(container.querySelector('b')?.textContent).toBe('Rhode Island');
    expect(container.textContent).toContain('Hot in Rhode Island for');
  });
});

// ---------- renderInline ----------

describe('renderInline', () => {
  it('returns the text untouched when no tags are present', () => {
    const { container } = render(<>{renderInline('Plain text only.', 'k')}</>);
    expect(container.textContent).toBe('Plain text only.');
    expect(container.querySelectorAll('b, em')).toHaveLength(0);
  });

  it('renders <b> and <strong> as <b>, <em> and <i> as <em>', () => {
    const { container } = render(
      <>{renderInline('A <b>bold</b> and <strong>strong</strong> with <em>emphasis</em> and <i>italic</i>.', 'k')}</>,
    );
    expect(container.querySelectorAll('b')).toHaveLength(2);
    expect(container.querySelectorAll('em')).toHaveLength(2);
  });

  it('renders an unclosed tag rather than dropping content', () => {
    const { container } = render(<>{renderInline('Open <b>but not closed', 'k')}</>);
    expect(container.querySelector('b')?.textContent).toBe('but not closed');
  });

  it('emits stray closing tags as plain text to avoid silent content loss', () => {
    const { container } = render(<>{renderInline('Bare close </b> in the middle', 'k')}</>);
    expect(container.textContent).toBe('Bare close </b> in the middle');
  });

  it('does not interpret unknown tags', () => {
    // The model occasionally emits <span> / <script>; the allowlist
    // is deliberately narrow so these stay as visible text — the
    // user notices a bug rather than the page silently rendering
    // attacker-controlled HTML.
    const { container } = render(<>{renderInline('<span>span text</span> and <script>x</script>', 'k')}</>);
    expect(container.querySelectorAll('span, script')).toHaveLength(0);
    expect(container.textContent).toBe('<span>span text</span> and <script>x</script>');
  });
});

// ---------- renderCitationNumbers ----------

describe('renderCitationNumbers', () => {
  const lookup: SourceLookup = {
    [indexKey({ type: 'insight', id: 'i-1' })]: {
      id: 'i-1',
      type: 'insight',
      name: 'Rhode Island OOP gap',
      severity: 'high',
    } as SourceEntry,
  };

  it('renders nothing when the array is empty or undefined', () => {
    const n = new CitationNumberer(lookup);
    const { container: empty } = render(<>{renderCitationNumbers(n, [], 'p', 'd', 'k')}</>);
    const { container: missing } = render(<>{renderCitationNumbers(n, undefined, 'p', 'd', 'k')}</>);
    expect(empty.textContent).toBe('');
    expect(missing.textContent).toBe('');
  });

  it('renders each citation as a CitationLink badge with a hover tooltip', () => {
    const n = new CitationNumberer(lookup);
    const { container } = render(
      <>{renderCitationNumbers(n, [{ type: 'insight', id: 'i-1' }], 'p-1', 'd-1', 'k')}</>,
    );
    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('href')).toBe('/projects/p-1/discoveries/d-1/insights/i-1');
    expect(container.querySelector('strong')?.textContent).toContain('Rhode Island OOP gap');
  });

  it('falls back to "Source N" in the tooltip when the source is unresolved', () => {
    const n = new CitationNumberer({});
    const { container } = render(
      <>{renderCitationNumbers(n, [{ type: 'recommendation', id: 'r-99' }], 'p', 'd', 'k')}</>,
    );
    // No SourceLookup entry → CitationLink uses its "Source N" fallback.
    expect(container.querySelector('strong')?.textContent).toContain('Source 1');
  });

  it('renders one independent badge per citation in input order', () => {
    const n = new CitationNumberer(lookup);
    const { container } = render(
      <>{renderCitationNumbers(n, [
        { type: 'insight', id: 'i-1' },
        { type: 'recommendation', id: 'r-2' },
      ], 'p', 'd', 'k')}</>,
    );
    const badges = container.querySelectorAll('a');
    expect(badges).toHaveLength(2);
    expect(badges[0].textContent).toBe('1');
    expect(badges[1].textContent).toBe('2');
  });
});
