'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Group, Loader, Text } from '@mantine/core';
import { IconBulb } from '@tabler/icons-react';
import Link from 'next/link';
import Shell from '@/components/layout/AppShell';
import FeedbackButtons from '@/components/common/FeedbackButtons';
import AskAboutThisButton from '@/components/ask/AskAboutThisButton';
import {
  SectionHeader, SeverityBadge, AreaBadge, Th, EmptyState, SearchInput, Pagination,
} from '@/components/common/UIComponents';
import UnreadDot from '@/components/common/UnreadDot';
import RestatedBadge from '@/components/common/RestatedBadge';
import {
  InsightValidationBadge, resolveValidationStatus, validationSortRank,
} from '@/components/validation/InsightValidationBadge';
import { statusMeta } from '@/components/validation/statusMeta';
import { ConfidenceCell } from '@/components/scoring/ConfidenceCell';
import { SeverityCell } from '@/components/scoring/SeverityCell';
import { TierTally } from '@/components/scoring/TierTally';
import { PriorityCell } from '@/components/scoring/PriorityCell';
import { priorityTierOrder } from '@/components/scoring/priorityMeta';
import { severityBandOrder } from '@/components/scoring/severityMeta';
import { RiskFlagChips } from '@/components/scoring/RiskFlagChips';
import { useReadSet } from '@/lib/readState';
import { api, Insight, Project, SearchResultItem, TargetFeedback } from '@/lib/api';
import { collapseByKey, restatedToggleLabel, splitRestated } from '@/lib/restated';

// The severity filter chips, as label/value pairs.
//
// Bands rather than priority tiers, and the reason is the search path rather
// than taste: while a semantic search is active this value is sent as a
// server-side Qdrant match on the payload's `severity` field, and that payload
// carries no tier. A tier chip would silently filter nothing there.
//
// `Critical` is kept and labelled as what it is. It was the top severity word
// before severity was derived, so it matches only documents from before the
// change -- and dropping it would make that history unreachable from a page
// that still lists it.
const severityChips: { label: string; value: string }[] = [
  { label: 'All', value: 'All' },
  { label: 'High', value: 'high' },
  { label: 'Medium', value: 'medium' },
  { label: 'Low', value: 'low' },
  { label: 'Critical (legacy)', value: 'critical' },
];

// Validation filter options for the Insights tab. Values are the
// canonical statuses (plus the neutral "unverified" for never-run
// docs); labels come from statusMeta so the dropdown copy stays in
// sync with the badges. The trailing legacy statuses are what
// resolveValidationStatus can still return for pre-v5 discoveries, so
// they are filterable too.
const validationFilterValues = [
  'confirmed', 'supported', 'partial', 'unverifiable',
  'rejected', 'validation_disabled', 'skipped_budget_cap', 'unverified',
  'adjusted', 'error',
] as const;

interface InsightWithContext extends Insight {
  discoveryId: string;
  discoveryDate: string;
}

export default function InsightsListPage() {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<Project | null>(null);
  const [allInsights, setAllInsights] = useState<InsightWithContext[]>([]);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, TargetFeedback>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [severityFilter, setSeverityFilter] = useState('All');
  const [validationFilter, setValidationFilter] = useState('All');
  const [sortBy, setSortBy] = useState('Priority');
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [semanticResults, setSemanticResults] = useState<SearchResultItem[] | null>(null);
  const [showRestated, setShowRestated] = useState(false);
  const [searching, setSearching] = useState(false);
  const hasEmbedding = !!project?.embedding?.provider;
  const readSet = useReadSet(id, 'insight');

  useEffect(() => {
    Promise.all([
      api.getProject(id).then(p => setProject(p)),
      api.listDiscoveries(id).then(discoveries => {
        const insights: InsightWithContext[] = [];

        const collected: InsightWithContext[] = [];
        for (const d of (discoveries || [])) {
          // Load feedback per discovery
          api.listFeedback(d.id).then(fb => {
            for (const f of (fb || [])) {
              setFeedbackMap(prev => ({ ...prev, [`${f.target_type}:${f.target_id}:${f.discovery_id}`]: f }));
            }
          }).catch(() => {});

          for (const insight of (d.insights || [])) {
            collected.push({
              ...insight,
              discoveryId: d.id,
              discoveryDate: d.discovery_date,
            });
          }
        }
        // One row per subject, collapsed AFTER collecting so a canonical row
        // can win over a restatement that shares its key. Collapsing on the
        // way in kept whichever came first, and if that was a restatement the
        // canonical was dropped here and the restatement hidden by the split —
        // the subject disappeared from the list having been reported twice.
        insights.push(...collapseByKey(collected, i => `${i.analysis_area}:${i.name}`));
        setAllInsights(insights);
      }),
    ])
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [id]);

  // Semantic search with debounce when embedding is configured
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!hasEmbedding || !search.trim()) {
        setSemanticResults(null);
        return;
      }
      setSearching(true);
      api.searchInsights(id, {
        query: search.trim(),
        limit: 20,
        types: ['insight'],
        filters: severityFilter !== 'All' ? { severity: severityFilter } : undefined,
      })
        .then(resp => setSemanticResults(resp.results))
        .catch(() => setSemanticResults(null))
        .finally(() => setSearching(false));
    }, !hasEmbedding || !search.trim() ? 0 : 400);
    return () => clearTimeout(timer);
  }, [search, hasEmbedding, id, severityFilter]);

  if (loading) return <Shell wide><Loader /></Shell>;

  // Filters first, then the restatement split — in that order, because a row
  // is hidden only when the row it restates is one the reader can see in this
  // list, and a filter can remove exactly that row. Splitting first hid a
  // Confirmed restatement behind a Rejected original, and then the Confirmed
  // filter took the original away too: a matching insight, and no results.
  //
  // Phase 9 judged these a rewording of an insight already reported; showing
  // all three wordings asks the reader to notice they are the same. They are
  // hidden, not dropped: the judgement is a similarity score and it can be
  // wrong, so one click brings them back — the same contract the API's
  // include_duplicates offers.
  let matching = allInsights;
  if (search) {
    const q = search.toLowerCase();
    matching = matching.filter(i =>
      i.name.toLowerCase().includes(q) ||
      i.description?.toLowerCase().includes(q) ||
      i.analysis_area.toLowerCase().includes(q)
    );
  }
  if (severityFilter !== 'All') {
    matching = matching.filter(i => i.severity?.toLowerCase() === severityFilter.toLowerCase());
  }
  if (validationFilter !== 'All') {
    matching = matching.filter(i => resolveValidationStatus(i.validation) === validationFilter);
  }
  const { shown: distinctInsights, restated: restatedInsights } = splitRestated(matching);

  let filtered = showRestated ? matching : distinctInsights;

  // Sort. Priority is the default: the tier folds the severity band together
  // with whether the claim held up, which is what a reader scanning a
  // project's whole history is actually choosing between. Ties inside a tier
  // break on the engine's own sort score.
  const byPriority = (a: InsightWithContext, b: InsightWithContext) => {
    const byTier = priorityTierOrder(a.evidence_scoring?.priority_tier)
      - priorityTierOrder(b.evidence_scoring?.priority_tier);
    if (byTier !== 0) return byTier;
    return (b.evidence_scoring?.priority_score ?? -1) - (a.evidence_scoring?.priority_score ?? -1);
  };
  filtered = [...filtered].sort((a, b) => {
    switch (sortBy) {
      case 'Priority': return byPriority(a, b);
      case 'Severity': return severityBandOrder(a.severity) - severityBandOrder(b.severity);
      case 'Confidence': return (b.confidence || 0) - (a.confidence || 0);
      case 'Validation': return validationSortRank(a.validation) - validationSortRank(b.validation);
      case 'Date': return new Date(b.discoveryDate).getTime() - new Date(a.discoveryDate).getTime();
      default: return byPriority(a, b);
    }
  });

  // Reset page when filters change
  const totalPages = Math.ceil(filtered.length / pageSize);
  const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

  // The semantic-search path renders API results directly (severity is
  // filtered server-side). Validation isn't a server-side concern, so
  // apply the validation filter — and the validation sort — client-side
  // to those results too; otherwise selecting a verdict or the
  // Validation sort has no effect while a search is active.
  // `semanticResults` (non-null) still signals "search active". Other
  // sort options keep the API's relevance order, as before.
  let shownSemanticResults = semanticResults && validationFilter !== 'All'
    ? semanticResults.filter(r => resolveValidationStatus(r.validation) === validationFilter)
    : semanticResults;
  if (shownSemanticResults && sortBy === 'Validation') {
    // Stable sort: groups by verdict while preserving relevance order
    // within each verdict.
    shownSemanticResults = [...shownSemanticResults].sort(
      (a, b) => validationSortRank(a.validation) - validationSortRank(b.validation),
    );
  }

  // The semantic results are a reading surface too, and the one most likely to
  // show a fold: a restatement and the row it restates embed almost
  // identically, so a query that matches one matches the other and they come
  // back adjacent. Hidden by the same rule and revealed by the same toggle, or
  // a search would undo the suppression this page applies everywhere else.
  //
  // Split AFTER the validation filter, so a row hidden for restating another
  // is hidden behind one the reader can actually see in this list.
  const semanticSplit = shownSemanticResults ? splitRestated(shownSemanticResults) : null;
  if (semanticSplit && !showRestated) {
    shownSemanticResults = semanticSplit.shown;
  }
  // The toggle governs whichever list is being read, so its count is of rows
  // revealing will actually produce — not of a list the reader cannot see.
  const restatedCount = semanticSplit ? semanticSplit.restated.length : restatedInsights.length;

  const breadcrumb = [
    { label: 'Projects', href: '/' },
    { label: project?.name || '...', href: `/projects/${id}` },
    { label: 'Insights' },
  ];

  return (
    <Shell breadcrumb={breadcrumb} wide>
      <SectionHeader title="All Insights" count={shownSemanticResults ? shownSemanticResults.length : filtered.length} right={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SearchInput value={search} onChange={v => { setSearch(v); setPage(1); }}
            placeholder={hasEmbedding ? 'Semantic search insights...' : 'Filter insights...'} />
          {searching && <Loader size="xs" />}
        </div>
      } />

      {/* Filter bar */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        {/* Each chip resets to page 1, as the validation filter and the
            restated toggle already do. Without it, narrowing from page 2 to a
            single page of matches leaves `paged` empty -- and the tally now
            sits above that empty table saying how many findings are in it. */}
        {severityChips.map(chip => (
          <button key={chip.value} onClick={() => { setSeverityFilter(chip.value); setPage(1); }} style={{
            fontSize: 12, padding: '4px 12px',
            border: '0.5px solid var(--db-border-strong)',
            borderRadius: 'var(--db-radius)',
            background: severityFilter === chip.value ? 'var(--db-blue-bg)' : 'var(--db-bg-white)',
            color: severityFilter === chip.value ? 'var(--db-blue-text)' : 'var(--db-text-secondary)',
            cursor: 'pointer', fontFamily: 'inherit', transition: 'all 120ms ease',
          }}>{chip.label}</button>
        ))}
        {restatedCount > 0 && (
          <button onClick={() => { setShowRestated(v => !v); setPage(1); }} style={{
            fontSize: 12, padding: '4px 12px',
            border: '0.5px solid var(--db-border-strong)',
            borderRadius: 'var(--db-radius)',
            background: showRestated ? 'var(--db-blue-bg)' : 'var(--db-bg-white)',
            color: showRestated ? 'var(--db-blue-text)' : 'var(--db-text-secondary)',
            cursor: 'pointer', fontFamily: 'inherit', transition: 'all 120ms ease',
          }}>{restatedToggleLabel(restatedCount, showRestated)}</button>
        )}
        <span style={{ flex: 1 }} />
        <FilterDropdown label="Validation" value={validationFilter}
          onChange={v => { setValidationFilter(v); setPage(1); }}
          options={[
            { value: 'All', label: 'All' },
            ...validationFilterValues.map(v => ({ value: v, label: statusMeta(v).label })),
          ]} />
        <SortDropdown value={sortBy} onChange={setSortBy}
          options={['Priority', 'Severity', 'Confidence', 'Validation', 'Date']} />
      </div>

      {/* What this list holds, by what to do about it.
          Counted over the FILTERED rows and after the restatement split --
          `filtered` is the array the table below renders -- so it describes
          the list actually on screen and moves with the chips. The run page's
          copy of this counts that run unfiltered, because a run is a fixed
          set; this list is mostly filters, and a tally that ignored them
          would contradict the rows under it.
          Not rendered over semantic results: those come from the search API
          with no scoring block at all, so every row would be "not graded".
          The type says so too -- TierTally takes insights, not search hits. */}
      {/* Labelled, because this sits directly under the SEVERITY chips and
          shares their words: a project whose only High-severity finding is in
          the Act now tier shows "0 High" while the High chip is selected and
          the table has a row, which reads as the tally contradicting the
          filter rather than counting another axis.
          "By priority" was the first label and covered only part of the row --
          the tally also carries an unverifiable count and the two not-graded
          notes, which are about COVERAGE rather than priority. The label names
          what the whole row is instead: a breakdown of the rows on screen. */}
      {!shownSemanticResults && filtered.length > 0 && (
        <Group gap={8} align="center" style={{ marginBottom: 12 }}>
          <Text size="xs" c="dimmed" fw={500}>Of the findings shown:</Text>
          <TierTally insights={filtered} />
        </Group>
      )}

      {/* Semantic search results */}
      {shownSemanticResults && shownSemanticResults.length > 0 && (
        <div style={{
          background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius-lg)',
          // See the note on the main table below: scroll rather than clip.
          overflowX: 'auto',
        }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                <Th width="5%">Match</Th>
                <Th width="30%">Insight</Th>
                <Th>Severity</Th>
                <Th>Area</Th>
                <Th>Validation</Th>
                <Th>Date</Th>
              </tr>
            </thead>
            <tbody>
              {shownSemanticResults.map(r => (
                <tr key={r.id} style={{ borderBottom: '1px solid var(--db-border-default)' }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
                >
                  <td style={{ padding: '10px 12px' }}>
                    <span style={{
                      fontSize: 11, fontWeight: 600, color: 'var(--db-blue-text)',
                      background: 'var(--db-blue-bg)', padding: '2px 6px', borderRadius: 8,
                    }}>
                      {Math.round(r.score * 100)}%
                    </span>
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    <Link href={`/projects/${id}/discoveries/${r.discovery_id}`}
                      style={{ fontSize: 13, fontWeight: 500, color: 'var(--db-text-link)', textDecoration: 'none' }}>
                      {r.name}
                    </Link>
                    <RestatedBadge doc={r} />
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    {r.severity && <SeverityBadge severity={r.severity} type="severity" />}
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    {r.analysis_area && <AreaBadge area={r.analysis_area} />}
                  </td>
                  <td style={{ padding: '10px 12px' }}>
                    <InsightValidationBadge validation={r.validation} />
                  </td>
                  <td style={{ padding: '10px 12px', fontSize: 11, color: 'var(--db-text-tertiary)' }}>
                    {r.discovered_at ? new Date(r.discovered_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {shownSemanticResults && shownSemanticResults.length === 0 && !searching && (
        <EmptyState icon={<IconBulb size={32} />} title="No results"
          description={validationFilter !== 'All'
            ? `No "${statusMeta(validationFilter).label}" insights matched "${search}". Try a different verdict or keywords.`
            : `No insights matched "${search}". Try different keywords.`} />
      )}

      {/* Client-side filtered results (when no semantic search) */}
      {!semanticResults && filtered.length > 0 ? (<>
        <div style={{
          background: 'var(--db-bg-white)',
          border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius-lg)',
          // Scroll, do not clip. The band labels hold their width now, so on a
          // narrow window the table can want more than the card has -- and a
          // card that hides the difference drops whole columns off the right
          // edge with nothing to say it did. Feedback and half of Discovery
          // went that way at 1280px. `hidden` was here for the rounded
          // corners, which `auto` keeps.
          overflowX: 'auto',
        }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                <Th width="28%">Insight</Th>
                <Th>Priority</Th>
                <Th>Severity</Th>
                <Th>Area</Th>
                <Th>Validation</Th>
                <Th>Confidence</Th>
                <Th>Discovery</Th>
                <Th width="70px">Feedback</Th>
              </tr>
            </thead>
            <tbody>
              {paged.map((insight, idx) => {
                const targetId = String(insight.id || idx);
                const isRead = readSet.has(targetId);
                return (
                <tr key={idx} style={{
                  borderBottom: '1px solid var(--db-border-default)',
                }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
                >
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <Link
                      href={`/projects/${id}/discoveries/${insight.discoveryId}/insights/${insight.id || idx}`}
                      style={{
                        fontSize: 13, fontWeight: 500,
                        color: 'var(--db-text-link)',
                        textDecoration: 'none',
                        display: 'flex', alignItems: 'center',
                        maxWidth: 300,
                      }}
                      onMouseEnter={e => { e.currentTarget.style.textDecoration = 'underline'; }}
                      onMouseLeave={e => { e.currentTarget.style.textDecoration = 'none'; }}
                    >
                      <UnreadDot unread={!isRead} />
                      <span>{insight.name}</span>
                    </Link>
                    <RestatedBadge doc={insight} />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <PriorityCell scoring={insight.evidence_scoring} />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <SeverityCell scoring={insight.evidence_scoring} severity={insight.severity}
                      showDriver={false} labelForm="short" analysisArea={insight.analysis_area} />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <AreaBadge area={insight.analysis_area} />
                    {/* The business-risk flags, under the area they are
                        derived from rather than in a column of their own: a
                        column would be empty on every deployment whose pack
                        declares no risk categories, and these say what kind
                        of thing the area finds. Renders nothing when there
                        are none. */}
                    <RiskFlagChips scoring={insight.evidence_scoring} size="xs" labels="ids" />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <InsightValidationBadge validation={insight.validation} />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <ConfidenceCell scoring={insight.evidence_scoring} confidence={insight.confidence} labelForm="short" />
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <Link href={`/projects/${id}/discoveries/${insight.discoveryId}`}
                      style={{ fontSize: 11, color: 'var(--db-text-tertiary)', textDecoration: 'none' }}
                      onMouseEnter={e => { e.currentTarget.style.color = 'var(--db-text-link)'; }}
                      onMouseLeave={e => { e.currentTarget.style.color = 'var(--db-text-tertiary)'; }}
                    >
                      {new Date(insight.discoveryDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                    </Link>
                  </td>
                  <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <FeedbackButtons projectId={id} discoveryId={insight.discoveryId}
                        targetType="insight" targetId={String(insight.id || idx)}
                        feedback={feedbackMap[`insight:${insight.id || idx}:${insight.discoveryId}`]} />
                      <AskAboutThisButton projectId={id}
                        seed={{ type: 'insight', id: String(insight.id || idx), title: insight.name }} />
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Pagination page={page} totalPages={totalPages} onChange={p => { setPage(p); window.scrollTo(0, 0); }} />
      </>) : !semanticResults ? (
        <EmptyState icon={<IconBulb size={32} />} title="No insights found"
          description={search ? 'No insights match your search.' : 'Run a discovery to see insights.'} />
      ) : null}
    </Shell>
  );
}

/* ========== Sort Dropdown ========== */

import { useDisclosure } from '@mantine/hooks';
import { IconChevronDown } from '@tabler/icons-react';

/* ========== Filter Dropdown (value/label pairs) ========== */

function FilterDropdown({ label, value, onChange, options }: {
  label: string; value: string; onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  const [open, { toggle, close }] = useDisclosure(false);
  const current = options.find(o => o.value === value)?.label ?? value;
  return (
    <div style={{ position: 'relative' }}>
      <button onClick={toggle} style={{
        fontSize: 12, color: 'var(--db-text-tertiary)',
        background: 'none', border: 'none', cursor: 'pointer',
        fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 4,
      }}>
        {label}: {current} <IconChevronDown size={12} />
      </button>
      {open && (
        <div style={{
          position: 'absolute', right: 0, top: '100%', marginTop: 4,
          background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius)', boxShadow: '0 4px 12px rgba(0,0,0,0.08)',
          zIndex: 10, minWidth: 160,
        }}>
          {options.map(opt => (
            <div key={opt.value} onClick={() => { onChange(opt.value); close(); }}
              style={{
                padding: '6px 12px', fontSize: 12, cursor: 'pointer',
                background: opt.value === value ? 'var(--db-bg-muted)' : 'transparent',
                fontWeight: opt.value === value ? 500 : 400,
                transition: 'background 120ms ease',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
              onMouseLeave={e => { if (opt.value !== value) e.currentTarget.style.background = 'transparent'; }}
            >{opt.label}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function SortDropdown({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: string[] }) {
  const [open, { toggle, close }] = useDisclosure(false);
  return (
    <div style={{ position: 'relative' }}>
      <button onClick={toggle} style={{
        fontSize: 12, color: 'var(--db-text-tertiary)',
        background: 'none', border: 'none', cursor: 'pointer',
        fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 4,
      }}>
        Sort: {value} <IconChevronDown size={12} />
      </button>
      {open && (
        <div style={{
          position: 'absolute', right: 0, top: '100%', marginTop: 4,
          background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius)', boxShadow: '0 4px 12px rgba(0,0,0,0.08)',
          zIndex: 10, minWidth: 160,
        }}>
          {options.map(opt => (
            <div key={opt} onClick={() => { onChange(opt); close(); }}
              style={{
                padding: '6px 12px', fontSize: 12, cursor: 'pointer',
                background: opt === value ? 'var(--db-bg-muted)' : 'transparent',
                fontWeight: opt === value ? 500 : 400,
                transition: 'background 120ms ease',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
              onMouseLeave={e => { if (opt !== value) e.currentTarget.style.background = 'transparent'; }}
            >{opt}</div>
          ))}
        </div>
      )}
    </div>
  );
}
