'use client';

// The project overview (#519): what the learning sessions found, for everyone
// in the project — the totals, insight health, and the latest session's picks
// for this reader under "Needs your attention" and "What to do next". On the
// Findings page under "Project overview" (the business UI redesign, Can 21
// Dec 2026), and on Home where a deployment has no bots.
//
// THE RULE THAT MAKES THE NUMBERS WORK: every number opens exactly what it
// counted. One severity, not a group; the checked insights, not all of them. A
// number that groups severities cannot lead anywhere true — "10 need
// attention" over critical + high, opening the list filtered to critical,
// shows nothing at all when all ten are high.

import { useMemo } from 'react';
import Link from 'next/link';
import { useBusiness } from '@/components/business/BusinessProvider';
import FindingCard from '@/components/business/findings/FindingCard';
import SeverityBreakdown from '@/components/business/findings/SeverityBreakdown';
import { severityStyle } from '@/components/business/findings/severity';
import { businessRoutes } from '@/lib/business/routes';
import { isChecked } from '@/lib/business/finding-filter';
import { byPriority, forYou, worstWithFindings, type BusinessFinding } from '@/lib/business/finding';
import { countIsFloor, countIsLoadedOnly, isExact } from '@/lib/business/finding-set';
import type { FindingSet } from '@/lib/business/finding-set';
import { compactCount } from '@/lib/business/format';
import { useReadSet } from '@/lib/readState';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePersonalOrder, useTeamBots } from '@/components/business/bots/useBots';

/** How many findings each pick list shows. */
const HIGHLIGHT_COUNT = 3;

const sectionTitle: React.CSSProperties = {
  margin: 0,
  fontSize: 18,
  letterSpacing: '-0.035em',
  color: 'var(--dbx-text-primary)',
};

/**
 * What the learning sessions found, for everyone in the project: the totals,
 * insight health, and the latest session's picks for this reader. On the
 * Findings page under "Project overview", and on Home without bots.
 */
export default function ProjectOverview() {
  const { projectId, insights, recommendations, errorFor, threads } = useBusiness();
  // The reader's own topics, from their profile, come first among the
  // insights that need attention: "Needs your attention" means theirs.
  const { enabled: botsOn } = useFeatureEnabled('bots');
  const team = useTeamBots(projectId, botsOn);
  const mine = useMemo(
    () => new Set((team?.team ?? []).filter((t) => t.mine).map((t) => t.area_id)),
    [team],
  );
  // And what the latest learning session found, in the order a fast model put
  // it for this person from their profile, ahead of everything else.
  const order = usePersonalOrder(projectId, botsOn);
  if (!projectId) return null;
  const pickedInsights = (order?.insight_ids.length ?? 0) > 0;
  const pickedRecs = (order?.recommendation_ids.length ?? 0) > 0;
  const insightList = insights.findings;
  const recList = recommendations.findings;

  return (
    <div data-testid="b-project-overview" style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
      <StatTiles
        insights={insights}
        recommendations={recommendations}
        chats={threads}
        insightsFailed={Boolean(errorFor('insight'))}
        recommendationsFailed={Boolean(errorFor('recommendation'))}
      />

      {insightList.length > 0 && (
        <div style={{ fontSize: 15, color: 'var(--dbx-text-secondary)' }}>
          <span style={{ fontWeight: 600, color: 'var(--dbx-text-primary)', marginRight: 10 }}>Insight health</span>
          <SeverityBreakdown findings={insightList} />
          {/* The counts divide up the insights IN HAND, and counts that do
              not say so are read as the project. Keyed on exactness rather
              than on whether pages remain: a set that finished paging can
              still be missing rows. */}
          {!isExact(insights) && (
            <p style={{ margin: '6px 0 0', fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>{scopeNote(insights)}</p>
          )}
        </div>
      )}

      {/* A merged count carries no "+" — across requests it is not a bound in
          either direction — so without this the numbers would read "what is
          loaded" exactly like a confirmed total. */}
      {(countIsLoadedOnly(insights) || countIsLoadedOnly(recommendations)) && (
        <p style={{ margin: 0, fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>
          Counts cover what has been loaded, not the whole project.
        </p>
      )}

      {insightList.length > 0 && (
        <Highlights
          title="Needs your attention"
          subtitle={
            pickedInsights
              ? 'Picked for you from the latest learning session'
              : mine.size > 0
                ? 'Your topics first, then the highest priority'
                : 'The highest-priority insights right now'
          }
          actionLabel="All insights"
          actionHref={businessRoutes.insights}
          findings={forYou(insightList, order?.insight_ids, mine).slice(0, HIGHLIGHT_COUNT)}
          projectId={projectId}
          kind="insight"
        />
      )}

      {recList.length > 0 && (
        <Highlights
          title="What to do next"
          subtitle={pickedRecs ? 'Picked for you from the latest learning session' : 'Top recommendations by priority'}
          actionLabel="All recommendations"
          actionHref={businessRoutes.recommendations}
          findings={forYou(recList, order?.recommendation_ids, new Set(), byPriority).slice(0, HIGHLIGHT_COUNT)}
          projectId={projectId}
          kind="recommendation"
        />
      )}
    </div>
  );
}

/** What the scope note says, which depends on how the set was assembled. */
function scopeNote(set: FindingSet): string {
  const loaded = set.findings.length;
  if (set.complete) return `Across the ${loaded} loaded.`;
  // "newest" only for one clean page: an unreadable row may have BEEN the
  // newest, and a merged set can have had a finding inserted between its
  // requests.
  if (set.unreadable > 0 || set.pages > 1) {
    return `Across the ${loaded} loaded. Open Insights to load the rest.`;
  }
  return `Across the newest ${loaded}. Open Insights to load the rest.`;
}

// --- The totals -------------------------------------------------------------

function StatTiles({
  insights,
  recommendations,
  chats,
  insightsFailed,
  recommendationsFailed,
}: {
  insights: FindingSet;
  recommendations: FindingSet;
  chats: { id: string }[] | null;
  /** Whichever list could not be read: its number is not shown at all,
   *  because "0 insights" about a request that failed is a lie a reader
   *  cannot see through. */
  insightsFailed: boolean;
  recommendationsFailed: boolean;
}) {
  const insightList = insights.findings;
  const recList = recommendations.findings;
  // Every number below is counted out of the findings LOADED: the list
  // endpoint pages at 50 and there is no count endpoint, so until the whole
  // set is in hand each one is a floor — which has to show, or a project with
  // 300 insights reads as a project with 50.
  const partialInsights = countIsFloor(insights);
  const partialRecs = countIsFloor(recommendations);

  const worst = worstWithFindings(insightList);
  const worstStyle = severityStyle(worst);
  const worstCount = insightList.filter((f) => f.severity === worst).length;
  const critical = insightList.filter((f) => f.severity === 'critical').length;
  const topPriority = recList.filter((f) => f.priority === 1).length;
  // The same predicate the Checked list filters by, so the number and the
  // list it opens cannot disagree about which findings held up.
  const checked = insightList.filter(isChecked).length;
  const anyChecked = insightList.some((f) => Boolean(f.validation));

  const tiles: StatTileProps[] = [
    {
      tileKey: 'insights',
      value: insightList.length,
      atLeast: partialInsights,
      unknown: insightsFailed,
      label: 'Insights',
      caption: critical === 0 ? undefined : `${critical}${partialInsights ? '+' : ''} critical`,
      href: businessRoutes.insights,
    },
    {
      tileKey: 'worst',
      value: worstCount,
      atLeast: partialInsights,
      unknown: insightsFailed,
      label: worstStyle.label,
      caption: 'Highest priority first',
      href: businessRoutes.insightsBySeverity(worst),
    },
    {
      tileKey: 'recommendations',
      value: recList.length,
      atLeast: partialRecs,
      unknown: recommendationsFailed,
      label: 'Recommendations',
      caption: topPriority === 0 ? undefined : `${topPriority}${partialRecs ? '+' : ''} top priority`,
      href: businessRoutes.recommendations,
    },
    anyChecked
      ? {
          tileKey: 'checked',
          value: checked,
          atLeast: partialInsights,
          unknown: insightsFailed,
          label: 'Checked',
          caption: 'Backed by your data',
          // Filtered, not the whole list: this counts the insights whose
          // claims held up against the warehouse.
          href: businessRoutes.insightsChecked,
        }
      : {
          tileKey: 'chats',
          value: chats?.length ?? 0,
          label: 'Conversations',
          href: businessRoutes.threads,
        },
  ];

  return (
    <div
      data-testid="b-stat-tiles"
      style={{
        display: 'grid',
        gap: '14px 24px',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))',
      }}
    >
      {tiles.map((tile) => (
        <StatTile key={tile.tileKey} {...tile} />
      ))}
    </div>
  );
}

interface StatTileProps {
  /** Not `key`: React consumes that, and the tile needs it for its test id. */
  tileKey: string;
  value: number;
  /** The value is a lower bound, not a total. Rendered as a trailing "+". */
  atLeast?: boolean;
  /** The request for these failed, so there is no number to show. */
  unknown?: boolean;
  label: string;
  caption?: string;
  href: string;
}

/** A number, what it counts, and the list it opens. */
function StatTile({ value, atLeast, unknown, label, caption, href, tileKey }: StatTileProps) {
  return (
    <Link href={href} data-testid={`b-tile-${tileKey}`} className="dbx-b-quiet" style={{ display: 'block', color: 'inherit', textDecoration: 'none' }}>
      <span style={{ display: 'block', fontSize: 23, fontWeight: 600, lineHeight: 1.2, color: 'var(--dbx-text-primary)' }}>
        {unknown ? '—' : compactCount(value)}
        {unknown || !atLeast ? '' : '+'}
      </span>
      <span style={{ display: 'block', fontSize: 15, color: 'var(--dbx-text-primary)' }}>{label}</span>
      {caption && <span style={{ display: 'block', fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>{caption}</span>}
    </Link>
  );
}

// --- Sections ---------------------------------------------------------------

function Highlights({
  title,
  subtitle,
  actionLabel,
  actionHref,
  findings,
  projectId,
  kind,
}: {
  title: string;
  subtitle: string;
  actionLabel: string;
  actionHref: string;
  findings: BusinessFinding[];
  projectId: string;
  kind: 'insight' | 'recommendation';
}) {
  const readSet = useReadSet(projectId, kind);
  return (
    <section data-testid={`b-highlights-${kind}`}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <h3 style={{ ...sectionTitle, flex: 1 }}>{title}</h3>
        <Link href={actionHref} className="dbx-b-link" style={{ fontSize: 15 }}>
          {actionLabel}
        </Link>
      </div>
      <p style={{ margin: '2px 0 12px', fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>{subtitle}</p>
      <div className="dbx-b-panel dbx-b-rows">
      {findings.map((finding) => (
        <FindingCard
          key={finding.id}
          finding={finding}
          compact
          unread={!readSet.has(finding.id)}
          href={
            finding.kind === 'insight'
              ? businessRoutes.insight(finding.id, projectId)
              : businessRoutes.recommendation(finding.id, projectId)
          }
        />
      ))}
      </div>
    </section>
  );
}
