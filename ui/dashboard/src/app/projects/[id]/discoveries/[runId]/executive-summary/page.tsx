'use client';

/**
 * Executive Summary page route.
 *
 *   /projects/{id}/discoveries/{runId}/executive-summary[?page=...&version=N]
 *
 * Renders the newspaper-style report. Polls the API while the
 * document is still compiling. Admins can regenerate; viewers can
 * read.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Alert, Button, Group, Loader, Stack, Select } from '@mantine/core';
import { IconAlertTriangle, IconRefresh, IconClock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { RunErrorIndicator } from '@/components/common/RunErrorIndicator';
import { useRole } from '@/lib/role';
import { api, type Insight, type Recommendation } from '@/lib/api';
import { execSummaryApi, type ExecutiveSummary, type VersionInfo } from '@/lib/exec-summary-api';
import Newspaper, { LEAD_PAGE, type PageId } from '@/components/execsummary/Newspaper';
import { type SourceEntry, type SourceLookup, indexKey } from '@/components/execsummary/citations';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import VideoBriefing from '@/components/execsummary/VideoBriefing';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { useShownSummary } from '@/lib/usage-summary';
import { usePermissions } from '@/components/PermissionProvider';

// newspaper.css is imported by the route-segment layout.tsx so the
// global stylesheet hangs off a Next.js Server Component entry
// point rather than a Client Component. Importing it here would
// raise a build-time error on App Router strictness checks.

// pollIntervalMs is how often the page re-fetches a generating
// summary. 2 seconds matches the dashboard's other polling clients
// (run steps, schema-index progress) so the user sees the same
// responsiveness across the product.
const POLL_INTERVAL_MS = 2000;

// Loaded packages the fetched summary alongside the per-discovery
// insight + recommendation lookup. Tracked separately from the
// component's loading state so the renderer never sees a half-built
// document.
interface Loaded {
  summary: ExecutiveSummary;
  lookup: SourceLookup;
  versions: VersionInfo[];
}

export default function ExecutiveSummaryPage(): React.JSX.Element {
  const { id: projectId, runId } = useParams<{ id: string; runId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const role = useRole();
  const canRegenerate = role.isAdmin;

  // Executive Summaries is plan/license-gated. When the deployment isn't
  // entitled, render the upgrade page instead of firing get() (which would
  // dead-end at the unregistered route's 404). Availability comes from the
  // shared capability map.
  const { enabled: execEnabled, loading: capsLoading } = useFeatureEnabled('executive-summary');
  // Discovery videos are switched on per customer; off, the page has no player.
  const { enabled: videoEnabled } = useFeatureEnabled('video-summary');
  // Reading it is the execsummary.view permission (regenerating stays admin).
  const { can, loading: permsLoading } = usePermissions();
  const mayView = can('execsummary.view', 'viewer');

  const requestedVersion = useMemo<number | undefined>(() => {
    const v = searchParams.get('version');
    if (!v) return undefined;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }, [searchParams]);

  const page = useMemo<PageId>(() => searchParams.get('page') ?? LEAD_PAGE, [searchParams]);

  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [regenBusy, setRegenBusy] = useState(false);
  // reloadNonce is a counter the polling effect watches so
  // onRegenerate can force a fresh fetch even when fetchData's
  // identity hasn't changed. Without it, calling regenerate while
  // already on "latest" (no ?version) leaves the page stuck on the
  // spinner — the effect's deps stay equal and the tick never
  // re-fires.
  const [reloadNonce, setReloadNonce] = useState(0);

  // Fetches the summary + ancillary data. Returns the loaded payload
  // and the HTTP status so the caller can decide whether to keep
  // polling (202 → still compiling).
  //
  // Cancellation is via the caller's `cancelled` ref, not an
  // AbortSignal — the community `api` client doesn't accept a
  // signal so an AbortController here would only short-circuit the
  // state update (the in-flight requests would still complete in
  // the background). The simpler ref-flag matches that real
  // behaviour and avoids implying requests are being cancelled.
  const fetchData = useCallback(async (): Promise<{ loaded: Loaded; status: number }> => {
    const [summaryRes, discovery, versions] = await Promise.all([
      execSummaryApi.get(runId, requestedVersion),
      api.getDiscoveryById(runId).catch(() => null),
      execSummaryApi.versions(runId).catch(() => [] as VersionInfo[]),
    ]);
    const lookup = buildLookup(discovery?.insights ?? [], discovery?.recommendations ?? []);
    return {
      loaded: { summary: summaryRes.data, lookup, versions },
      status: summaryRes.status,
    };
  }, [runId, requestedVersion]);

  // Initial load + poll loop. Re-fires every POLL_INTERVAL_MS while
  // the summary is `generating`; clears as soon as it reaches a
  // terminal state.
  useEffect(() => {
    // Hold off until the capability map resolves, and never fetch when the
    // feature isn't entitled — the not-entitled render branch below handles it.
    // Nor for a role that may not read it: the no-access branch handles that.
    if (capsLoading || !execEnabled || permsLoading || !mayView) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const tick = async () => {
      try {
        const result = await fetchData();
        if (cancelled) return;
        setLoaded(result.loaded);
        setError(null);
        setLoading(false);

        if (result.loaded.summary.status === 'generating') {
          timer = setTimeout(tick, POLL_INTERVAL_MS);
        }
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        setError(messageOf(err));
      }
    };
    tick();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [fetchData, reloadNonce, execEnabled, capsLoading, permsLoading, mayView]);

  const onPageChange = useCallback(
    (next: PageId) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set('page', String(next));
      router.replace(`?${params.toString()}`, { scroll: false });
    },
    [router, searchParams],
  );

  const onVersionChange = useCallback(
    (next: string | null) => {
      const params = new URLSearchParams(searchParams.toString());
      if (!next || next === 'latest') {
        params.delete('version');
      } else {
        params.set('version', next);
      }
      router.replace(`?${params.toString()}`, { scroll: false });
    },
    [router, searchParams],
  );

  const onRegenerate = useCallback(async () => {
    if (!canRegenerate) return;
    setRegenBusy(true);
    setError(null);
    try {
      await execSummaryApi.regenerate(runId);
      // After triggering, drop any pinned ?version so the page
      // shows the new in-flight version.
      const params = new URLSearchParams(searchParams.toString());
      params.delete('version');
      router.replace(`?${params.toString()}`, { scroll: false });
      // Bump reloadNonce to force the polling effect to re-run.
      // The URL change above doesn't always alter fetchData's
      // identity (deleting ?version when already on latest is a
      // no-op), so without this the effect's deps stay equal and
      // the spinner stalls.
      setLoading(true);
      setLoaded(null);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setRegenBusy(false);
    }
  }, [canRegenerate, runId, router, searchParams]);

  // Usage analytics (#539): a summary the person can actually read is on
  // screen — not while it loads, is being written or failed.
  useShownSummary(runId, Boolean(loaded && !error && loaded.summary.status === 'ready'));

  const breadcrumb = useMemo(
    () => [
      { label: 'Discoveries', href: `/projects/${projectId}/discoveries` },
      { label: 'Run', href: `/projects/${projectId}/discoveries/${runId}` },
      { label: 'Executive Summary' },
    ],
    [projectId, runId],
  );

  if (!capsLoading && !execEnabled) {
    return (
      <Shell fullWidth breadcrumb={breadcrumb}>
        <FeatureUpgrade featureKey="executive-summary" />
      </Shell>
    );
  }

  if (!permsLoading && !mayView) {
    return (
      <Shell fullWidth breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconAlertTriangle size={16} />} data-testid="exec-summary-no-access">
          Your role cannot view executive summaries.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell fullWidth breadcrumb={breadcrumb}>
      <Stack gap="md">
        {loading && !loaded && (
          <div style={loadingBoxStyle}>
            <Loader size="md" />
            <p style={{ marginTop: 12, color: 'var(--db-text-secondary)' }}>Loading executive summary…</p>
          </div>
        )}

        {error && (
          <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Failed to load executive summary">
            {error}
          </Alert>
        )}

        {loaded && (
          <Stack gap="sm">
            <ToolbarRow
              loaded={loaded}
              canRegenerate={canRegenerate}
              regenBusy={regenBusy}
              onRegenerate={onRegenerate}
              onVersionChange={onVersionChange}
              requestedVersion={requestedVersion}
            />

            {loaded.summary.status === 'generating' && (
              <Alert color="blue" icon={<IconClock size={16} />} title="Compiling executive summary">
                The executive summary is being assembled by the model. This page refreshes automatically every couple of seconds — no need to reload.
              </Alert>
            )}
            {loaded.summary.status === 'failed' && (
              <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Generation failed">
                {/* Keep the short, human-readable failure message inline, but
                    collapse the raw model error (e.g. an output-truncation or
                    context-length dump) behind the same warning indicator used
                    for discovery run errors — click to expand it in a
                    scrollable popover instead of dumping it into the report. */}
                <Group gap={6} align="center">
                  <span>
                    The executive summary could not be generated.
                    {canRegenerate ? ' Try regenerating to get a fresh report.' : ''}
                  </span>
                  <RunErrorIndicator errors={loaded.summary.error} label="Executive summary generation error" />
                </Group>
              </Alert>
            )}

            {videoEnabled && <VideoBriefing discoveryId={runId} canRegenerate={canRegenerate} />}

            <Newspaper
              projectId={projectId}
              discoveryId={runId}
              summary={loaded.summary}
              lookup={loaded.lookup}
              page={page}
              onPageChange={onPageChange}
            />
          </Stack>
        )}
      </Stack>
    </Shell>
  );
}

function ToolbarRow({
  loaded,
  canRegenerate,
  regenBusy,
  onRegenerate,
  onVersionChange,
  requestedVersion,
}: {
  loaded: Loaded;
  canRegenerate: boolean;
  regenBusy: boolean;
  onRegenerate: () => void;
  onVersionChange: (next: string | null) => void;
  requestedVersion: number | undefined;
}) {
  const versionOptions = useMemo(() => {
    const opts = loaded.versions.map((v) => ({
      value: String(v.version),
      label: `v${v.version} · ${v.status} · ${v.language} · ${new Date(v.generated_at).toLocaleString()}`,
    }));
    return [{ value: 'latest', label: 'Latest' }, ...opts];
  }, [loaded.versions]);

  const currentValue = requestedVersion ? String(requestedVersion) : 'latest';

  return (
    <Group justify="space-between" align="center">
      <Select
        label="Version"
        data={versionOptions}
        value={currentValue}
        onChange={onVersionChange}
        style={{ minWidth: 320 }}
        size="sm"
        comboboxProps={{ withinPortal: true }}
      />
      {canRegenerate && (
        <Button
          leftSection={<IconRefresh size={16} />}
          onClick={onRegenerate}
          loading={regenBusy}
          variant="light"
          size="sm"
        >
          Regenerate
        </Button>
      )}
    </Group>
  );
}

// buildLookup turns the discovery's full insight + recommendation
// lists into a citation lookup table keyed by `type::id`.
function buildLookup(insights: Insight[], recs: Recommendation[]): SourceLookup {
  const out: SourceLookup = {};
  for (const ins of insights) {
    const entry: SourceEntry = {
      id: ins.id,
      type: 'insight',
      name: ins.name,
      severity: ins.severity,
      analysisArea: ins.analysis_area,
      description: ins.description,
    };
    out[indexKey({ type: 'insight', id: ins.id })] = entry;
  }
  for (const rec of recs) {
    const entry: SourceEntry = {
      id: rec.id,
      type: 'recommendation',
      name: rec.title,
      description: rec.description,
    };
    out[indexKey({ type: 'recommendation', id: rec.id })] = entry;
  }
  return out;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

const loadingBoxStyle: React.CSSProperties = {
  padding: '64px 0',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'var(--db-bg-white)',
  border: '1px solid var(--db-border-default)',
  borderRadius: 12,
};
