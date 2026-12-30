'use client';

// This reader's saved lists for the active project (#519).
//
// The server keys every list by the caller, so on a deployment that signs
// people in nothing here is shared with the rest of the team. On a no-auth
// deployment it resolves every caller as `anonymous`, so there every list is
// one shared shelf and one colleague's save appears in everybody's. The hero
// says which of the two it is, as the mobile Lists screen does
// (`features/lists/lists_screen.dart`) — promising privacy it cannot deliver
// would be a lie.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { IconChevronRight, IconPlus } from '@tabler/icons-react';
import { api, type BookmarkList } from '@/lib/api';
import { errorMessage } from '@/lib/business/findings-api';
import { listNameError, privacyLine } from '@/lib/business/lists';
import { useBusiness } from '@/components/business/BusinessProvider';
import { usePermissions } from '@/components/PermissionProvider';
import {
  ContentWidth,
  InlineError,
  LoadingBlocks,
  NoProjectSelected,
  Panel,
  ScreenHero,
  SurfaceCard,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { count, relativeDate } from '@/lib/business/format';

export default function BusinessListsPage() {
  const { projectId, signedIn, isAnonymous } = useBusiness();
  // Creating a list is a member's write (`POST /projects/{id}/lists`, and
  // every other write on a list); reading them is a viewer's. Offering the
  // form to a viewer is offering a button whose only outcome is a refusal.
  const { hasRole, resolved: rolesResolved } = usePermissions();
  const mayWrite = rolesResolved && hasRole('member');
  const [lists, setLists] = useState<BookmarkList[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // Creating a list: the name, and why the server would refuse it.
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);

  const create = async () => {
    // Enter and the button are the same submission. Only the button was
    // disabled while the request was in flight, so two quick Enters made two
    // lists.
    if (!projectId || creating) return;
    const refusal = listNameError(name);
    if (refusal) {
      setNameError(refusal);
      return;
    }
    setCreating(true);
    setNameError(null);
    try {
      await api.createBookmarkList(projectId, { name: name.trim() });
      setName('');
      setNaming(false);
      setNonce((n) => n + 1);
    } catch (err: unknown) {
      setNameError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    api
      .listBookmarkLists(projectId)
      .then((rows) => {
        if (cancelled) return;
        setLists(rows ?? []);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLists([]);
        setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, nonce]);

  if (!projectId) {
    return (
      <NoProjectSelected>Pick a project from the sidebar to see what you have saved in it.</NoProjectSelected>
    );
  }

  const items = lists ?? [];
  const saved = items.reduce((total, list) => total + (list.item_count ?? 0), 0);

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="b-lists">
        <ScreenHero title="Lists">
          <span data-testid="b-lists-privacy">
            {items.length === 0 ? 'No saved findings yet. ' : `${count(items.length)} ${items.length === 1 ? 'list' : 'lists'}. `}
            {privacyLine({ saved, signedIn, isAnonymous })}
          </span>
        </ScreenHero>

        {error && <InlineError message={error} onRetry={() => setNonce((n) => n + 1)} testId="b-lists-error" />}

        {/* A list is somewhere to keep what you want to come back to, and it
            can be started empty — a reader can create and fill one without
            ever having saved a finding first, which is how the phone offers
            it too. */}
        {naming && mayWrite ? (
          <SurfaceCard padding="14px 16px" testId="b-list-new-form">
            <label
              htmlFor="b-new-list-name"
              style={{ display: 'block', fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--dbx-text-primary)' }}
            >
              Name this list
            </label>
            <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
              <input
                id="b-new-list-name"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  // Enter confirms an input method's composition too, and a
                  // list named halfway through a word is not what was asked
                  // for.
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Enter') void create();
                  if (event.key === 'Escape') setNaming(false);
                }}
                placeholder="For Monday, Pricing, Things to watch…"
                className="dbx-b-input"
                style={{ flex: 1, minWidth: 220, width: 'auto' }}
              />
              <button
                type="button"
                onClick={() => void create()}
                disabled={creating}
                data-testid="b-list-create-confirm"
                className="dbx-b-btn dbx-b-btn-primary"
                style={{ height: 40 }}
              >
                {creating ? 'Creating…' : 'Create'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setNaming(false);
                  setNameError(null);
                }}
                className="dbx-b-btn dbx-b-btn-outline"
                style={{ height: 40 }}
              >
                Cancel
              </button>
            </div>
            {nameError && (
              <p style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--dbx-critical)' }}>{nameError}</p>
            )}
          </SurfaceCard>
        ) : mayWrite ? (
          <button
            type="button"
            onClick={() => setNaming(true)}
            data-testid="b-list-new"
            // The page's one primary action, as the portal draws it.
            className="dbx-b-btn dbx-b-btn-primary"
            style={{ alignSelf: 'flex-start' }}
          >
            <IconPlus size={16} />
            New list
          </button>
        ) : null}

        {lists === null && <LoadingBlocks rows={3} height={64} />}

        {items.length > 0 && (
          <Panel rows testId="b-lists-rows">
            {items.map((list) => (
              <Link
                key={list.id}
                href={businessRoutes.list(list.id)}
                className="dbx-b-prow"
                data-testid={`b-list-${list.id}`}
              >
                <span
                  aria-hidden
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 3,
                    flexShrink: 0,
                    background: list.color || 'var(--dbx-accent)',
                  }}
                />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: 'block',
                      fontSize: 15,
                      lineHeight: '22px',
                      fontWeight: 600,
                      color: 'var(--dbx-text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {list.name}
                  </span>
                  {list.description && (
                    <span
                      style={{
                        display: 'block',
                        marginTop: 4,
                        fontSize: 12,
                        lineHeight: '16px',
                        color: 'var(--dbx-text-tertiary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {list.description}
                    </span>
                  )}
                </span>
                <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', flexShrink: 0 }}>
                  {count(list.item_count ?? 0)} {(list.item_count ?? 0) === 1 ? 'item' : 'items'}
                </span>
                {list.updated_at && (
                  <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', flexShrink: 0 }}>
                    {relativeDate(list.updated_at)}
                  </span>
                )}
                <IconChevronRight size={16} style={{ color: 'var(--dbx-text-tertiary)', flexShrink: 0 }} />
              </Link>
            ))}
          </Panel>
        )}
      </div>
    </ContentWidth>
  );
}

