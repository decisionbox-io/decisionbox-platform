'use client';

// The line under a question while its answer is on the way.
//
// What it says is `answerStatus` (lib/answer-status.ts), from the steps the
// conversation already polls and a clock; this is only how it says it: the
// screen's own spinner, the text with a soft shimmer across it, a crossfade
// when the text changes, the time taken once it is worth saying, and the
// purpose of the latest query underneath.
//
// A screen reader hears the PHASE, not the rotation: the live region holds
// the phase's own text, which stays put while the visible text cycles, so it
// is announced when the work moves on and not every three seconds. With
// reduced motion there is no shimmer and no crossfade, and the text turns
// over half as often.

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { ToolEvent } from '@/lib/ask-api';
import { answerStatus, ROTATE_MS, ROTATE_MS_REDUCED } from '@/lib/answer-status';
import { useMediaQuery } from '@/components/business/BusinessTheme';

/** How often the clock moves: the elapsed time is shown in seconds. */
const CLOCK_MS = 1000;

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

// The colours are the dashboard's tokens, which the business view maps to
// its own inside `.dbx-b-embed` — so the one line reads right on both.
const CSS = `
.dbx-as-swap { position: relative; display: inline-block; min-width: 0; }
.dbx-as-in {
  display: inline-block;
  color: var(--db-text-secondary);
  background-image: linear-gradient(90deg,
    var(--db-text-secondary) 0%, var(--db-text-secondary) 38%,
    var(--db-text-primary) 50%,
    var(--db-text-secondary) 62%, var(--db-text-secondary) 100%);
  background-size: 250% 100%;
  background-repeat: no-repeat;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: dbx-as-fade-in 320ms ease-out, dbx-as-shimmer 2.4s linear infinite;
}
.dbx-as-out {
  position: absolute;
  left: 0;
  top: 0;
  white-space: nowrap;
  pointer-events: none;
  color: var(--db-text-secondary);
  animation: dbx-as-fade-out 320ms ease-in forwards;
}
@keyframes dbx-as-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes dbx-as-fade-out { from { opacity: 1; } to { opacity: 0; } }
@keyframes dbx-as-shimmer { from { background-position: 100% 0; } to { background-position: 0 0; } }
@media (prefers-reduced-motion: reduce) {
  .dbx-as-in { animation: none; background: none; -webkit-text-fill-color: currentColor; }
  .dbx-as-out { display: none; }
}
`;

export interface AnswerStatusLineProps {
  /** The pending turn's steps so far; none before the turn exists. */
  events?: ToolEvent[];
  /** When the question was asked, in epoch ms. The line's own first render
   *  when not known. */
  startedAt?: number;
  /** The screen's own spinner. */
  spinner: ReactNode;
  testId?: string;
  /** Font size of the status text; the last-step line is a little smaller. */
  fontSize?: number;
  /** Shown under the line, in its column and outside its live region: the
   *  "Did you know" lines (`DidYouKnow`). */
  below?: ReactNode;
}

export default function AnswerStatusLine({
  events,
  startedAt,
  spinner,
  testId,
  fontSize = 14,
  below,
}: AnswerStatusLineProps) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [now, setNow] = useState(() => Date.now());
  const [mountedAt] = useState(now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => window.clearInterval(id);
  }, []);

  // When the latest step arrived, as the clock last read it (a second at
  // most behind). Kept beside the count it belongs to, and moved during
  // render rather than in an effect, so the render that shows a new step
  // already knows the gap before it is over.
  const count = events?.length ?? 0;
  const [seen, setSeen] = useState({ count, at: now });
  if (seen.count !== count) setSeen({ count, at: now });

  const start = startedAt !== undefined && Number.isFinite(startedAt) ? startedAt : mountedAt;
  const msSinceStart = Math.max(0, now - start);
  const msSinceLastEvent = count > 0 ? Math.max(0, now - seen.at) : msSinceStart;
  const tick = Math.floor(msSinceLastEvent / (reduced ? ROTATE_MS_REDUCED : ROTATE_MS));
  const status = answerStatus(events, msSinceStart, msSinceLastEvent, tick);

  // The text it is changing from, fading out under the new one until its
  // animation ends. None with reduced motion: the new text simply replaces
  // it.
  const [shown, setShown] = useState<{ text: string; previous: string | null }>({
    text: status.text,
    previous: null,
  });
  if (shown.text !== status.text) {
    setShown({ text: status.text, previous: reduced ? null : shown.text });
  }

  return (
    <div
      data-testid={testId}
      style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize, lineHeight: 1.5 }}
    >
      <style>{CSS}</style>
      <span aria-hidden style={{ flex: 'none', height: '1.5em', display: 'inline-flex', alignItems: 'center' }}>
        {spinner}
      </span>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div
          role="status"
          style={{ position: 'relative', display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 6 }}
        >
          <span aria-hidden className="dbx-as-swap">
            {shown.previous && (
              <span
                key={`out-${shown.previous}`}
                className="dbx-as-out"
                onAnimationEnd={() => setShown((s) => ({ ...s, previous: null }))}
              >
                {shown.previous}
              </span>
            )}
            <span key={`in-${status.text}`} className="dbx-as-in" data-testid="answer-status-text">
              {status.text}
            </span>
          </span>
          {status.elapsed && (
            <span
              aria-hidden
              data-testid="answer-status-elapsed"
              style={{ color: 'var(--db-text-tertiary)', fontVariantNumeric: 'tabular-nums' }}
            >
              · {status.elapsed}
            </span>
          )}
          <span style={VISUALLY_HIDDEN} data-testid="answer-status-announce">
            {status.announce}
          </span>
        </div>
        {status.lastStep && (
          <div
            data-testid="answer-status-last-step"
            style={{
              fontSize: fontSize - 1.5,
              color: 'var(--db-text-tertiary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            Last step: {status.lastStep}
          </div>
        )}
        {below}
      </div>
    </div>
  );
}
