'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader } from '@mantine/core';
import { IconChevronDown, IconStack2 } from '@tabler/icons-react';
import { useDisclosure } from '@mantine/hooks';
import Link from 'next/link';
import Shell from '@/components/layout/AppShell';
import FeedbackButtons from '@/components/common/FeedbackButtons';
import AskAboutThisButton from '@/components/ask/AskAboutThisButton';
import {
  SectionHeader, Pill, EmptyState, SearchInput, Pagination,
} from '@/components/common/UIComponents';
import UnreadDot from '@/components/common/UnreadDot';
import { useReadSet } from '@/lib/readState';
import { ConfidenceCell } from '@/components/scoring/ConfidenceCell';
import { SeverityCell } from '@/components/scoring/SeverityCell';
import { PriorityCell } from '@/components/scoring/PriorityCell';
import { priorityTierOrder } from '@/components/scoring/priorityMeta';

import { collapseByKey, restatedToggleLabel, splitRestated } from '@/lib/restated';
import RestatedBadge from '@/components/common/RestatedBadge';
import { api, Insight, Project, Recommendation, SearchResultItem, TargetFeedback } from '@/lib/api';

interface RecWithContext extends Recommendation {
  discoveryId: string;
  discoveryDate: string;
  discoveryInsights: Insight[];
}

export default function RecommendationsListPage() {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<Project | null>(null);
  const [allRecs, setAllRecs] = useState<RecWithContext[]>([]);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, TargetFeedback>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('Priority');
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const [semanticResults, setSemanticResults] = useState<SearchResultItem[] | null>(null);
  const [showRestated, setShowRestated] = useState(false);
  const [searching, setSearching] = useState(false);
  const hasEmbedding = !!project?.embedding?.provider;
  const readSet = useReadSet(id, 'recommendation');

  useEffect(() => {
    Promise.all([
      api.getProject(id).then(p => setProject(p)),
      api.listDiscoveries(id).then(discoveries => {
        const recs: RecWithContext[] = [];
        const collected: RecWithContext[] = [];

        for (const d of (discoveries || [])) {
          api.listFeedback(d.id).then(fb => {
            for (const f of (fb || [])) {
              setFeedbackMap(prev => ({ ...prev, [`${f.target_type}:${f.target_id}:${f.discovery_id}`]: f }));
            }
          }).catch(() => {});

          for (const rec of (d.recommendations || [])) {
            collected.push({
              ...rec,
              discoveryId: d.id,
              discoveryDate: d.discovery_date,
              discoveryInsights: d.insights || [],
            });
          }
        }
        // One row per title, collapsed AFTER collecting so a canonical row can
        // win over a restatement sharing its title — see collapseByKey.
        recs.push(...collapseByKey(collected, r => r.title));
        setAllRecs(recs);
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
        types: ['recommendation'],
      })
        .then(resp => setSemanticResults(resp.results))
        .catch(() => setSemanticResults(null))
        .finally(() => setSearching(false));
    }, !hasEmbedding || !search.trim() ? 0 : 400);
    return () => clearTimeout(timer);
  }, [search, hasEmbedding, id]);

  if (loading) return <Shell><Loader /></Shell>;

  // The text filter runs BEFORE the restatement split — a row is hidden only
  // when the row it restates is one the reader can see in this list, and a
  // filter that removes the original would otherwise leave a matching
  // recommendation hidden behind nothing. Hidden by default, never dropped:
  // the judgement is a similarity score and it can be wrong, so one click
  // brings them back with the score that hid them.
  let matching = allRecs;
  if (search) {
    const q = search.toLowerCase();
    matching = matching.filter(r =>
      r.title.toLowerCase().includes(q) ||
      r.description?.toLowerCase().includes(q) ||
      r.category?.toLowerCase().includes(q) ||
      r.target_segment?.toLowerCase().includes(q)
    );
  }
  const { shown: distinctRecs, restated: restatedRecs } = splitRestated(matching);

  // The semantic results are a reading surface too, and the one most likely
  // to show a fold: a restatement and the row it restates embed almost
  // identically, so a query that matches one matches the other and they come
  // back adjacent. Hidden by the same rule and revealed by the same toggle, or
  // a search would undo the suppression every other list on this page applies.
  const semanticSplit = semanticResults ? splitRestated(semanticResults) : null;
  const shownSemanticResults = semanticSplit
    ? (showRestated ? semanticResults : semanticSplit.shown)
    : null;
  // The toggle governs whichever list is being read, so its count is of rows
  // revealing will actually produce — not of a list the reader cannot see.
  const restatedCount = semanticSplit ? semanticSplit.restated.length : restatedRecs.length;

  let filtered = showRestated ? matching : distinctRecs;

  // Sort. Priority was already the default here, and it means something now:
  // the tier comes from the matrix over the severity this recommendation
  // inherits from the insights it cites and whether its own claims held up.
  //
  // By the TIER rather than the `priority` integer, with the integer as the
  // fallback. The integer is a projection of the tier onto the 1-5 scale the
  // field has always carried, so the two agree on a scored document -- but a
  // legacy document's integer is the analysis model's own ranking, and
  // ordering a mixed list by it would interleave derived tiers with guesses.
  const byPriority = (a: RecWithContext, b: RecWithContext) => {
    const byTier = priorityTierOrder(a.evidence_scoring?.priority_tier)
      - priorityTierOrder(b.evidence_scoring?.priority_tier);
    if (byTier !== 0) return byTier;
    const byScore = (b.evidence_scoring?.priority_score ?? -1) - (a.evidence_scoring?.priority_score ?? -1);
    if (byScore !== 0) return byScore;
    return (a.priority || 99) - (b.priority || 99);
  };
  filtered = [...filtered].sort((a, b) => {
    switch (sortBy) {
      case 'Priority': return byPriority(a, b);
      case 'Confidence': return (b.confidence || 0) - (a.confidence || 0);
      case 'Segment size': return (b.segment_size || 0) - (a.segment_size || 0);
      case 'Date': return new Date(b.discoveryDate).getTime() - new Date(a.discoveryDate).getTime();
      default: return byPriority(a, b);
    }
  });

  const totalPages = Math.ceil(filtered.length / pageSize);
  const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

  const breadcrumb = [
    { label: 'Projects', href: '/' },
    { label: project?.name || '...', href: `/projects/${id}` },
    { label: 'Recommendations' },
  ];

  return (
    <Shell breadcrumb={breadcrumb}>
      <SectionHeader title="All Recommendations" count={shownSemanticResults ? shownSemanticResults.length : filtered.length} right={
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {searching && <Loader size="xs" />}
          <SearchInput value={search} onChange={v => { setSearch(v); setPage(1); }}
            placeholder={hasEmbedding ? 'Semantic search recommendations...' : 'Filter recommendations...'} />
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
          <SortDropdown value={sortBy} onChange={setSortBy}
            options={['Priority', 'Confidence', 'Segment size', 'Date']} />
        </div>
      } />

      {/* Semantic search results */}
      {shownSemanticResults && shownSemanticResults.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {shownSemanticResults.map(r => (
            <Link key={r.id} href={`/projects/${id}/discoveries/${r.discovery_id}/recommendations/${r.id}`}
              style={{ textDecoration: 'none' }}>
              <div style={{
                background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius-lg)', padding: '16px 20px',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <span style={{
                    fontSize: 11, fontWeight: 600, color: 'var(--db-blue-text)',
                    background: 'var(--db-blue-bg)', padding: '2px 8px', borderRadius: 10,
                  }}>
                    {Math.round(r.score * 100)}% match
                  </span>
                  <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--db-text-primary)' }}>
                    {r.name || r.title}
                  </span>
                  <RestatedBadge doc={r} />
                </div>
                {r.description && (
                  <p style={{ fontSize: 13, color: 'var(--db-text-secondary)', margin: 0, lineHeight: 1.5 }}>
                    {r.description.slice(0, 200)}{r.description.length > 200 ? '...' : ''}
                  </p>
                )}
              </div>
            </Link>
          ))}
        </div>
      )}

      {semanticResults && semanticResults.length === 0 && !searching && (
        <EmptyState icon={<IconStack2 size={32} />} title="No results"
          description={`No recommendations matched "${search}". Try different keywords.`} />
      )}

      {/* Client-side filtered results (when no semantic search) */}
      {!semanticResults && filtered.length > 0 ? (<>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {paged.map((rec, idx) => {
            // The "effort" pill was never about effort: it read the priority
            // integer, which the analysis model wrote and which now comes from
            // the priority matrix. A tier badge says the same thing without
            // claiming to know how much work the action is, so the pill goes
            // and the badge takes its place.
            const relatedInsights = (rec.related_insight_ids || [])
              .map(rid => rec.discoveryInsights.find(i => i.id === rid))
              .filter(Boolean) as Insight[];
            const targetId = String(rec.id || idx);
            const isRead = readSet.has(targetId);

            return (
              <div key={idx} style={{
                background: 'var(--db-bg-white)',
                border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius-lg)',
                padding: '16px 20px',
              }}>
                {/* Title row */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 6 }}>
                  <Link
                    href={`/projects/${id}/discoveries/${rec.discoveryId}/recommendations/${rec.id || idx}`}
                    style={{
                      fontSize: 14, fontWeight: 500, flex: 1,
                      color: 'var(--db-text-primary)',
                      textDecoration: 'none',
                      display: 'flex', alignItems: 'center',
                    }}
                    onMouseEnter={e => { e.currentTarget.style.color = 'var(--db-text-link)'; }}
                    onMouseLeave={e => { e.currentTarget.style.color = 'var(--db-text-primary)'; }}
                  >
                    <UnreadDot unread={!isRead} />
                    <span>{rec.title}</span>
                  </Link>
                  <RestatedBadge doc={rec} />
                  <FeedbackButtons projectId={id} discoveryId={rec.discoveryId} targetType="recommendation"
                    targetId={targetId}
                    feedback={feedbackMap[`recommendation:${targetId}:${rec.discoveryId}`]} />
                  <AskAboutThisButton projectId={id}
                    seed={{ type: 'recommendation', id: targetId, title: rec.title }} />
                </div>

                {/* Pills row */}
                <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <PriorityCell scoring={rec.evidence_scoring} size="xs" />
                  <SeverityCell scoring={rec.evidence_scoring} severity={rec.severity ?? ''}
                    size="xs" showDriver={false} inherited />
                  {rec.expected_impact?.estimated_improvement && (
                    rec.expected_impact.estimated_improvement.length > 30
                      ? <span style={{ fontSize: 12, color: 'var(--db-green-text)' }}>
                          {rec.expected_impact.estimated_improvement}
                        </span>
                      : <Pill bg="var(--db-green-bg)" color="var(--db-green-text)">
                          {rec.expected_impact.estimated_improvement}
                        </Pill>
                  )}
                  <Link href={`/projects/${id}/discoveries/${rec.discoveryId}`}
                    style={{
                      fontSize: 11, padding: '2px 8px', borderRadius: 'var(--db-radius)',
                      background: 'var(--db-bg-muted)', color: 'var(--db-text-tertiary)',
                      textDecoration: 'none', transition: 'color 120ms ease',
                    }}
                    onMouseEnter={e => { e.currentTarget.style.color = 'var(--db-text-link)'; }}
                    onMouseLeave={e => { e.currentTarget.style.color = 'var(--db-text-tertiary)'; }}
                  >
                    {new Date(rec.discoveryDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                  </Link>
                </div>

                {/* Metadata */}
                <div style={{ display: 'flex', gap: 16, fontSize: 12, color: 'var(--db-text-tertiary)', marginBottom: 8, flexWrap: 'wrap' }}>
                  {rec.target_segment && (
                    <span>{rec.segment_size?.toLocaleString() || ''} {rec.target_segment}</span>
                  )}
                  {rec.expected_impact?.metric && <span>{rec.expected_impact.metric}</span>}
                  {/* The band, or the stored number marked legacy. Same branch
                      as the run page's rows — one reader for one fact. */}
                  {(rec.evidence_scoring || rec.confidence > 0) && (
                    <ConfidenceCell scoring={rec.evidence_scoring} confidence={rec.confidence} size="xs" />
                  )}
                </div>

                {/* Related insights */}
                {relatedInsights.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)', fontWeight: 500 }}>Addresses:</span>
                    {relatedInsights.map((insight, i) => (
                      <Link key={i} href={`/projects/${id}/discoveries/${rec.discoveryId}/insights/${insight.id}`}
                        style={{
                          fontSize: 11, padding: '1px 8px', borderRadius: 'var(--db-radius)',
                          background: 'var(--db-blue-bg)', color: 'var(--db-blue-text)',
                          textDecoration: 'none',
                        }}
                      >
                        {insight.name}
                      </Link>
                    ))}
                  </div>
                )}

                {/* Description */}
                {rec.description && (
                  <div style={{ fontSize: 13, color: 'var(--db-text-secondary)', lineHeight: 1.6 }}>
                    {rec.description}
                  </div>
                )}

                {/* Action steps */}
                {rec.actions && rec.actions.length > 0 && (
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--db-border-default)' }}>
                    <div style={{
                      fontSize: 11, fontWeight: 500, color: 'var(--db-text-tertiary)',
                      textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 6,
                    }}>Action steps</div>
                    {rec.actions.map((action, i) => (
                      <div key={i} style={{
                        display: 'flex', gap: 6, fontSize: 13, color: 'var(--db-text-secondary)',
                        lineHeight: 1.6, marginBottom: 4,
                      }}>
                        <span style={{ color: 'var(--db-text-tertiary)', fontWeight: 500, flexShrink: 0 }}>{i + 1}</span>
                        <span>{action}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <Pagination page={page} totalPages={totalPages} onChange={p => { setPage(p); window.scrollTo(0, 0); }} />
      </>) : !semanticResults ? (
        <EmptyState icon={<IconStack2 size={32} />} title="No recommendations found"
          description={search ? 'No recommendations match your search.' : 'Run a discovery to get recommendations.'} />
      ) : null}
    </Shell>
  );
}

/* ========== Sort Dropdown ========== */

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
