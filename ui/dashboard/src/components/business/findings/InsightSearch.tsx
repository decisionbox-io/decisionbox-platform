'use client';

// Search on the Findings page (#579; the redesign puts it on both lists): the
// meaning-based search over the project's insights and recommendations that
// used to be its own page. A search is in the address
// (`?q=…&p=…`), so it can be reloaded or sent to a colleague; while one is on,
// its results show instead of the list, and clearing it shows the list again.
//
// What the old page guarded, kept here because each one happened:
//   - A link that names a project opens that project, and nothing is searched
//     until it is the one open: the words would otherwise be run in, and
//     recorded in the search history of, a project the link never named.
//   - A malformed project id is no instruction, so it cannot hold the search.
//   - An address the reader left behind by switching project (link-scope's
//     "spent" address) is not a question to run again.
//   - Asking the same thing again asks again.
//
// A result is drawn exactly as the list draws it (Eren, 25 Dec: "search
// result items should be the same with the default view items"): the search
// answers with a thin copy of each finding, so a hit is shown as the one the
// Findings page already has loaded — its ranking, date, bot and read dot —
// and one the page has not loaded (past its first page) is read whole on its
// own; the thin copy is shown only if that read fails.

import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { IconSearch, IconX } from '@tabler/icons-react';
import { api } from '@/lib/api';
import { useBusiness } from '@/components/business/BusinessProvider';
import FindingCard, { FindingsTableHead } from '@/components/business/findings/FindingCard';
import type { BotOf } from '@/components/business/findings/findingBots';
import { searchTerms } from '@/components/business/findings/Highlight';
import FindingTile from '@/components/business/findings/FindingTile';
import { CardGrid, InlineError, LoadingBlocks, ViewSwitch } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { resolveRecommendationArea, searchResultToFinding, type BusinessFinding } from '@/lib/business/finding';
import { useReadSet } from '@/lib/readState';
import { errorMessage, fetchFinding } from '@/lib/business/findings-api';
import { announceAddress, linkParamsSpent } from '@/lib/business/link-scope';
import { isProjectId } from '@/lib/business/project-store';
import { useListView } from '@/lib/business/view-choice';

/**
 * The search box, and either the results of the search in the address or
 * [children] (the list) when there is none.
 */
export function InsightSearch({ projectId, botOf, children }: { projectId: string; botOf?: BotOf; children: ReactNode }) {
  const params = useSearchParams();
  const pathname = usePathname() ?? businessRoutes.insights;
  const { selectProject } = useBusiness();
  const address = params?.toString() ?? '';
  const spent = linkParamsSpent(address);
  const fromAddress = spent ? '' : (params?.get('q') ?? '');
  const linked = spent ? null : (params?.get('p') ?? null);
  const linkedProject = linked && isProjectId(linked) ? linked : null;
  const waiting = Boolean(linkedProject && linkedProject !== projectId);

  const [query, setQuery] = useState(fromAddress);
  // Counted, so asking the same thing again asks again.
  const [asked, setAsked] = useState(0);
  const [adopted, setAdopted] = useState(fromAddress);
  if (adopted !== fromAddress) {
    setAdopted(fromAddress);
    setQuery(fromAddress);
  }

  useEffect(() => {
    if (waiting && linkedProject) selectProject(linkedProject);
  }, [waiting, linkedProject, selectProject]);

  const search = (text: string) => {
    const q = text.trim();
    setQuery(q);
    setAsked((n) => n + 1);
    const rest = new URLSearchParams(window.location.search);
    rest.delete('q');
    rest.delete('p');
    if (q) {
      rest.set('q', q);
      rest.set('p', projectId);
    }
    const qs = rest.toString();
    announceAddress(qs ? `?${qs}` : '');
    window.history.replaceState(null, '', `${pathname}${qs ? `?${qs}` : ''}`);
  };

  return (
    <>
      <InsightSearchBox query={query} onQuery={search} />
      {!query ? (
        children
      ) : waiting ? (
        <LoadingBlocks rows={2} height={110} />
      ) : (
        <InsightSearchResults projectId={projectId} query={query} asked={asked} botOf={botOf} />
      )}
    </>
  );
}

/** The search box. Submitting sets the query; the clear button removes it. */
export function InsightSearchBox({ query, onQuery }: { query: string; onQuery: (q: string) => void }) {
  const [text, setText] = useState(query);
  const [shown, setShown] = useState(query);
  if (shown !== query) {
    setShown(query);
    setText(query);
  }
  return (
    <form
      role="search"
      data-testid="b-insights-search"
      onSubmit={(e) => {
        e.preventDefault();
        onQuery(text);
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        height: 40,
        margin: '16px 0',
        padding: '0 8px 0 12px',
        background: 'var(--dbx-surface)',
        border: '1px solid var(--dbx-border-strong)',
        borderRadius: 'var(--dbx-radius)',
        boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
      }}
    >
      <IconSearch size={16} style={{ color: 'var(--dbx-text-tertiary)', flex: 'none' }} />
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        data-testid="b-search-input"
        aria-label="Search insights and recommendations"
        placeholder="Search insights and recommendations"
        enterKeyHint="search"
        style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', fontSize: 14, fontFamily: 'inherit', color: 'var(--dbx-text-primary)', padding: '8px 0' }}
      />
      {query && (
        <button type="button" aria-label="Clear search" data-testid="b-insights-search-clear"
          onClick={() => { setText(''); onQuery(''); }}
          style={{ border: 'none', background: 'transparent', color: 'var(--dbx-text-tertiary)', cursor: 'pointer', lineHeight: 0, padding: 6 }}>
          <IconX size={16} />
        </button>
      )}
    </form>
  );
}

/** The results of a search, insights and recommendations together. */
export function InsightSearchResults({ projectId, query, asked = 0, botOf }: { projectId: string; query: string; asked?: number; botOf?: BotOf }) {
  const { insights, recommendations } = useBusiness();
  const insightsById = useMemo(() => new Map(insights.findings.map((f) => [f.id, f])), [insights.findings]);
  const loaded = useMemo(() => {
    const byKey = new Map<string, BusinessFinding>();
    for (const f of insights.findings) byKey.set(`insight:${f.id}`, f);
    for (const f of recommendations.findings) byKey.set(`recommendation:${f.id}`, f);
    return byKey;
  }, [insights.findings, recommendations.findings]);
  // Read when a search comes back, without asking it again when more loads.
  const loadedRef = useRef(loaded);
  useEffect(() => {
    loadedRef.current = loaded;
  }, [loaded]);
  const readInsights = useReadSet(projectId, 'insight');
  const readRecommendations = useReadSet(projectId, 'recommendation');
  const [state, setState] = useState<{ key: string; results: BusinessFinding[] | null; error: string | null }>({ key: '', results: null, error: null });
  const [attempt, setAttempt] = useState(0);
  // The list's choice of Cards or List, and its switch, while a search is on.
  const [view, setView] = useListView('findings');
  const key = `${projectId}|${query}|${asked}|${attempt}`;
  useEffect(() => {
    let live = true;
    api.searchInsights(projectId, { query, limit: 20, types: ['insight', 'recommendation'] }).then(
      async (r) => {
        const found = (r.results ?? []).map(searchResultToFinding).filter((f): f is BusinessFinding => f !== null);
        // A hit the page has not loaded is read whole, so it looks as the
        // others do; the search's own copy if that read fails.
        const whole = await Promise.all(
          found.map((hit) =>
            loadedRef.current.has(`${hit.kind}:${hit.id}`) ? hit : fetchFinding(projectId, hit.kind, hit.id).catch(() => hit),
          ),
        );
        if (!live) return;
        setState({ key, results: whole, error: null });
      },
      (e: unknown) => live && setState({ key, results: null, error: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [projectId, query, asked, attempt, key]);

  if (state.key !== key) return <LoadingBlocks rows={2} height={110} />;
  if (state.error) return <InlineError message={state.error} onRetry={() => setAttempt((n) => n + 1)} testId="b-insights-search-error" />;
  // Each hit as the list has it, where it is loaded. A recommendation's topic
  // is its insights', as on its list.
  const results = (state.results ?? []).map((hit) => {
    const finding = loaded.get(`${hit.kind}:${hit.id}`) ?? hit;
    return finding.kind === 'recommendation' ? { ...finding, analysisArea: resolveRecommendationArea(finding, insightsById) } : finding;
  });
  const terms = searchTerms(query);
  const unread = (finding: BusinessFinding) =>
    !(finding.kind === 'insight' ? readInsights : readRecommendations).has(finding.id);
  const hrefOf = (finding: BusinessFinding) =>
    finding.kind === 'insight' ? businessRoutes.insight(finding.id, projectId) : businessRoutes.recommendation(finding.id, projectId);
  return (
    <div data-testid="b-insights-search-results">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, margin: '0 0 12px' }}>
        <p style={{ margin: 0, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
          {results.length === 0 ? `Nothing found for “${query}”.` : `${results.length} closest to “${query}”`}
        </p>
        {results.length > 0 && <ViewSwitch view={view} onChange={setView} />}
      </div>
      {results.length > 0 &&
        (view === 'cards' ? (
          <CardGrid minTileWidth={360}>
            {results.map((finding) => (
              <FindingTile
                key={`${finding.kind}:${finding.id}`}
                finding={finding}
                bot={botOf?.(finding)}
                unread={unread(finding)}
                showKind
                highlight={terms}
                href={hrefOf(finding)}
              />
            ))}
          </CardGrid>
        ) : (
          // The list's table, one for both kinds: insights and
          // recommendations are mixed, in the order the search found them.
          <div className="dbx-b-panel dbx-b-rows">
            <FindingsTableHead kind="mixed" />
            {results.map((finding) => (
              <FindingCard
                key={`${finding.kind}:${finding.id}`}
                finding={finding}
                bot={botOf?.(finding)}
                unread={unread(finding)}
                headed
                mixed
                showKind
                highlight={terms}
                href={hrefOf(finding)}
              />
            ))}
          </div>
        ))}
    </div>
  );
}
