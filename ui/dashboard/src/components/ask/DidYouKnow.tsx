'use client';

// "Did you know …" lines from the project's own findings, under the status
// line of an answer that is taking a while (docs/ask-question-help.md → Did
// you know). The mobile app shows the same lines at the same moments.
//
// Asked for once per pending answer, and only after it has been pending for
// DID_YOU_KNOW_AFTER_MS: a quick answer never makes the call. A failed call or
// an empty list shows nothing — there are no fallback tips. The block goes
// when its answer lands, fails or the person leaves, because the screen stops
// rendering it; a response that comes back after that is ignored.
//
// One line at a time, turning over with a crossfade; with reduced motion more
// slowly and without one. Dots say there are more and pick one. Each line
// opens its finding in a new tab, so the conversation being waited on stays
// where it is. It is not a live region: it is extra, not status, and a screen
// reader is not interrupted by it.

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { IconBulb } from '@tabler/icons-react';
import { askAssistApi, type DidYouKnowItem } from '@/lib/ask-assist-api';
import {
  DID_YOU_KNOW_AFTER_MS,
  DID_YOU_KNOW_ROTATE_MS,
  DID_YOU_KNOW_ROTATE_MS_REDUCED,
  didYouKnowHref,
  type DidYouKnowView,
} from '@/lib/did-you-know';
import { useMediaQuery } from '@/components/business/BusinessTheme';

// One call per pending answer, even when the screen remounts it: the
// business chat replaces a question's echo with its running turn under a new
// key, and the full view re-keys its turns when a new conversation gets its
// id. The pending answer is the project, the question and when it was asked.
const asked = new Map<string, Promise<DidYouKnowItem[]>>();
const ASKED_KEPT = 20;

function askOnce(key: string, run: () => Promise<DidYouKnowItem[]>): Promise<DidYouKnowItem[]> {
  let p = asked.get(key);
  if (!p) {
    p = run().catch(() => []);
    asked.set(key, p);
    if (asked.size > ASKED_KEPT) asked.delete(asked.keys().next().value as string);
  }
  return p;
}

const VISUALLY_HIDDEN: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

// The dashboard's tokens, which the business view maps to its own inside
// `.dbx-b-embed`, as the status line above does. The line going out and the
// one coming in share one grid cell, so the block is as tall as the taller of
// the two while they cross and nothing below it jumps.
const CSS = `
.dbx-dyk-stack { display: grid; min-width: 0; }
.dbx-dyk-stack > * { grid-area: 1 / 1; min-width: 0; }
.dbx-dyk-link { color: var(--db-text-secondary); text-decoration: none; border-radius: 3px; }
.dbx-dyk-link:hover { text-decoration: underline; }
.dbx-dyk-link:focus-visible { outline: 2px solid var(--db-text-secondary); outline-offset: 2px; }
.dbx-dyk-in { display: inline; animation: dbx-dyk-fade-in 400ms ease-out; }
.dbx-dyk-out { pointer-events: none; color: var(--db-text-secondary); animation: dbx-dyk-fade-out 400ms ease-in forwards; }
.dbx-dyk-dot {
  flex: none; width: 14px; height: 14px; padding: 4px; border: 0; margin: 0;
  background: transparent; cursor: pointer; border-radius: 50%;
}
.dbx-dyk-dot > span {
  display: block; width: 6px; height: 6px; border-radius: 50%;
  background: var(--db-text-tertiary); opacity: 0.45; transition: opacity 200ms;
}
.dbx-dyk-dot[aria-current="true"] > span { opacity: 1; }
.dbx-dyk-dot:focus-visible { outline: 2px solid var(--db-text-secondary); outline-offset: 0; }
@keyframes dbx-dyk-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes dbx-dyk-fade-out { from { opacity: 1; } to { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .dbx-dyk-in { animation: none; }
  .dbx-dyk-out { display: none; }
  .dbx-dyk-dot > span { transition: none; }
}
`;

export interface DidYouKnowProps {
  projectId: string;
  /** The question being answered. */
  question: string;
  /** The conversation, once it has one: a follow-up is matched with the
   *  question before it. Read when the call is made. */
  sessionId?: string | null;
  /** When the question was asked, in epoch ms; the first render when not
   *  known. The wait counts from here. */
  startedAt?: number;
  /** Which view's finding page a line opens. */
  view: DidYouKnowView;
}

export default function DidYouKnow({
  projectId,
  question,
  sessionId,
  startedAt,
  view,
}: DidYouKnowProps) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [mountedAt] = useState(() => Date.now());
  const start = startedAt !== undefined && Number.isFinite(startedAt) ? startedAt : mountedAt;
  const q = question.trim();
  const key = `${projectId}\n${start}\n${q}`;

  // The session as it is when the call goes out, not when the wait began:
  // a new conversation gets its id while the first answer is pending.
  const sessionAtCall = useRef(sessionId ?? null);
  useEffect(() => {
    sessionAtCall.current = sessionId ?? null;
  }, [sessionId]);

  // The lines, kept with the pending answer they were for: a response that
  // lands once this block shows another answer's wait is never shown, and
  // one that lands after the block has gone has nothing to show it.
  const [got, setGot] = useState<{ key: string; items: DidYouKnowItem[] }>({ key: '', items: [] });
  useEffect(() => {
    if (!q) return;
    const wait = Math.max(0, DID_YOU_KNOW_AFTER_MS - (Date.now() - start));
    const timer = window.setTimeout(() => {
      void askOnce(key, () => askAssistApi.didYouKnow(projectId, q, sessionAtCall.current)).then((items) =>
        setGot({ key, items }),
      );
    }, wait);
    return () => window.clearTimeout(timer);
  }, [key, projectId, q, start]);
  const items = got.key === key ? got.items : [];
  const count = items.length;

  // Which line is on screen, and the one fading out under it. None going
  // out with reduced motion: the new line simply replaces it.
  const [pos, setPos] = useState<{ at: number; from: number | null }>({ at: 0, from: null });
  const at = pos.at < count ? pos.at : 0;
  const from = pos.from !== null && pos.from < count && pos.from !== at ? pos.from : null;
  // Held still while the pointer is over it or its link has the keyboard:
  // a line that changes as it is clicked opens the wrong finding.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const still = hovered || focused;
  useEffect(() => {
    if (count < 2 || still) return;
    const timer = window.setTimeout(
      () => setPos((p) => ({ at: (p.at + 1) % count, from: reduced ? null : p.at })),
      reduced ? DID_YOU_KNOW_ROTATE_MS_REDUCED : DID_YOU_KNOW_ROTATE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [at, count, still, reduced]);

  if (count === 0) return null;
  const item = items[at];
  const href = didYouKnowHref(item, view, projectId);
  const opens = item.finding_kind === 'insight' ? 'the insight' : 'the recommendation';

  return (
    <div
      data-testid="did-you-know"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 6, fontSize: 13, lineHeight: 1.5 }}
    >
      <style>{CSS}</style>
      <span
        aria-hidden
        style={{ flex: 'none', height: '1.5em', display: 'inline-flex', alignItems: 'center', color: 'var(--db-text-tertiary)' }}
      >
        <IconBulb size={14} stroke={1.75} />
      </span>
      <span className="dbx-dyk-stack" style={{ flex: 1 }}>
        {from !== null && (
          <span
            key={`out-${from}`}
            aria-hidden
            className="dbx-dyk-out"
            data-testid="did-you-know-out"
            onAnimationEnd={() => setPos((p) => ({ ...p, from: null }))}
          >
            {items[from].text}
          </span>
        )}
        {/* The same link element throughout, so a keyboard on it stays on it. */}
        <a
          href={href}
          target="_blank"
          rel="noopener"
          className="dbx-dyk-link"
          data-testid="did-you-know-link"
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          <span key={`in-${at}`} className="dbx-dyk-in">
            {item.text}
          </span>
          <span style={VISUALLY_HIDDEN}> (opens {opens} in a new tab)</span>
        </a>
      </span>
      {count > 1 && (
        <span
          role="group"
          aria-label="Did you know"
          style={{ flex: 'none', height: '1.5em', display: 'inline-flex', alignItems: 'center', gap: 0 }}
        >
          {items.map((_, i) => (
            <button
              key={i}
              type="button"
              className="dbx-dyk-dot"
              data-testid="did-you-know-dot"
              aria-label={`Show line ${i + 1} of ${count}`}
              aria-current={i === at ? 'true' : undefined}
              onClick={() => setPos({ at: i, from: reduced || i === at ? null : at })}
            >
              <span />
            </button>
          ))}
        </span>
      )}
    </div>
  );
}
