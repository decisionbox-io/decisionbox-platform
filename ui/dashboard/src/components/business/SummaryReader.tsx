'use client';

// An executive summary, open and ready to read (#519).
//
// The mobile client moved past a shelf of version numbers
// (`features/summaries/summaries_screen.dart`) and this follows it: the newest
// readable summary opens straight away, and the older ones are a date picker
// above it. "Newest" means the newest READABLE one — a run whose summary is
// still being written, or failed, would otherwise show a status page while a
// perfectly good document from last week sat one click away. When none is
// readable the newest opens anyway, so the reader sees what went wrong rather
// than an empty screen.
//
// The document itself is the enterprise Newspaper component, unchanged. Its
// citations deep-link to the full view's finding routes, and in business mode
// those are mapped back to /b/insights/{id} by the same businessDestination
// the shell and the middleware use — so a citation lands on the business
// screen for that finding without this view needing its own copy of the
// renderer.

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import Newspaper, { type PageId } from '@/components/execsummary/Newspaper';
import BusinessVideo from '@/components/business/BusinessVideo';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { indexKey, type SourceLookup } from '@/components/execsummary/citations';
import {
  execSummaryApi,
  type ExecutiveSummary,
  type VersionInfo,
} from '@/lib/exec-summary-api';
import { useBusiness } from '@/components/business/BusinessProvider';
import Link from 'next/link';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, SurfaceCard } from '@/components/business/kit';
import { businessDestination, businessRoutes } from '@/lib/business/routes';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/business/findings-api';
import { shortDate } from '@/lib/business/format';
import { useShownSummary } from '@/lib/usage-summary';
import type { BusinessFinding, InsightDoc, RecommendationDoc } from '@/lib/business/finding';
import { displayHeadline, insightToFinding, recommendationToFinding } from '@/lib/business/finding';

/** How many runs the picker offers. */
export const SUMMARY_HISTORY_LIMIT = 200;

/**
 * The newest summary worth opening: the newest one that is ready, and failing
 * that the newest there is, so a failure is visible rather than silent.
 */
export function newestReadable(versions: VersionInfo[]): VersionInfo | null {
  if (versions.length === 0) return null;
  return versions.find((v) => v.status === 'ready') ?? versions[0];
}

export default function SummaryReader({
  discoveryId,
  version,
  versions,
  versionsError,
  initialPage = 'lead',
}: {
  discoveryId: string;
  /** A specific version, or the latest when absent. */
  version?: number;
  /** Every version in the project, newest first — the picker's rows. */
  versions: VersionInfo[];
  versionsError: string | null;
  /** The section a link named, so a deep link lands where it pointed. */
  initialPage?: PageId;
}) {
  const { projectId, insights, recommendations, selectProject } = useBusiness();
  const router = useRouter();
  // The run's video briefing, where discovery videos are switched on.
  const { enabled: videoEnabled } = useFeatureEnabled('video-summary');
  const [summary, setSummary] = useState<ExecutiveSummary | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  // Which page of the document is open. Newspaper renders its own section
  // navigation as inert labels unless the caller holds this — without it a
  // reader could see the lead story and nothing else.
  const [page, setPage] = useState<PageId>(initialPage);
  // The picker shows the recent runs and offers the rest, rather than
  // dropping them.
  const [showAllRuns, setShowAllRuns] = useState(false);

  useEffect(() => {
    if (!discoveryId) return;
    let cancelled = false;
    execSummaryApi
      .get(discoveryId, version)
      .then((result) => {
        if (cancelled) return;
        setSummary(result.data);
        setStatus(result.status);
        setError(null);
        // A different document opens where the link pointed, or at its own
        // lead story.
        setPage(initialPage);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [discoveryId, version, nonce, initialPage]);

  // A link to a summary can arrive before this reader has a project: a
  // colleague's link, or a bookmark, on a deployment with more than one. The
  // document names the run's project and the server has already served it to
  // this reader, so it becomes the active one — the same thing the shell does
  // for a full-view link that names a project. Without it the screen reads
  // the document and then renders nothing, because everything below needs a
  // project to build its citations against.
  const adopt = summary?.project_id;
  useEffect(() => {
    if (projectId || !adopt) return;
    selectProject(adopt);
  }, [projectId, adopt, selectProject]);

  // The findings THIS run reported, which is what its citations point at. The
  // shell holds the project's newest 50 of each kind, so an older summary
  // cites findings that are simply not among them — and every one of those
  // citations would render as an unknown source. Read the way the full view
  // reads it, from the run itself.
  const [runFindings, setRunFindings] = useState<{
    runId: string;
    insights: BusinessFinding[];
    recommendations: BusinessFinding[];
  } | null>(null);
  useEffect(() => {
    if (!discoveryId) return;
    let cancelled = false;
    api
      .getDiscoveryById(discoveryId)
      .then((run) => {
        if (cancelled) return;
        setRunFindings({
          runId: discoveryId,
          insights: (run?.insights ?? []).map((doc) => insightToFinding(doc as InsightDoc)),
          recommendations: (run?.recommendations ?? []).map((doc) =>
            recommendationToFinding(doc as RecommendationDoc),
          ),
        });
      })
      // The document is still readable; the loaded findings resolve whichever
      // citations they can, and the rest name themselves.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [discoveryId]);

  // The run's own findings win; the shell's fill in anything it also knows.
  const lookup = useMemo(() => {
    const fromShell = buildLookup(insights.findings, recommendations.findings);
    if (!runFindings || runFindings.runId !== discoveryId) return fromShell;
    return { ...fromShell, ...buildLookup(runFindings.insights, runFindings.recommendations) };
  }, [insights.findings, recommendations.findings, runFindings, discoveryId]);

  // One row per run, opening the newest version of it a reader can actually
  // read. A run can carry a ready summary and a newer regeneration that
  // failed or is still being written; linking to the run alone would open
  // the regeneration and hide the document.
  const runs = latestReadablePerRun(versions);

  const shownRuns = showAllRuns ? runs : runs.slice(0, RUNS_SHOWN);
  const here = runs.findIndex((run) => run.discovery_id === discoveryId);
  const newerRun = here > 0 ? runs[here - 1] : null;
  const olderRun = here >= 0 && here < runs.length - 1 ? runs[here + 1] : null;
  // Whether the document that came back is this project's.
  const belongsHere = !summary?.project_id || !projectId || summary.project_id === projectId;
  const readable = Boolean(summary && belongsHere && status !== 202 && summary.status !== 'failed' && projectId);
  // Usage analytics (#539): this summary is on screen — the Summaries screen
  // shows the newest one without its id in the URL.
  useShownSummary(discoveryId, readable);

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="b-summary">
        {runs.length > 1 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {/* Newer and older, so a reader can walk the history without
                picking a date out of a row of them. The runs are newest
                first, so "older" is the next one along. */}
            <RunStep
              run={newerRun}
              label="Newer"
              icon={<IconChevronLeft size={15} />}
              testId="b-summary-newer"
              projectId={projectId ?? undefined}
            />
            <RunStep
              run={olderRun}
              label="Older"
              icon={<IconChevronRight size={15} />}
              testId="b-summary-older"
              projectId={projectId ?? undefined}
              trailingIcon
            />
            <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>Learning session:</span>
            {shownRuns.map((run) => {
              const active = run.discovery_id === discoveryId;
              return (
                <a
                  key={run.discovery_id}
                  href={businessRoutes.summary(run.discovery_id, run.version, undefined, projectId ?? undefined)}
                  data-testid={`b-summary-run-${run.discovery_id}`}
                  // The portal's small outline button; the one being read has
                  // the ink border and the pale blue, as its selections do.
                  className="dbx-b-btn dbx-b-btn-outline"
                  style={{
                    height: 32,
                    padding: '0 12px',
                    fontSize: 13,
                    ...(active ? { borderColor: 'var(--dbx-text-primary)', background: 'var(--dbx-surface-hover)' } : {}),
                  }}
                >
                  {shortDate(discoveryDate(run))}
                </a>
              );
            })}
            {/* The rest of the history, which was fetched either way — a run
                a reader cannot reach without knowing its discovery id is a
                summary they have lost. */}
            {runs.length > shownRuns.length && (
              <button
                type="button"
                onClick={() => setShowAllRuns(true)}
                data-testid="b-summary-more-runs"
                className="dbx-b-btn dbx-b-btn-link"
                style={{ fontSize: 13 }}
              >
                {runs.length - shownRuns.length} older
              </button>
            )}
          </div>
        )}

        {versionsError && <InlineError message={versionsError} testId="b-summary-versions-error" />}

        {error && <InlineError message={error} onRetry={() => setNonce((n) => n + 1)} testId="b-summary-error" />}

        {!summary && !error && <LoadingBlocks rows={3} height={140} />}

        {/* Read, but with no project to render it against and none named in
            it to adopt. Says so, rather than leaving an empty page. */}
        {summary && !projectId && !summary.project_id && (
          <EmptyState
            title="Pick a project first"
            description="This summary does not say which project it was written for, so there is nothing to read it against. Pick one from the sidebar."
            testId="b-summary-no-project"
          />
        )}

        {/* 202 is a placeholder being written: the document is on its way, not
            missing. Said plainly rather than rendered as an empty newspaper. */}
        {/* A summary is addressed by its run, and a run belongs to a
            project. Switching projects with one open re-reads the same run —
            so it is checked rather than rendered under a project it is not
            from, with citations built against the wrong one. */}
        {summary && projectId && summary.project_id && summary.project_id !== projectId && (
          <EmptyState
            title="That summary belongs to another project"
            description="It was written for a different project's learning session. Open this project's summaries instead."
            action={
              <Link href={businessRoutes.summaries} className="dbx-b-btn dbx-b-btn-primary">
                This project&apos;s summaries
              </Link>
            }
            testId="b-summary-other-project"
          />
        )}

        {/* The API answers 200 with `status: failed` and a reason. Rendering
            the document anyway produces an empty newspaper that explains
            nothing. */}
        {summary && belongsHere && summary.status === 'failed' && (
          <EmptyState
            title="This summary could not be written"
            description={summary.error || 'The learning session that produces it did not finish. The next one will try again.'}
            testId="b-summary-failed"
          />
        )}

        {summary && belongsHere && status === 202 && (
          <EmptyState
            title="This summary is being written"
            description="It is written after a learning session finishes. Come back in a few minutes."
            testId="b-summary-generating"
          />
        )}

        {readable && summary && projectId && (
          <SurfaceCard padding={0}>
            {/* The newspaper is a desktop document layout — its lead page is a
                1fr + 320px grid — so on a phone it is wider than the screen.
                It gets its own scroll container rather than being made
                responsive here: it is the full view's component too, and the
                business view is an option beside that view, not a restyling
                of it. The page itself never scrolls sideways.

                `dbx-b-embed` is what makes it follow this view's theme. The
                renderer draws from the dashboard's `--db-*` tokens, which are
                one light palette with no dark column — so in dark mode the
                document opened as a sheet of white paper in a dark room. The
                class maps those names onto this view's palette for this
                subtree only; the dashboard's own copy of the document is
                untouched. Same device the Ask panel and the Markdown body
                already use. */}
            {videoEnabled && <BusinessVideo discoveryId={discoveryId} />}
            <div
              className="dbx-b-embed"
              style={{ overflowX: 'auto', borderRadius: 'var(--dbx-radius-lg)' }}
              onClickCapture={keepCitationsInside(router, setPage)}
            >
              <Newspaper
                projectId={projectId}
                discoveryId={discoveryId}
                summary={summary}
                lookup={lookup}
                page={page}
                onPageChange={setPage}
              />
            </div>
          </SurfaceCard>
        )}
      </div>
    </ContentWidth>
  );
}

/** The citation map: which finding each `{{I:id}}` token points at. */
export function buildLookup(
  insights: BusinessFinding[],
  recommendations: BusinessFinding[],
): SourceLookup {
  const out: SourceLookup = {};
  for (const finding of [...insights, ...recommendations]) {
    const citation = { id: finding.id, type: finding.kind } as const;
    out[indexKey(citation)] = {
      id: finding.id,
      type: finding.kind,
      name: displayHeadline(finding),
      severity: finding.kind === 'insight' ? finding.severity : undefined,
      description: finding.description || undefined,
    };
  }
  return out;
}

/**
 * Keeps a citation inside the business view.
 *
 * The newspaper is the full view's renderer and builds the full view's
 * finding URLs. In business mode the middleware maps those back, but /b is
 * reachable without the mode cookie — a direct link, a bookmark — and then a
 * citation would open the full dashboard from inside a view that is supposed
 * to be read-only.
 *
 * Intercepted here rather than by threading a link resolver through a
 * thousand-line renderer the full view also uses: one handler, in the
 * business view's own file, that rewrites exactly the links
 * `businessDestination` already knows how to map.
 *
 * What that costs, deliberately: the anchor's own href stays the full view's,
 * so a middle-click or a copied link address goes there. With the view turned
 * on — which is how a reader gets here — the middleware maps that address
 * back on arrival, so the only case left is a link copied out of a /b page
 * opened without the preference, and it lands on the full view's page for the
 * same finding. The alternative is a resolver passed through every component
 * of the renderer (90-odd call sites, shared with the full view), and a
 * half-threaded one would make some citations business links and some not.
 */
function keepCitationsInside(router: AppRouterInstance, openPage: (page: PageId) => void) {
  return (event: React.MouseEvent<HTMLDivElement>) => {
    // Leave a modified click alone: it is the reader asking for a new tab.
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const anchor = (event.target as HTMLElement | null)?.closest('a');
    const href = anchor?.getAttribute('href');
    if (!href) return;
    // "Continued on …" — the document's own section link, written as a bare
    // query (`?page=slug`). Followed as a link it would reload this screen
    // with a query the summaries INDEX does not read, and on a versioned
    // address it would drop the version and open a different document. It is
    // navigation within the document, so it is handled as such.
    if (href.startsWith('?page=')) {
      event.preventDefault();
      openPage(decodeURIComponent(href.slice('?page='.length)) as PageId);
      return;
    }
    if (!href.startsWith('/projects/')) return;
    const [path, search] = href.split('?');
    const destination = businessDestination(path, search ? `?${search}` : '');
    if (!destination.mapped) return;
    event.preventDefault();
    // Naming the project the citation's path named, as the middleware
    // does on the same mapping: the address a reader then copies, or
    // reloads after another tab moved the shared cookie, otherwise looks
    // the finding up somewhere else.
    const to = destination.projectId && !destination.url.includes('p=')
      ? destination.url
        + (destination.url.includes('?') ? '&' : '?')
        + `p=${encodeURIComponent(destination.projectId)}`
      : destination.url;
    router.push(to);
  };
}

/** One step to the next or previous discovery run's summary. */
function RunStep({
  run,
  label,
  icon,
  testId,
  projectId,
  trailingIcon = false,
}: {
  run: VersionInfo | null;
  label: string;
  icon: React.ReactNode;
  testId: string;
  /** On the link, so it opens the run's own project. */
  projectId?: string;
  trailingIcon?: boolean;
}) {
  // The portal's small outline button.
  const style: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    height: 32,
    padding: '0 12px',
    borderRadius: 'var(--dbx-radius)',
    border: '1px solid var(--dbx-border-strong)',
    background: 'var(--dbx-surface)',
    fontSize: 13,
    fontWeight: 600,
    textDecoration: 'none',
    color: run ? 'var(--dbx-text-primary)' : 'var(--dbx-text-tertiary)',
    opacity: run ? 1 : 0.5,
  };
  const body = trailingIcon ? (<>{label}{icon}</>) : (<>{icon}{label}</>);
  if (!run) {
    return <span style={style} aria-disabled data-testid={`${testId}-end`}>{body}</span>;
  }
  return (
    <Link
      href={businessRoutes.summary(run.discovery_id, run.version, undefined, projectId ?? undefined)}
      title={shortDate(discoveryDate(run))}
      data-testid={testId}
      style={style}
    >
      {body}
    </Link>
  );
}

/** How many runs the picker shows before offering the rest. */
const RUNS_SHOWN = 12;

/**
 * One row per run — the newest version of each that is READY, falling back to
 * its newest version when none is, so a run whose summary failed is still
 * reachable and still says what went wrong.
 */
export function latestReadablePerRun(versions: VersionInfo[]): VersionInfo[] {
  const best = new Map<string, VersionInfo>();
  for (const version of versions) {
    const current = best.get(version.discovery_id);
    if (!current) {
      best.set(version.discovery_id, version);
      continue;
    }
    const better =
      current.status === 'ready'
        ? version.status === 'ready' && version.version > current.version
        : version.status === 'ready' || version.version > current.version;
    if (better) best.set(version.discovery_id, version);
  }
  // Newest RUN first, which is not the order the versions arrived in: the API
  // orders them by when the document was written, so regenerating a summary
  // for last month's run puts that run at the top — and "Older" would then
  // open a newer discovery than the one on screen.
  return [...best.values()].sort(
    (a, b) => discoveryDate(b).getTime() - discoveryDate(a).getTime(),
  );
}

/**
 * When a run happened, from its id. The first four bytes of a Mongo ObjectID
 * are the Unix seconds the document was created, so the date comes off the id
 * itself rather than a per-row join against the discoveries collection.
 */
export function discoveryDate(run: VersionInfo): Date {
  const seconds = parseInt(run.discovery_id.slice(0, 8), 16);
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date(run.generated_at);
  return new Date(seconds * 1000);
}
