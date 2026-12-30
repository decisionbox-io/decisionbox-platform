'use client';

// The parts every Feed card is built from (Can, 24 Dec: "font sizes are too
// big ... not like a feed ... maybe a pill, label, more organized view";
// Codex's spec). A card reads as one item of a stream: a header that says
// what it is (an icon, a tinted pill, who it is from, when), a 14px title
// that is bold until read, its text cut to a few lines, then its facts as
// pills and its actions. The sizes are the Findings table's.
//
// A title is bold whether it was read or not (Eren, 25 Dec: "stop using bold /
// normal font weight to show read status"): the blue dot before it says it is
// unread.

import type { ReactNode } from 'react';
import Link from 'next/link';

/** What a card is: each kind has its own pill tint, so a glance tells them apart. */
export type FeedKind = 'insight' | 'recommendation' | 'bot' | 'alert' | 'summary' | 'questions';

const TINTS: Record<FeedKind, { color: string; background: string }> = {
  insight: { color: 'var(--dbx-accent)', background: 'var(--dbx-accent-soft)' },
  recommendation: { color: 'var(--dbx-violet)', background: 'var(--dbx-violet-surface)' },
  bot: { color: 'var(--dbx-text-secondary)', background: 'var(--dbx-surface-hover)' },
  alert: { color: 'var(--dbx-critical)', background: 'var(--dbx-critical-surface)' },
  summary: { color: 'var(--dbx-teal)', background: 'var(--dbx-teal-surface)' },
  questions: { color: 'var(--dbx-text-secondary)', background: 'var(--dbx-surface-hover)' },
};

/**
 * "Insight" or "Recommendation" in the Feed's pill, where both kinds are mixed
 * (search results, Eren, 25 Dec).
 */
export function KindPill({ kind }: { kind: 'insight' | 'recommendation' }) {
  return (
    <span className="dbx-b-feedpill" data-testid="b-fkind" style={TINTS[kind]}>
      {kind === 'insight' ? 'Insight' : 'Recommendation'}
    </span>
  );
}

/** A card's header: icon or face, the kind's pill (if any), its source, its time. */
export function FeedHead({
  icon,
  kind,
  label,
  source,
  when,
}: {
  icon: ReactNode;
  kind: FeedKind;
  /** The kind's pill; none where the card says what it is elsewhere. */
  label?: string;
  /** Who it is from, on one line: a bot's name. */
  source?: ReactNode;
  when?: ReactNode;
}) {
  const tint = TINTS[kind];
  return (
    <div className="dbx-b-feedhead">
      <span className="dbx-b-feedicon" style={{ color: tint.color }}>{icon}</span>
      {label && (
        <span className="dbx-b-feedpill" data-testid="b-feed-kind" style={tint}>
          {label}
        </span>
      )}
      {source && <span className="dbx-b-feedsource">{source}</span>}
      {when && <span className="dbx-b-feedwhen">{when}</span>}
    </div>
  );
}

/** A card's title: 14px and bold, with the unread dot before it until read. */
export function FeedTitle({
  href,
  read,
  unreadDot = read === false,
  testId,
  dotTestId,
  children,
}: {
  href?: string;
  /** Read or not; undefined where the card has no read state. */
  read?: boolean;
  unreadDot?: boolean;
  testId?: string;
  dotTestId?: string;
  children: ReactNode;
}) {
  return (
    <h2 className="dbx-b-feedtitle" data-testid={testId} data-read={read || undefined} style={{ fontWeight: 600 }}>
      {unreadDot && <span className="dbx-b-feeddot" data-testid={dotTestId} aria-label="Unread" title="You have not read this yet" />}
      {href ? (
        // `dbx-b-stretch`: on a card marked `dbx-b-feedlink` the link covers
        // the whole card, so the card is one link.
        <Link href={href} className="dbx-b-quiet dbx-b-stretch" style={{ color: 'inherit', textDecoration: 'none' }}>
          {children}
        </Link>
      ) : (
        children
      )}
    </h2>
  );
}
