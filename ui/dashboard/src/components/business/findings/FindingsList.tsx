'use client';

// Insights or recommendations for the active project (#519): the first two
// tabs of Findings (the business UI redesign, Can 21 Dec 2026).
//
// One screen for both kinds. From the top: the Findings header and tabs, one
// line of counts, each a link to just those findings, the search box,
// then how to order and narrow the list — "For you" or "By priority", the
// topics, the filters, Cards or List — and the findings themselves, as cards
// (the default) or the table's rows, grouped in the order people read them (`readingGroups`): "Act now · Supported" first,
// anything the evidence check rejected last.
//
// Every count is scoped to what has been LOADED, and the wording changes with
// how it was loaded. A count with a page unfetched is a floor, and says so.

import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { IconCheck, IconChevronDown } from '@tabler/icons-react';
import { InsightSearch } from '@/components/business/findings/InsightSearch';
import { usePathname, useSearchParams } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePersonalOrder, useTeamBots } from '@/components/business/bots/useBots';
import FindingCard, { FindingsTableHead } from '@/components/business/findings/FindingCard';
import FindingTile from '@/components/business/findings/FindingTile';
import FindingsTabs from '@/components/business/findings/FindingsTabs';
import { findingBotLookup } from '@/components/business/findings/findingBots';
import { priorityStyle, severityStyle } from '@/components/business/findings/severity';
import { priorityMeta } from '@/components/scoring/priorityMeta';
import {
  CardGrid,
  ContentWidth,
  EmptyState,
  InlineError,
  LoadingBlocks,
  NoProjectSelected,
  ViewSwitch,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import {
  TRIAGE_SEVERITIES,
  byRanking,
  byPriority,
  kindPlural,
  kindSingular,
  readingGroups,
  resolveRecommendationArea,
  type BusinessFinding,
  type FindingKind,
} from '@/lib/business/finding';
import { countIsFloor, isExact, type FindingSet } from '@/lib/business/finding-set';
import { count, label as toLabel, relativeDate } from '@/lib/business/format';
import { useReadSet } from '@/lib/readState';
import { readLastOpened } from '@/lib/business/last-read';
import { useListView } from '@/lib/business/view-choice';
import {
  ATTENTION,
  NO_FILTER,
  filterQuery,
  isChecked,
  needsAttention,
  isFiltered,
  withFilter,
  matchesFilter,
  readFindingFilter,
  type FindingFilter,
} from '@/lib/business/finding-filter';

export default function FindingsList({ kind }: { kind: FindingKind }) {
  const { projectId } = useBusiness();
  // The body is a separate component so that NOTHING scoped to a project —
  // the read-mark store included — runs before there is one. Calling
  // useReadSet with an empty id asked the server for /projects//reads, which
  // is a 500 and a console error on every screen with no project picked.
  if (!projectId) {
    return (
      <NoProjectSelected>Pick a project from the sidebar and its findings will appear here.</NoProjectSelected>
    );
  }
  return <FindingsListBody kind={kind} projectId={projectId} />;
}

function FindingsListBody({ kind, projectId }: { kind: FindingKind; projectId: string }) {
  const {
    insights,
    recommendations,
    loadingFor,
    errorFor,
    retryFor,
    reloadFindings,
    loadMore,
  } = useBusiness();
  // This list's own request, both ways: the other endpoint is a different
  // screen, and neither its failure nor its slowness says anything about
  // whether these findings are here.
  const findingsError = errorFor(kind);
  const findingsLoading = loadingFor(kind);
  const set = kind === 'insight' ? insights : recommendations;
  const params = useSearchParams();
  const pathname = usePathname();

  // The entry points: the home's severity tile and Checked tile, and search's
  // "explore by area". Adopted AS A SET on every change of the query string —
  // filter by filter, arriving from an area card left the previous Checked
  // filter on and the list hiding everything unchecked.
  //
  // Read with the same parser that writes them onto a card's link, so the
  // Back link from a finding restores the list the reader left.
  const fromUrl = readFindingFilter(params);
  const [severity, setSeverity] = useState<string | null>(fromUrl.severity);
  const [priority, setPriority] = useState<number | null>(fromUrl.priority);
  const [area, setArea] = useState<string | null>(fromUrl.area);
  const [checked, setChecked] = useState(fromUrl.checked);
  // One learning session's findings: a Team Bot's "See all". Set by the
  // link, cleared here; there is no chip to pick one.
  const [run, setRun] = useState<string | null>(fromUrl.run);
  const incoming = filterQuery(fromUrl);
  const [adopted, setAdopted] = useState(incoming);
  if (adopted !== incoming) {
    setAdopted(incoming);
    setSeverity(fromUrl.severity);
    setPriority(fromUrl.priority);
    setArea(fromUrl.area);
    setChecked(fromUrl.checked);
    setRun(fromUrl.run);
  }

  // And written back, so the two ways out of a finding agree. A card's link
  // already carries the filter, so the detail screen's own Back goes to the
  // filtered list — but the browser's Back returns to this screen's history
  // entry, and with the chips held only in state that entry was the whole
  // list. One of the two ways back dropped the reader's filter.
  //
  // `replaceState`, not a router navigation, and not a push.
  //
  // Not a push because a chip is a refinement of the list the reader is on,
  // not a place they travelled to: pushing would make Back undo filters one
  // at a time instead of leaving the list.
  //
  // And not `router.replace` because that is a transition carrying its own
  // address: under load the chips and the query string took turns
  // overwriting each other, and clearing the filters restored them from a
  // navigation that had been in flight since the click before — seen as a
  // list that would not unfilter. The native call changes the address with
  // no transition to arrive late, so the only address anything can read
  // back is the current one.
  const chosen = filterQuery({ severity, priority, area, checked, run });
  useEffect(() => {
    if (chosen === incoming) return;
    // Against the LIVE address, which is what the write would change.
    // Remembering the last value written instead looked the same and was
    // not: leaving the list and coming back to pick the same filter found
    // the guard still holding it, so the chips filtered and the address
    // did not — and Back from a finding lost the filter again.
    // Everything else in the address stays — above all the project a
    // mirrored link named, which a whole-query rewrite was dropping.
    const next = withFilter(params, { severity, priority, area, checked, run });
    if (window.location.search === next) return;
    window.history.replaceState(null, '', `${pathname}${next}`);
  }, [chosen, incoming, pathname, params, severity, priority, area, checked, run]);


  // A recommendation carries no analysis area of its own — it is the area of
  // the insights it came from, so the lookup needs the insights loaded.
  const insightsById = useMemo(
    () => new Map(insights.findings.map((f) => [f.id, f])),
    [insights.findings],
  );
  const withAreas = useMemo(() => {
    if (kind === 'insight') return set.findings;
    return set.findings.map((finding) => ({
      ...finding,
      analysisArea: resolveRecommendationArea(finding, insightsById),
    }));
  }, [kind, set.findings, insightsById]);

  // "For you" (#579): the latest learning session in the order a fast model
  // put it for this reader from their profile, and their own topics, first in
  // each group. "By priority" gives everyone the project's own order.
  const { enabled: botsOn } = useFeatureEnabled('bots');
  const order = usePersonalOrder(projectId, botsOn);
  const team = useTeamBots(projectId, botsOn);
  const mine = useMemo(
    () => new Set((team?.team ?? []).filter((t) => t.mine).map((t) => t.area_id)),
    [team],
  );
  // Each finding's Team Bot, on its card and its row (Eren, 25 Dec).
  const botOf = useMemo(() => findingBotLookup(team, insightsById), [team, insightsById]);
  const orderIds = kind === 'insight' ? order?.insight_ids : order?.recommendation_ids;
  const canPersonal = (orderIds?.length ?? 0) > 0 || mine.size > 0;
  // The order the reader chose is in the address too (?sort=priority), so a
  // finding's "All insights" and the browser's Back return to it.
  const [byPriorityOnly, setByPriorityOnly] = useState(params.get('sort') === 'priority');
  const chooseOrder = (priorityOnly: boolean) => {
    setByPriorityOnly(priorityOnly);
    const url = new URL(window.location.href);
    if (priorityOnly) url.searchParams.set('sort', 'priority');
    else url.searchParams.delete('sort');
    window.history.replaceState(window.history.state, '', url.toString());
  };
  const personal = canPersonal && !byPriorityOnly;
  // The list's own ranking first, so findings the reading order cannot tell
  // apart (no priority score, same date) keep the order the list had.
  const sorted = useMemo(
    () => [...withAreas].sort(kind === 'insight' ? byRanking : byPriority),
    [withAreas, kind],
  );

  const areas = useMemo(() => {
    const counts = new Map<string, number>();
    for (const finding of sorted) {
      if (!finding.analysisArea) continue;
      counts.set(finding.analysisArea, (counts.get(finding.analysisArea) ?? 0) + 1);
    }
    return counts;
  }, [sorted]);

  // One object, because it is also what the rows carry: a finding opened
  // from this list is opened from the FILTERED list, and its detail steps
  // along the same one.
  const filter: FindingFilter = { severity, priority, area, checked, run };
  const visible = sorted.filter((finding) => matchesFilter(finding, filter));
  // Filtered first, then grouped: an empty group is never shown.
  const groups = personal ? readingGroups(visible, orderIds, mine) : readingGroups(visible);

  /**
   * A priority filter, in the words of the rows it would show.
   *
   * The engine projects its tier onto the same `priority` integer the
   * analysis model used — critical is 1, low is 4 — so the numeric filter
   * keeps working on a scored list. What it cannot do is keep calling 1
   * "Top priority" while every row under it says "Act now".
   *
   * The tier's label is used only where EVERY finding in that bucket carries
   * one. A legacy row's integer is the model's own ranking, and labelling it
   * with a tier would attribute a judgement the engine never made to it.
   */
  const priorityLabel = (value: number) => {
    // The rows this option WOULD show — the other filters applied, exactly as
    // its count is computed.
    const bucket = sorted.filter((finding) => matchesFilter(finding, { ...filter, priority: value }));
    const tier = bucket.length > 0 && bucket.every((f) => f.scoring?.priority_tier)
      ? bucket[0].scoring?.priority_tier
      : undefined;
    return tier ? priorityMeta(tier).label : priorityStyle(value).label;
  };

  /**
   * How many findings an option would show — this filter with that one change.
   *
   * Every count in these menus answers the same question: pick me, and this
   * is what you get. Counting each dimension over the whole list instead said
   * "Geographic performance 7" next to a High filter that left three of them,
   * so the number described a list the reader could not reach.
   */
  const countIf = (change: Partial<FindingFilter>) =>
    sorted.filter((finding) => matchesFilter(finding, { ...filter, ...change })).length;

  const checkedCount = countIf({ checked: true });
  const filtered = isFiltered(filter);
  // Hung off every row's link, so Previous, Next and the position counter on
  // the detail screen describe this list rather than the whole project.
  // The rows carry the filter and, in priority order, the order too, so a
  // finding's Previous and Next walk the list the reader is looking at.
  const filterCarry = filterQuery(filter);
  const carry = personal ? filterCarry : `${filterCarry}${filterCarry ? '&' : '?'}sort=priority`;
  // Which rows are on screen, so the scroll-into-view runs once they are.
  const visibleIds = visible.map((f) => f.id).join(',');
  const readSet = useReadSet(projectId, kind);
  // The finding the reader last opened from this list, so coming back shows
  // them where they were instead of fifty identical rows.
  const [lastOpened, setLastOpened] = useState<string | null>(null);
  useEffect(() => {
    setLastOpened(readLastOpened(projectId, kind));
  }, [projectId, kind]);
  // Cards or the table, the same for both tabs and for search.
  const [view, setView] = useListView('findings');
  const currentRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!lastOpened || !currentRef.current) return;
    currentRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
  }, [lastOpened, visibleIds, view]);
  const hrefOf = (finding: BusinessFinding) =>
    (kind === 'insight' ? businessRoutes.insight(finding.id, projectId) : businessRoutes.recommendation(finding.id, projectId)) +
    (carry ? `&${carry.slice(1)}` : '');

  const newest = sorted.reduce<string | null>((latest, f) => {
    if (!f.observedAt) return latest;
    return !latest || f.observedAt > latest ? f.observedAt : latest;
  }, null);
  const header = <FindingsTabs right={newest ? `Updated ${relativeDate(newest)}` : undefined} />;

  if (findingsLoading) {
    return (
      <ContentWidth>
        {header}
        <LoadingBlocks rows={3} height={64} />
      </ContentWidth>
    );
  }

  if (findingsError && set.findings.length === 0) {
    return (
      <ContentWidth>
        {header}
        <EmptyState
          title={`Could not load ${kindPlural(kind).toLowerCase()}`}
          // The server's own message: a project ACL refusal and a network
          // failure read differently, and a reader can act on the difference.
          description={findingsError}
          action={
            <button type="button" onClick={reloadFindings} style={secondaryButton}>
              Try again
            </button>
          }
          testId="b-list-error"
        />
      </ContentWidth>
    );
  }

  // Only when the project really is empty. A set can be empty and complete and
  // still not mean that: every row the server returned may have failed to
  // read, and telling that reader to go and run a discovery sends them after
  // one that has already run.
  if (set.findings.length === 0 && set.complete && set.unreadable === 0) {
    return (
      <ContentWidth>
        {header}
        <EmptyState
          title={`No ${kindPlural(kind).toLowerCase()} yet`}
          description={
            kind === 'insight'
              ? 'Insights appear here after a learning session finds something in your data.'
              : 'Recommendations appear here once a learning session has insights to act on.'
          }
          action={
            <a href={businessRoutes.newThreadFresh()} style={primaryButton}>
              Ask Chat instead
            </a>
          }
          testId={`b-${kind}s-empty`}
        />
      </ContentWidth>
    );
  }

  const clear = () => {
    setSeverity(null);
    setPriority(null);
    setArea(null);
    setChecked(false);
    setRun(null);
  };

  return (
    <ContentWidth>
      <div data-testid={kind === 'insight' ? 'b-insights' : 'b-recommendations'}>
        {header}
        <CountLine
          kind={kind}
          findings={sorted}
          set={set}
          current={{ severity, priority, area, checked, run }}
          onShow={(f) => {
            setSeverity(f.severity);
            setPriority(f.priority);
            setArea(f.area);
            setChecked(f.checked);
            setRun(f.run);
          }}
        />

        <InsightSearch projectId={projectId} botOf={botOf}>
          <div
            data-testid="b-list-tools"
            style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 16px', fontSize: 14, color: 'var(--dbx-text-secondary)' }}
          >
            {canPersonal ? (
              <Menu label={personal ? 'For you' : 'By priority'} testId="b-sort-menu" strong>
                <MenuItem label="For you" hint="Your picks and topics first" selected={personal} testId="b-sort-foryou" onClick={() => chooseOrder(false)} />
                <MenuItem label="By priority" hint="The same order for everyone" selected={!personal} testId="b-sort-priority" onClick={() => chooseOrder(true)} />
              </Menu>
            ) : (
              <span style={{ fontWeight: 600, color: 'var(--dbx-text-primary)' }}>By priority</span>
            )}
            {/* One learning session's findings: a Team Bot's "See all".
                Set by the link, cleared with the filters. */}
            {run && <span data-testid="b-list-run">From one learning session</span>}

            <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
              {/* Also when an area pre-filter is on with only one area named:
                  the list is then hiding every other area and the only way
                  back is an option that must exist. */}
              {(areas.size > 1 || area) && (
                <Menu label={area ? toLabel(area) : 'All topics'} testId="b-topics-menu" alignRight>
                  <MenuItem label="All topics" selected={!area} onClick={() => setArea(null)} testId="b-filter-area-all" />
                  {[...areas.keys()]
                    .map((value) => ({ value, n: countIf({ area: value }) }))
                    // Hidden where picking it would show nothing; the one in
                    // force stays whatever its count, or it could not be
                    // switched off.
                    .filter(({ value, n }) => area === value || n > 0)
                    .map(({ value, n }) => (
                      <MenuItem
                        key={value}
                        label={toLabel(value)}
                        count={n}
                        selected={area === value}
                        onClick={() => setArea(area === value ? null : value)}
                        testId={`b-filter-area-${value}`}
                      />
                    ))}
                  {/* The selected area, where nothing loaded carries it any more. */}
                  {area && !areas.has(area) && (
                    <MenuItem label={toLabel(area)} count={0} selected onClick={() => setArea(null)} testId="b-filter-area-empty" />
                  )}
                </Menu>
              )}

              <Menu label={filtered && (severity || priority || checked) ? 'Filters on' : 'Filters'} testId="b-filters-menu" alignRight>
                {kind === 'insight'
                  ? TRIAGE_SEVERITIES
                      .filter((sv) => severity === sv || countIf({ severity: sv }) > 0)
                      .map((sv) => (
                        <MenuItem
                          key={sv}
                          label={severityStyle(sv).label}
                          count={countIf({ severity: sv })}
                          selected={severity === sv}
                          onClick={() => setSeverity(severity === sv ? null : sv)}
                          testId={`b-filter-severity-${sv}`}
                        />
                      ))
                  : // 4 as well as 1-3: the engine's bottom tier projects onto
                    // it, and without the option a reader cannot reach the Low
                    // bucket at all. An empty one is left out.
                    [1, 2, 3, 4]
                      .filter((pv) => priority === pv || countIf({ priority: pv }) > 0)
                      .map((pv) => (
                        <MenuItem
                          key={pv}
                          label={priorityLabel(pv)}
                          count={countIf({ priority: pv })}
                          selected={priority === pv}
                          onClick={() => setPriority(priority === pv ? null : pv)}
                          testId={`b-filter-priority-${pv}`}
                        />
                      ))}
                {kind === 'insight' && (checkedCount > 0 || checked) && (
                  <MenuItem
                    label="Checked against your data"
                    count={checkedCount}
                    selected={checked}
                    onClick={() => setChecked(!checked)}
                    testId="b-filter-checked"
                  />
                )}
              </Menu>

              {filtered && (
                <button type="button" onClick={clear} data-testid="b-clear-filters" className="dbx-b-quiet" style={textButton}>
                  Clear filters
                </button>
              )}
              <ViewSwitch view={view} onChange={setView} />
            </span>
          </div>

          {visible.length === 0 ? (
            <p
              data-testid="b-list-no-matches"
              style={{ padding: '40px 0', textAlign: 'center', color: 'var(--dbx-text-secondary)' }}
            >
              {/* With nothing loaded at all there are no filters to blame —
                  this is the page whose rows could not be read. */}
              {sorted.length === 0 ? 'Nothing to show from this page.' : 'Nothing matches these filters.'}
            </p>
          ) : (
            groups.map((group) => (
              <section key={group.key} data-testid="b-reading-group" aria-label={group.label}>
                <h2 className="dbx-b-group">
                  {group.label}
                  <span className="dbx-b-group-count">
                    {group.findings.length}
                  </span>
                </h2>
                {view === 'cards' ? (
                  <CardGrid minTileWidth={360}>
                    {group.findings.map((finding) => (
                      <div key={finding.id} ref={finding.id === lastOpened ? currentRef : undefined}>
                        <FindingTile
                          finding={finding}
                          bot={botOf(finding)}
                          grouped
                          unread={!readSet.has(finding.id)}
                          current={finding.id === lastOpened}
                          href={hrefOf(finding)}
                        />
                      </div>
                    ))}
                  </CardGrid>
                ) : (
                  // The group's rows in one panel, the portal's table.
                  <div className="dbx-b-panel dbx-b-rows">
                    <FindingsTableHead kind={kind} />
                    {group.findings.map((finding) => (
                      <div key={finding.id} ref={finding.id === lastOpened ? currentRef : undefined}>
                        <FindingCard
                          finding={finding}
                          bot={botOf(finding)}
                          grouped
                          headed
                          unread={!readSet.has(finding.id)}
                          current={finding.id === lastOpened}
                          href={hrefOf(finding)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ))
          )}

          {/* Retry repeats the request that FAILED: a refresh that failed
              with rows already on screen was being retried as "load the
              next page", which asks for the wrong offset — or, on a
              complete set, does nothing at all. */}
          {findingsError && set.findings.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <InlineError message={findingsError} onRetry={() => retryFor(kind)} testId="b-list-page-error" />
            </div>
          )}

          {/* The rest of the project. Without this the newest 50 are every
              finding this view could ever show, and the filters and counts
              above describe a sample while reading as a total. */}
          {!set.complete && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, marginTop: 20 }}>
              <button
                type="button"
                disabled={set.loadingMore}
                onClick={() => loadMore(kind)}
                data-testid="b-load-more"
                style={{ ...secondaryButton, cursor: set.loadingMore ? 'progress' : 'pointer' }}
              >
                {set.loadingMore ? 'Loading…' : `Load more ${kindPlural(kind).toLowerCase()}`}
              </button>
              <p style={{ margin: 0, fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>
                {sorted.length === 0
                  ? `None of the ${kindPlural(kind).toLowerCase()} loaded so far could be read.`
                  : `The counts and filters above cover the ${sorted.length} loaded so far.`}
              </p>
            </div>
          )}

          {/* Said whenever any row was skipped, not only when every one was:
              fifty readable findings and one unreadable row is a project of
              fifty-one, and "50 insights" with nothing beside it reads as all
              of them. */}
          {set.unreadable > 0 && (
            <p
              data-testid="b-list-unreadable"
              style={{ margin: '12px 0 0', textAlign: 'center', fontSize: 14, color: 'var(--dbx-text-tertiary)' }}
            >
              {count(set.unreadable)} more{' '}
              {set.unreadable === 1 ? kindSingular(kind).toLowerCase() : kindPlural(kind).toLowerCase()}{' '}
              could not be read by this version of the dashboard.
            </p>
          )}
        </InsightSearch>
      </div>
    </ContentWidth>
  );
}

const textButton: React.CSSProperties = {
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'var(--dbx-text-secondary)',
  font: 'inherit',
  fontSize: 15,
  cursor: 'pointer',
};

const secondaryButton: React.CSSProperties = {
  padding: '10px 17px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  color: 'var(--dbx-text-primary)',
  fontSize: 15,
  fontWeight: 500,
  fontFamily: 'inherit',
  cursor: 'pointer',
};

const primaryButton: React.CSSProperties = {
  display: 'inline-block',
  padding: '10px 17px',
  borderRadius: 'var(--dbx-radius)',
  background: 'var(--dbx-link)',
  color: '#FFFFFF',
  fontSize: 15,
  fontWeight: 600,
  textDecoration: 'none',
};

/**
 * "27 insights · 25 need your attention · 5 checked", each a link to the list
 * of just those (Can, 22 Dec); the first is the whole list. Every count is of
 * what has been loaded: a floor carries a "+", and a partial set that is not
 * a floor says "loaded".
 */
function CountLine({
  kind,
  findings,
  set,
  current,
  onShow,
}: {
  kind: FindingKind;
  findings: BusinessFinding[];
  set: FindingSet;
  current: FindingFilter;
  onShow: (filter: FindingFilter) => void;
}) {
  const partial = !isExact(set);
  const floor = countIsFloor(set);
  const plus = floor ? '+' : '';
  const noun =
    findings.length === 1 && !partial ? kindSingular(kind).toLowerCase() : kindPlural(kind).toLowerCase();
  const parts: { text: string; filter: FindingFilter; testId: string }[] = [
    { text: `${count(findings.length)}${plus} ${noun}${partial && !floor ? ' loaded' : ''}`, filter: NO_FILTER, testId: 'b-count-all' },
  ];
  if (kind === 'insight') {
    const urgent = findings.filter(needsAttention).length;
    const checked = findings.filter(isChecked).length;
    if (urgent > 0) {
      parts.push({ text: `${urgent}${plus} need${urgent === 1 && !partial ? 's' : ''} your attention`, filter: { ...NO_FILTER, severity: ATTENTION }, testId: 'b-count-attention' });
    }
    if (checked > 0) parts.push({ text: `${checked}${plus} checked`, filter: { ...NO_FILTER, checked: true }, testId: 'b-count-checked' });
  } else {
    const top = findings.filter((f) => f.priority === 1).length;
    if (top > 0) parts.push({ text: `${top}${plus} top priority`, filter: { ...NO_FILTER, priority: 1 }, testId: 'b-count-top' });
  }
  const showing = filterQuery(current);
  return (
    <div data-testid="b-list-count" style={{ marginBottom: 4, fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>
      {parts.map((part, i) => {
        const on = filterQuery(part.filter) === showing;
        return (
          <Fragment key={part.testId}>
            {i > 0 && ' · '}
            <button
              type="button"
              data-testid={part.testId}
              aria-pressed={on}
              onClick={() => onShow(part.filter)}
              className="dbx-b-quiet"
              style={{
                ...textButton,
                fontSize: 14,
                fontWeight: on ? 600 : 500,
                color: on ? 'var(--dbx-text-primary)' : 'var(--dbx-link)',
              }}
            >
              {part.text}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * A small menu: a word that opens a list of options under it. A native
 * <details>, so it opens and closes without script and with the keyboard.
 */
function Menu({
  label,
  testId,
  alignRight = false,
  strong = false,
  children,
}: {
  label: ReactNode;
  testId: string;
  alignRight?: boolean;
  strong?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  // Closes when the reader clicks anywhere else, as a menu does.
  useEffect(() => {
    const close = (event: MouseEvent) => {
      const el = ref.current;
      if (el?.open && !el.contains(event.target as Node)) el.open = false;
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);
  return (
    <details ref={ref} className="dbx-b-menu" data-testid={testId} style={{ position: 'relative' }}>
      {/* The sort reads as a heading; the filters are the portal's outline
          buttons. */}
      <summary
        className={strong ? undefined : 'dbx-b-btn dbx-b-btn-outline'}
        style={
          strong
            ? { display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', fontWeight: 600, color: 'var(--dbx-text-primary)' }
            : undefined
        }
      >
        {label}
        <IconChevronDown size={15} />
      </summary>
      <div
        style={{
          position: 'absolute',
          zIndex: 20,
          top: 'calc(100% + 6px)',
          left: alignRight ? undefined : 0,
          right: alignRight ? 0 : undefined,
          minWidth: 220,
          padding: 6,
          background: 'var(--dbx-surface)',
          border: '1px solid var(--dbx-border-default)',
          borderRadius: 'var(--dbx-radius)',
          boxShadow: '0 8px 24px rgba(11, 19, 36, 0.12)',
        }}
      >
        {children}
      </div>
    </details>
  );
}

function MenuItem({
  label,
  hint,
  count: n,
  selected,
  onClick,
  testId,
}: {
  label: string;
  hint?: string;
  count?: number;
  selected: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-testid={testId}
      className="dbx-b-navrow"
      onClick={(event) => {
        event.currentTarget.closest('details')?.removeAttribute('open');
        onClick();
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        width: '100%',
        padding: '8px 10px',
        border: 'none',
        borderRadius: 'var(--dbx-radius)',
        background: 'transparent',
        color: 'var(--dbx-text-primary)',
        font: 'inherit',
        fontSize: 15,
        fontWeight: selected ? 600 : 400,
        textAlign: 'left',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: 16, display: 'inline-flex', flexShrink: 0 }}>
        {selected && <IconCheck size={15} style={{ color: 'var(--dbx-text-secondary)' }} />}
      </span>
      <span style={{ flex: 1 }}>
        {label}
        {hint && <span style={{ display: 'block', fontSize: 13, fontWeight: 400, color: 'var(--dbx-text-tertiary)' }}>{hint}</span>}
      </span>
      {n !== undefined && <span style={{ fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>{n}</span>}
    </button>
  );
}
