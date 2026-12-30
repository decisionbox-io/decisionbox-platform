'use client';

// The Executive summary tab of Findings (#519; the business UI redesign, Can
// 21 Dec 2026): the newest readable executive summary, open and ready to read,
// with the older runs as a picker above it.
//
// Plan-gated server-side, so a deployment without the entitlement says so here
// rather than dead-ending — and the destination is already absent from the
// sidebar in that case.

import { useEffect, useState } from 'react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';
import SummaryReader, { SUMMARY_HISTORY_LIMIT, newestReadable } from '@/components/business/SummaryReader';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, NoProjectSelected } from '@/components/business/kit';
import FindingsTabs from '@/components/business/findings/FindingsTabs';
import { execSummaryApi, type VersionInfo } from '@/lib/exec-summary-api';
import { errorMessage } from '@/lib/business/findings-api';

export default function BusinessSummariesPage() {
  const { projectId } = useBusiness();
  const { enabled, loading: capsLoading } = useFeatureEnabled('executive-summary');
  // Reading them is the execsummary.view permission.
  const { can, loading: permsLoading } = usePermissions();
  const mayView = can('execsummary.view', 'viewer');
  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!projectId || capsLoading || !enabled || permsLoading || !mayView) return;
    let cancelled = false;
    execSummaryApi
      .listByProject(projectId, SUMMARY_HISTORY_LIMIT)
      .then((rows) => {
        if (cancelled) return;
        setVersions(rows);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setVersions([]);
        setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, enabled, capsLoading, permsLoading, mayView, nonce]);

  if (!projectId) {
    return <NoProjectSelected>Pick a project from the sidebar to read its summaries.</NoProjectSelected>;
  }

  if (capsLoading || permsLoading) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <LoadingBlocks rows={3} height={140} />
      </ContentWidth>
    );
  }

  // Before the wait, for the same reason as the capability below.
  if (!mayView) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <EmptyState
          title="Executive summaries are not available to your role"
          description="Ask your DecisionBox administrator if you need to read them."
          testId="b-summaries-no-access"
        />
      </ContentWidth>
    );
  }

  // Before the wait, not after it: the fetch below never runs without the
  // capability, so `versions` stays null and a loading check placed first
  // would spin for ever instead of explaining.
  if (!enabled) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <EmptyState
          title="Executive summaries are off"
          // A business reader cannot change a deployment's plan, so this says
          // what is true and who to ask rather than offering an upgrade.
          description="Ask your DecisionBox administrator to enable executive summaries for this project."
          testId="b-summaries-unavailable"
        />
      </ContentWidth>
    );
  }

  if (versions === null && !error) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <LoadingBlocks rows={3} height={140} />
      </ContentWidth>
    );
  }

  // A failed list is not an empty project. Said with the server's own
  // message and a way to try again, rather than "no summaries yet" and an
  // invitation to wait for a run that has already happened.
  if (error) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <InlineError message={error} onRetry={() => setNonce((n) => n + 1)} testId="b-summaries-error" />
      </ContentWidth>
    );
  }

  const newest = newestReadable(versions ?? []);
  if (!newest) {
    return (
      <ContentWidth>
        <FindingsTabs />
        <EmptyState
          title="No executive summary yet"
          description="One is written after each learning session. When the next one finishes it will open here."
          testId="b-summaries-empty"
        />
      </ContentWidth>
    );
  }

  return (
    <>
      <ContentWidth>
        <FindingsTabs />
      </ContentWidth>
      <SummaryReader
      discoveryId={newest.discovery_id}
      // The version that was CHOSEN. A run can have a ready version and a
      // newer one still being written; asking for the run alone returns the
      // newest, which would hide the document this page picked.
      version={newest.version}
      versions={versions ?? []}
      versionsError={null}
      />
    </>
  );
}
