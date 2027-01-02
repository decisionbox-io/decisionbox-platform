'use client';

// This reader's conversations, as rows (#519).
//
// ONE implementation, in two places. The Chats screen is this list, and the
// chat view shows the same rows beside the conversation it is on — so moving
// from one conversation to the next does not mean going back to a list
// first. Can asked for the second; building a second list to serve it would
// have meant two places to keep the delete rules, the "shared" label and the
// titles in step, and they would not have stayed in step.
//
// The rows carry the one write this screen keeps — deleting a conversation —
// and the rule about whose conversation that may be lives here with them.

import Link from 'next/link';
import { IconMessages, IconTrash } from '@tabler/icons-react';
import { useState } from 'react';
import { api, type AskSession } from '@/lib/api';
import { useBusiness } from '@/components/business/BusinessProvider';
import { threadTitle } from '@/components/business/BusinessShell';
import { InlineError } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { relativeDate } from '@/lib/business/format';
import { errorMessage } from '@/lib/business/findings-api';

export default function ThreadRows({
  threads,
  projectId,
  activeId,
  compact = false,
  onDeleted,
}: {
  threads: AskSession[];
  /** On every link: the project cookie is shared between tabs. */
  projectId: string;
  /** The conversation on screen, if one of these is. */
  activeId?: string;
  /** Narrower rhythm, for the chat view's aside. */
  compact?: boolean;
  /**
   * A conversation was removed. The Chats screen needs nothing — the list
   * reloads under it — but a chat view showing the one that just went has
   * to leave the address it is on.
   */
  onDeleted?: (sessionId: string) => void;
}) {
  const { reloadThreads, me, identityResolved, isAnonymous } = useBusiness();
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /**
   * Whether this conversation is this reader's to delete.
   *
   * On a deployment that signs people in, a row the server wrote for
   * `anonymous` — legacy history from before sign-in was switched on — is
   * everybody's, and the API will happily delete it for everybody. The
   * screen's promise is that a reader removes their OWN conversation, so it
   * only offers what it can keep that promise about. With no identity there
   * is one caller and every row is theirs, which is what the Lists screen
   * says about lists too.
   */
  const mine = (thread: AskSession): boolean => {
    // Three states, not two, exactly as the Lists screen reads them: until
    // /me has ANSWERED, "not signed in" and "not asked yet" look the same,
    // and offering a destructive action on that is how a shared row gets
    // deleted for everybody.
    if (!identityResolved) return false;
    if (isAnonymous) return true;
    const subject = me?.sub;
    return Boolean(subject && thread.user_id === subject);
  };

  const remove = async (sessionId: string) => {
    setDeleting(sessionId);
    setDeleteError(null);
    try {
      await api.deleteAskSession(projectId, sessionId);
      reloadThreads?.();
      setConfirming(null);
      onDeleted?.(sessionId);
    } catch (err: unknown) {
      // The conversation is still there. Said plainly, with the confirmation
      // left open, rather than leaving the reader to work out whether it
      // worked from a list that did not change.
      setDeleteError(errorMessage(err));
    } finally {
      setDeleting(null);
    }
  };

  return (
    <>
      {deleteError && (
        <div style={{ padding: compact ? '0 0 8px' : '6px 12px 10px' }}>
          <InlineError
            message={`That conversation could not be deleted. ${deleteError}`}
            testId="b-thread-delete-error"
          />
        </div>
      )}
      {threads.map((thread) => {
        const active = Boolean(activeId) && thread.id === activeId;
        return (
          <div
            key={thread.id}
            className="dbx-b-row"
            data-active={active || undefined}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: compact ? 4 : 8,
              padding: compact ? '2px 4px 2px 8px' : '0 10px 0 16px',
              // The one on screen, said with the accent rather than left to
              // be worked out from the address bar.
              background: active ? 'var(--dbx-accent-soft)' : undefined,
              borderRadius: active ? 'var(--dbx-radius)' : undefined,
            }}
          >
            <Link
              href={businessRoutes.thread(thread.id, projectId ?? undefined)}
              data-testid={`b-thread-${thread.id}`}
              aria-current={active ? 'page' : undefined}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flex: 1,
                minWidth: 0,
                padding: compact ? '7px 0' : '12px 0',
                textDecoration: 'none',
                color: 'inherit',
              }}
            >
              <IconMessages
                size={17}
                style={{
                  color: active ? 'var(--dbx-accent)' : 'var(--dbx-text-tertiary)',
                  flexShrink: 0,
                }}
              />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span
                  style={{
                    display: 'block',
                    fontSize: compact ? 13.5 : 15,
                    lineHeight: compact ? undefined : '22px',
                    fontWeight: active ? 700 : compact ? 500 : 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    color: 'var(--dbx-text-primary)',
                  }}
                >
                  {threadTitle(thread)}
                </span>
                <span style={{ display: 'block', marginTop: compact ? 0 : 4, fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' }}>
                  {thread.message_count} {thread.message_count === 1 ? 'message' : 'messages'}
                  {thread.updated_at ? ` · ${relativeDate(thread.updated_at)}` : ''}
                  {/* Said rather than left to be discovered: this one is
                      not this reader's, so it cannot be deleted here —
                      and a question asked in it is read by whoever else
                      the server shows it to. */}
                  {identityResolved && !mine(thread) ? ' · shared' : ''}
                </span>
              </span>
            </Link>
            {/* A reader's own conversation is their own to remove — the
                same line the mobile client draws. Nothing else here
                writes to the project. */}
            {!mine(thread) ? null : confirming === thread.id ? (
              <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  onClick={() => void remove(thread.id)}
                  disabled={deleting === thread.id}
                  data-testid={`b-thread-delete-confirm-${thread.id}`}
                  // The portal's destructive confirmation: red on a red wash.
                  className="dbx-b-btn"
                  style={{ height: 32, padding: '0 12px', background: 'var(--dbx-critical-surface)', color: 'var(--dbx-critical)' }}
                >
                  {deleting === thread.id ? 'Deleting…' : 'Delete'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(null)}
                  className="dbx-b-btn dbx-b-btn-outline"
                  style={{ height: 32, padding: '0 12px' }}
                >
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(thread.id)}
                title="Delete this conversation"
                aria-label={`Delete ${threadTitle(thread)}`}
                data-testid={`b-thread-delete-${thread.id}`}
                style={{
                  display: 'inline-flex',
                  padding: 6,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--dbx-text-tertiary)',
                  cursor: 'pointer',
                }}
              >
                <IconTrash size={15} />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
