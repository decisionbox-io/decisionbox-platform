'use client';

// "Was this useful?" — the verdict on a finding (#519).
//
// Asked for explicitly, and asked for prominently: what a business reader
// thinks of a finding is the signal that tells discovery whether it is
// producing anything worth reading, and two grey icons at the bottom of a
// page do not collect it.
//
// WHOSE RATING IT IS. Since platform#609 a rating belongs to its author:
// the record is keyed by (discovery, kind, id, user) and the API answers
// with this reader's own rating plus the totals across everyone. So the
// card says "you" and means it, a thumb already filled is the reader's own
// and clicking it again withdraws it, and none of it needs more than
// `viewer` — which is what most people reading this view are.
//
// A thumbs-down asks what was wrong, because "not useful" without a reason
// is a number nobody can act on — the note is optional, and sending it is
// one click either way.

import { useEffect, useRef, useState } from 'react';
import { IconThumbDown, IconThumbDownFilled, IconThumbUp, IconThumbUpFilled } from '@tabler/icons-react';
import {
  MAX_FEEDBACK_COMMENT_LEN,
  api,
  clampToCodePoints,
  type TargetFeedback,
} from '@/lib/api';
import { errorMessage } from '@/lib/business/findings-api';
import type { FindingKind } from '@/lib/business/finding';

export default function FeedbackCard({
  projectId,
  discoveryId,
  kind,
  findingId,
  compact = false,
}: {
  projectId: string;
  /** The run the finding came from — feedback is addressed by it. */
  discoveryId: string;
  kind: FindingKind;
  findingId: string;
  /** Two thumbs for a row of actions, as in the Feed; a child of that row. */
  compact?: boolean;
}) {
  // This reader's own rating, and what everyone else made of it.
  const [feedback, setFeedback] = useState<TargetFeedback | null>(null);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  // Set the moment a vote is sent. The initial read can be slower than the
  // write that follows it, and an answer from before the vote would put the
  // old rating back on screen — a vote that looks unsaved.
  const voted = useRef(false);

  // How this finding stands with this reader, if at all. The endpoint
  // answers for the whole run, one entry per rated target, so the entry for
  // this finding is picked out here — by kind as well as id, because an
  // insight and a recommendation can share neither but a step might.
  useEffect(() => {
    let cancelled = false;
    api
      .listFeedback(discoveryId)
      .then((entries) => {
        if (cancelled || voted.current) return;
        setFeedback(
          (entries ?? []).find(
            (entry) => entry.target_id === findingId && entry.target_type === kind,
          ) ?? null,
        );
      })
      // A deployment that cannot read it still shows the question: the worst
      // case is a rating set to what it already was.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [discoveryId, findingId, kind]);

  useEffect(() => {
    if (asking) noteBox.current?.focus();
  }, [asking]);

  const send = async (rating: 'like' | 'dislike', comment?: string) => {
    // One at a time. The buttons are disabled while a rating is in flight,
    // but Enter in the note box is a second way in, and two writes of the
    // same rating race — so the comment the reader edited away can be the
    // one that lands last and wins.
    if (busy) return;
    voted.current = true;
    setBusy(true);
    setError(null);
    try {
      setFeedback(
        await api.submitFeedback(discoveryId, {
          project_id: projectId,
          target_type: kind,
          target_id: findingId,
          rating,
          // Cut where the SERVER counts, in code points: a refusal would
          // lose the rating along with the note, and this card has nowhere
          // to put "too long" that is worth the reader's time.
          comment: clampToCodePoints(comment?.trim() ?? '', MAX_FEEDBACK_COMMENT_LEN) || undefined,
        }),
      );
      setAsking(false);
      setNote('');
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Take back a rating. Only ever this reader's — the server keys it so. */
  const withdraw = async () => {
    if (busy) return;
    voted.current = true;
    setBusy(true);
    setError(null);
    try {
      setFeedback(
        await api.withdrawFeedback(discoveryId, { target_type: kind, target_id: findingId }),
      );
      setAsking(false);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const mine = feedback?.mine ?? null;
  const liked = mine?.rating === 'like';
  const disliked = mine?.rating === 'dislike';
  // What everyone else made of it, this reader's own vote taken out.
  const others =
    (feedback ? feedback.likes + feedback.dislikes : 0) - (mine ? 1 : 0);

  // A "no" asks what was wrong, in either form.
  const noteForm = asking && !disliked ? (
        <div style={{ marginTop: 12 }}>
          <textarea
            ref={noteBox}
            rows={2}
            value={note}
            maxLength={MAX_FEEDBACK_COMMENT_LEN}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void send('dislike', note);
              }
              if (event.key === 'Escape') setAsking(false);
            }}
            placeholder="What was wrong with it? (optional)"
            aria-label="What was wrong with it?"
            data-testid="b-feedback-note"
            style={{
              display: 'block',
              width: '100%',
              resize: 'vertical',
              padding: '10px 12px',
              borderRadius: 'var(--dbx-radius)',
              border: '1px solid var(--dbx-border-strong)',
              background: 'var(--dbx-surface)',
              boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
              color: 'var(--dbx-text-primary)',
              fontSize: 14,
              lineHeight: 1.5,
              fontFamily: 'inherit',
            }}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void send('dislike', note)}
              data-testid="b-feedback-send"
              className="dbx-b-btn dbx-b-btn-primary"
            >
              {busy ? 'Sending…' : 'Send'}
            </button>
            <button
              type="button"
              onClick={() => setAsking(false)}
              className="dbx-b-btn dbx-b-btn-outline"
            >
              Cancel
            </button>
          </div>
        </div>
  ) : null;
  const errorLine = error ? (
    <p role="alert" style={{ margin: '6px 0 0', fontSize: 14, color: 'var(--dbx-critical)', textAlign: 'right' }}>{error}</p>
  ) : null;

  // In the Feed (Can, 23 Dec): the same rating as two thumbs at the end of
  // the card's row of actions, the note box under the whole row. The words,
  // the help line and the colleagues' count stay on the finding's page.
  if (compact) {
    return (
      <>
        <div data-testid="b-feed-feedback" style={{ display: 'flex', gap: 2, marginLeft: 'auto' }}>
          <ThumbIcon
            label="Useful"
            testId="b-feedback-like"
            active={liked}
            busy={busy}
            onClick={() => void (liked ? withdraw() : send('like'))}
          />
          <ThumbIcon
            label="Not useful"
            testId="b-feedback-dislike"
            active={disliked}
            busy={busy}
            onClick={() => (disliked ? void withdraw() : setAsking(true))}
          />
        </div>
        {(errorLine || noteForm) && (
          <div style={{ flexBasis: '100%' }}>
            {errorLine}
            {noteForm}
          </div>
        )}
      </>
    );
  }

  return (
    <div data-testid="b-detail-feedback" style={{ flex: '1 1 260px', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 16, flexWrap: 'wrap', fontSize: 14 }}>
        <span style={{ color: 'var(--dbx-text-secondary)' }}>
          {liked ? 'You marked this useful' : disliked ? 'You marked this not useful' : 'Was this useful?'}
        </span>
        <Thumb
          label="Yes"
          testId="b-feedback-like"
          active={liked}
          busy={busy}
          // The same answer again takes the rating back; the other one
          // changes it.
          onClick={() => void (liked ? withdraw() : send('like'))}
        />
        <Thumb
          label="No"
          testId="b-feedback-dislike"
          active={disliked}
          busy={busy}
          // A "no" asks what was wrong before it is sent.
          onClick={() => (disliked ? void withdraw() : setAsking(true))}
        />
      </div>
      {(mine || others > 0) && (
        <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--dbx-text-tertiary)', textAlign: 'right' }}>
          {mine ? 'Your feedback helps decide what to look for and send after the next learning session.' : ''}
          {others > 0 && ` ${others} ${others === 1 ? 'colleague has' : 'colleagues have'} also rated it.`}
        </p>
      )}
      {mine?.comment && (
        <p style={{ margin: '6px 0 0', fontSize: 14, color: 'var(--dbx-text-secondary)', textAlign: 'right' }}>
          “{mine.comment}”
        </p>
      )}
      {errorLine}

      {noteForm}
    </div>
  );
}

/** One answer, as a word. */
function Thumb({
  label,
  testId,
  active,
  busy,
  onClick,
}: {
  label: string;
  testId: string;
  active: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-pressed={active}
      data-testid={testId}
      // The portal's link; the answer given is ink and underlined.
      className="dbx-b-btn dbx-b-btn-link"
      style={{
        color: active ? 'var(--dbx-text-primary)' : undefined,
        textDecoration: active ? 'underline' : undefined,
        textUnderlineOffset: 4,
        cursor: busy ? 'progress' : 'pointer',
      }}
    >
      {label}
    </button>
  );
}

/** One answer, as a thumb: filled when it is the reader's own. */
function ThumbIcon({
  label,
  testId,
  active,
  busy,
  onClick,
}: {
  label: 'Useful' | 'Not useful';
  testId: string;
  active: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  const up = label === 'Useful';
  const Icon = up ? (active ? IconThumbUpFilled : IconThumbUp) : active ? IconThumbDownFilled : IconThumbDown;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-pressed={active}
      aria-label={label}
      title={label}
      data-testid={testId}
      className="dbx-b-btn dbx-b-btn-icon"
      style={{ cursor: busy ? 'progress' : 'pointer' }}
    >
      <Icon size={18} />
    </button>
  );
}
