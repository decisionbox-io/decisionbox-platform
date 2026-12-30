'use client';

// One saved list and what is in it (#519).
//
// The server resolves each bookmark against the underlying insight or
// recommendation, so opening a list needs no further requests. A target that
// has since been deleted comes back marked, and is shown as removed rather
// than silently dropped — a reader who saved something is owed the difference
// between "it is gone" and "it was never here".

import { useEffect, useState } from 'react';
import { api, type BookmarkListWithItems } from '@/lib/api';
import { useParams } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import FindingCard from '@/components/business/findings/FindingCard';
import FindingTile from '@/components/business/findings/FindingTile';
import { useFindingBots } from '@/components/business/findings/findingBots';
import {
  CardGrid,
  ContentWidth,
  EmptyState,
  InlineError,
  LoadingBlocks,
  BackLink,
  NoProjectSelected,
  PageHeader,
  Panel,
  SurfaceCard,
  ViewSwitch,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import {
  insightToFinding,
  recommendationToFinding,
  type BusinessFinding,
  type InsightDoc,
  type RecommendationDoc,
} from '@/lib/business/finding';
import { count } from '@/lib/business/format';
import { useListView } from '@/lib/business/view-choice';
import { errorMessage } from '@/lib/business/findings-api';

export default function BusinessListPage() {
  const { listId } = useParams<{ listId: string }>();
  const { projectId } = useBusiness();
  const [list, setList] = useState<BookmarkListWithItems | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // Cards or the table's rows, the same for every saved list.
  const [view, setView] = useListView('lists');
  // Each finding's Team Bot, on its card and its row (Eren, 25 Dec).
  const botOf = useFindingBots(projectId);

  useEffect(() => {
    if (!projectId || !listId) return;
    let cancelled = false;
    api
      .getBookmarkList(projectId, listId)
      .then((value) => {
        if (cancelled) return;
        setList(value);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, listId, nonce]);

  if (!projectId) {
    return <NoProjectSelected>Pick a project from the sidebar to open its lists.</NoProjectSelected>;
  }

  const items = list?.items ?? [];
  const removed = items.filter((item) => item.deleted || !item.target).length;

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="b-list-detail">
        <div style={{ marginBottom: 16 }}>
          <BackLink href={businessRoutes.lists}>All lists</BackLink>
        </div>

        {error && <InlineError message={error} onRetry={() => setNonce((n) => n + 1)} testId="b-list-detail-error" />}

        {!list && !error && <LoadingBlocks rows={2} height={110} />}

        {list && (
          <>
            <PageHeader
              eyebrow="Saved list"
              title={list.name}
              description={list.description || `${count(items.length)} saved ${items.length === 1 ? 'finding' : 'findings'}`}
              right={items.length > 0 ? <ViewSwitch view={view} onChange={setView} /> : undefined}
            />

            {items.length === 0 && (
              <EmptyState
                title="This list is empty"
                description="Open an insight or a recommendation and use its bookmark to add it here."
                testId="b-list-detail-empty"
              />
            )}

            {items.length > 0 && view === 'cards' && (
              <CardGrid minTileWidth={360}>
                {items.map((item) => {
                  const finding = toFinding(item.bookmark.target_type, item.target);
                  if (!finding) {
                    return (
                      <SurfaceCard key={item.bookmark.id}>
                        <Removed kind={item.bookmark.target_type} />
                      </SurfaceCard>
                    );
                  }
                  return <FindingTile key={item.bookmark.id} finding={finding} bot={botOf(finding)} href={hrefOf(finding, projectId)} />;
                })}
              </CardGrid>
            )}

            {items.length > 0 && view === 'list' && (
              // The portal's list: one panel of rows.
              <Panel rows testId="b-list-detail-rows">
                {items.map((item) => {
                  const finding = toFinding(item.bookmark.target_type, item.target);
                  if (!finding) {
                    return (
                      <div key={item.bookmark.id} style={{ padding: '12px 16px' }}>
                        <Removed kind={item.bookmark.target_type} />
                      </div>
                    );
                  }
                  return <FindingCard key={item.bookmark.id} finding={finding} bot={botOf(finding)} href={hrefOf(finding, projectId)} />;
                })}
              </Panel>
            )}

            {removed > 0 && (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
                {removed} of these {removed === 1 ? 'has' : 'have'} since been removed from the project.
              </p>
            )}
          </>
        )}
      </div>
    </ContentWidth>
  );
}

function hrefOf(finding: BusinessFinding, projectId: string): string {
  return finding.kind === 'insight' ? businessRoutes.insight(finding.id, projectId) : businessRoutes.recommendation(finding.id, projectId);
}

/** A saved finding the project no longer has. */
function Removed({ kind }: { kind: 'insight' | 'recommendation' }) {
  return (
    <>
      <div style={{ fontSize: 15, lineHeight: '22px', fontWeight: 600, color: 'var(--dbx-text-primary)' }}>This {kind} has been removed</div>
      <p style={{ margin: '4px 0 0', fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' }}>
        It was deleted from the project after you saved it.
      </p>
    </>
  );
}

function toFinding(
  kind: 'insight' | 'recommendation',
  target: unknown,
): BusinessFinding | null {
  if (!target || typeof target !== 'object') return null;
  return kind === 'insight'
    ? insightToFinding(target as InsightDoc)
    : recommendationToFinding(target as RecommendationDoc);
}
