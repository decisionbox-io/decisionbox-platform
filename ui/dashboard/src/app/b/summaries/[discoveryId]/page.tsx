'use client';

// One discovery run's executive summary (#519), addressed by the run — which
// is how the server addresses it too. `?version=N` opens that version rather
// than the latest: a picker row names a version, and the run may have been
// regenerated since the list was read.

import { Suspense, useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import SummaryReader, { SUMMARY_HISTORY_LIMIT } from '@/components/business/SummaryReader';
import { ContentWidth, EmptyState, LoadingBlocks } from '@/components/business/kit';
import { usePermissions } from '@/components/PermissionProvider';
import { execSummaryApi, type VersionInfo } from '@/lib/exec-summary-api';
import { errorMessage } from '@/lib/business/findings-api';

export default function BusinessSummaryPage() {
  return (
    <Suspense fallback={<LoadingBlocks rows={3} height={140} />}>
      <SummaryBody />
    </Suspense>
  );
}

function SummaryBody() {
  const { discoveryId } = useParams<{ discoveryId: string }>();
  const params = useSearchParams();
  const { projectId } = useBusiness();
  const [versions, setVersions] = useState<VersionInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Reading it is the execsummary.view permission.
  const { can, loading: permsLoading } = usePermissions();
  const mayView = can('execsummary.view', 'viewer');

  const requested = Number(params.get('version'));
  const version = Number.isFinite(requested) && requested > 0 ? requested : undefined;
  // The section the link named, so it opens where it pointed rather than at
  // the lead story.
  const initialPage = params.get('page') || 'lead';

  useEffect(() => {
    if (!projectId || permsLoading || !mayView) return;
    let cancelled = false;
    execSummaryApi
      .listByProject(projectId, SUMMARY_HISTORY_LIMIT)
      .then((rows) => {
        if (!cancelled) setVersions(rows);
      })
      // The picker is context, not the document: a failed list leaves the
      // summary itself readable.
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, permsLoading, mayView]);

  if (permsLoading) {
    return <LoadingBlocks rows={3} height={140} />;
  }

  if (!mayView) {
    return (
      <ContentWidth>
        <EmptyState
          title="Summaries are not available to your role"
          description="Ask whoever administers DecisionBox here if you need to read them."
          testId="b-summary-no-access"
        />
      </ContentWidth>
    );
  }

  return (
    <SummaryReader
      discoveryId={discoveryId}
      version={version}
      initialPage={initialPage}
      versions={versions}
      versionsError={error}
    />
  );
}
