'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Accordion, Code, Loader, Text,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconBulb, IconChevronDown, IconClipboardX, IconDatabase, IconSearch,
} from '@tabler/icons-react';
import Link from 'next/link';
import Shell from '@/components/layout/AppShell';
import RestatedBadge from '@/components/common/RestatedBadge';
import FeedbackButtons from '@/components/common/FeedbackButtons';
import {
  StatCard, SectionHeader, Th, SeverityBadge as StatusPill, AreaBadge, Pill, EmptyState, normalizeConfidence,
} from '@/components/common/UIComponents';
import { RunErrorIndicator } from '@/components/common/RunErrorIndicator';
import { ValidationLogRow } from '@/components/validation/ValidationLogRow';
import { InsightValidationBadge } from '@/components/validation/InsightValidationBadge';
import { ConfidenceCell } from '@/components/scoring/ConfidenceCell';
import { SeverityCell } from '@/components/scoring/SeverityCell';
import { PriorityCell } from '@/components/scoring/PriorityCell';
import { TierTally } from '@/components/scoring/TierTally';
import { RiskFlagChips } from '@/components/scoring/RiskFlagChips';
import { priorityTierOrder, priorityMeta, TIER_ORDER } from '@/components/scoring/priorityMeta';
import { severityBandOrder } from '@/components/scoring/severityMeta';
import UnreadDot from '@/components/common/UnreadDot';
import QuestionsDrawer from '@/components/common/QuestionsDrawer';
import { useReadSet } from '@/lib/readState';
import { api, ApiError, DiscoveryResult, Insight, Recommendation, ExplorationStep, AnalysisLogStep, ValidationLogEntry, DiscoveryQuestion, TargetFeedback } from '@/lib/api';
import { recommendationEmptyReason } from '@/lib/recommendationEmptyReason';
import { restatedToggleLabel, splitRestated } from '@/lib/restated';

// tierChips are the filter chips: the four tiers, by the words a reader acts
// on, plus All.
const tierChips = ['All', ...TIER_ORDER.map(t => priorityMeta(t).label)];

// matchesTierChip decides whether a row survives a chip.
//
// The top chip also matches a legacy `critical` SEVERITY, which is the one
// place the two vocabularies have to meet. `critical` was the top severity
// word before severity was derived and is the top priority tier now, so a
// reader filtering for the most urgent findings on a project with history
// means both -- and a chip that matched only the tier would silently hide
// every older finding that the same chip used to show.
function matchesTierChip(insight: Insight, chip: string): boolean {
  const tier = insight.evidence_scoring?.priority_tier;
  if (tier && priorityMeta(tier).label === chip) return true;
  return chip === priorityMeta('critical').label && insight.severity === 'critical';
}

// isTopTier is the same question for the KPI card.
function isTopTier(insight: Insight): boolean {
  return matchesTierChip(insight, priorityMeta('critical').label);
}

// tierOf is how a row is placed when the list is ordered by priority.
//
// A document with no tier sorts last rather than being mapped onto one. The
// run header's tally says the same thing a different way: a finding nothing
// graded has not been triaged, and giving it a tier here would claim it had.
function tierOf(insight: Insight): number {
  return priorityTierOrder(insight.evidence_scoring?.priority_tier);
}

export default function DiscoveryDetailPage() {
  const { id, runId } = useParams<{ id: string; runId: string }>();
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const [project, setProject] = useState<{ name: string; domain: string; category: string } | null>(null);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, TargetFeedback>>({});
  // Per-step / per-area / per-result logs are no longer embedded on the
  // discovery doc — fetch them from the dedicated split-log endpoints. Each
  // is independently optional (the panels render only when populated), so
  // a single failed split-log fetch shouldn't blank the whole page.
  const [explorationLog, setExplorationLog] = useState<ExplorationStep[]>([]);
  const [analysisLog, setAnalysisLog] = useState<AnalysisLogStep[]>([]);
  const [validationLog, setValidationLog] = useState<ValidationLogEntry[]>([]);
  // Recommendation-phase log: used only to explain an empty recommendations
  // section (parse error / skipped), so an empty section is never silent.
  const [recLog, setRecLog] = useState<{ status?: string; recommendations_dropped_parse?: number; error?: string } | null>(null);
  // Pending clarifying questions the agent raised for this run (enterprise-
  // backed; empty on community builds or clean runs). Answered/dismissed cards
  // drop out via onResolved.
  const [questions, setQuestions] = useState<DiscoveryQuestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [priorityFilter, setPriorityFilter] = useState<string>('All');
  const [sortBy, setSortBy] = useState<string>('Priority');
  const [showAllRecs, setShowAllRecs] = useState(false);
  const [showRestated, setShowRestated] = useState(false);
  const readInsights = useReadSet(id, 'insight');
  const readRecs = useReadSet(id, 'recommendation');

  useEffect(() => {
    Promise.all([
      api.getDiscoveryById(runId).then(setDiscovery),
      api.getProject(id).then(p => setProject({ name: p.name, domain: p.domain, category: p.category })),
      api.listFeedback(runId).then((fb) => {
        const map: Record<string, TargetFeedback> = {};
        (fb || []).forEach((f) => { map[`${f.target_type}:${f.target_id}`] = f; });
        setFeedbackMap(map);
      }).catch(() => {}),
      api.listExplorationSteps(runId).then((s) => setExplorationLog(s || [])).catch(() => {}),
      api.listAnalysisSteps(runId).then((s) => setAnalysisLog(s || [])).catch(() => {}),
      api.listValidationResults(runId).then((s) => setValidationLog(s || [])).catch(() => {}),
      api.getRecommendationLog(runId).then(setRecLog).catch(() => setRecLog(null)),
      // Project-wide pending questions (not just this run's): generation dedupes
      // pending questions across runs, so a still-open question from an earlier
      // run must stay visible here rather than being hidden by a discovery_id
      // filter it no longer matches.
      api.listProjectQuestions(id, { status: 'pending' })
        .then((q) => setQuestions(q || [])).catch(() => {}),
    ])
      .catch(() => null)
      .finally(() => setLoading(false));
  }, [id, runId]);

  // Question generation is a best-effort hop that runs AFTER the run is
  // finalized (bounded by DISCOVERY_QUESTIONS_TIMEOUT, default 3m), so on a page
  // opened right after completion the questions for THIS run may land a few
  // seconds later. Poll across that window and MERGE new questions in — polling
  // must not be skipped just because older pending questions from a prior run
  // are already shown. Only poll for a recent run, so old runs don't poll
  // needlessly. Merge-by-id (never remove) preserves optimistic answer/dismiss.
  useEffect(() => {
    if (loading || !discovery) return;
    const recent = Date.now() - new Date(discovery.discovery_date).getTime() < 6 * 60 * 1000;
    if (!recent) return;
    const POLL_INTERVAL_MS = 10000;
    const POLL_MAX_ATTEMPTS = 20; // ~3.3 min, covering the default generation timeout
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      api.listProjectQuestions(id, { status: 'pending' })
        .then((q) => {
          if (q && q.length > 0) {
            setQuestions((prev) => {
              const seen = new Set(prev.map((x) => x.id));
              return [...prev, ...q.filter((nq) => !seen.has(nq.id))];
            });
          }
        })
        .catch((e) => {
          // Community builds have no questions endpoint — a 404 is permanent, so
          // stop rather than retry for the whole window.
          if (e instanceof ApiError && e.status === 404) clearInterval(timer);
        })
        .finally(() => { if (attempts >= POLL_MAX_ATTEMPTS) clearInterval(timer); });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loading, discovery, id]);

  const handleFeedbackUpdate = (targetType: string, targetId: string, fb: TargetFeedback | null) => {
    const key = `${targetType}:${targetId}`;
    setFeedbackMap((prev) => {
      const next = { ...prev };
      if (fb) next[key] = fb;
      else delete next[key];
      return next;
    });
  };

  if (loading) return <Shell wide><Loader /></Shell>;
  if (!discovery) return <Shell wide><Text>Discovery not found</Text></Shell>;

  // Restatements split out of both lists. This page is the record of one run,
  // so the toggle matters more here than on the project lists: hiding them
  // without saying so would misreport what the run produced. The counts below
  // come from the same split, because a header that disagrees with its list is
  // worse than either number alone.
  const allInsights = discovery.insights || [];
  const { shown: distinctInsights, restated: restatedInsights } = splitRestated(allInsights);
  const insights = showRestated ? allInsights : distinctInsights;

  const allRecommendations = discovery.recommendations || [];
  const { shown: distinctRecs, restated: restatedRecs } = splitRestated(allRecommendations);
  const recommendations = [...(showRestated ? allRecommendations : distinctRecs)]
    .sort((a, b) => a.priority - b.priority);

  // Filter + sort insights. The tier filter runs BEFORE the restatement
  // split, because a row is hidden only when the row it restates is one the
  // reader can see in this list — and the filter can remove exactly that row,
  // leaving a matching insight hidden behind one the filter took away. The
  // stats above stay on the run-level split: they describe the run, which is
  // what this page is, not the current filter.
  const matching = priorityFilter === 'All'
    ? allInsights
    : allInsights.filter(i => matchesTierChip(i, priorityFilter));
  let filtered = showRestated ? matching : splitRestated(matching).shown;
  filtered = [...filtered].sort((a, b) => {
    switch (sortBy) {
      // Priority first and by default: the tier folds the severity band
      // together with whether the claim held up, which is the order a reader
      // scanning thirty findings actually wants. Ties inside a tier break on
      // the engine's own sort score, so a severe finding leads a mild one.
      case 'Priority': {
        const byTier = tierOf(a) - tierOf(b);
        if (byTier !== 0) return byTier;
        return (b.evidence_scoring?.priority_score ?? -1) - (a.evidence_scoring?.priority_score ?? -1);
      }
      case 'Severity': return severityBandOrder(a.severity) - severityBandOrder(b.severity);
      case 'Confidence': return b.confidence - a.confidence;
      case 'Area': return a.analysis_area.localeCompare(b.analysis_area);
      default: {
        const byTier = tierOf(a) - tierOf(b);
        if (byTier !== 0) return byTier;
        return (b.evidence_scoring?.priority_score ?? -1) - (a.evidence_scoring?.priority_score ?? -1);
      }
    }
  });

  // Aggregate stats
  const totalInsights = insights.length;
  // The top tier, with a legacy `critical` severity still counted: a run whose
  // insights predate the derivation has no tier on them, and reporting zero
  // for it would be a silent undercount rather than an honest one.
  const criticalCount = insights.filter(isTopTier).length;
  const avgConfidenceRaw = totalInsights > 0
    ? insights.reduce((sum, i) => sum + (i.confidence || 0), 0) / totalInsights
    : 0;
  const avgConfidence = normalizeConfidence(avgConfidenceRaw);

  const durationSec = discovery.duration ? (discovery.duration / 1000000000).toFixed(2) : '—';

  const breadcrumb = [
    { label: 'Projects', href: '/' },
    { label: project?.name || '...', href: `/projects/${id}` },
    { label: new Date(discovery.discovery_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) },
  ];

  const visibleRecs = showAllRecs ? recommendations : recommendations.slice(0, 3);
  const hiddenRecCount = recommendations.length - 3;

  // Reason shown when the recommendations section is empty, so it is never
  // silent (issue #342). Derived from the recommendation-phase log status.
  const recEmptyReason = recommendationEmptyReason(recLog);

  return (
    <Shell breadcrumb={breadcrumb} wide>
      {/* Run Header */}
      <div style={{ marginBottom: 20 }}>
        {project && (
          <div style={{ fontSize: 11, color: 'var(--db-text-tertiary)', marginBottom: 4 }}>
            {project.name} · {project.category || project.domain}
          </div>
        )}
        <div style={{ fontSize: 18, fontWeight: 500, marginBottom: 6 }}>
          Discovery run · {new Date(discovery.discovery_date).toLocaleDateString('en-US', {
            month: 'long', day: 'numeric', year: 'numeric',
          })}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <StatusPill severity={discovery.run_type === 'partial' ? 'Partial' : 'Complete'}
            type="status" />
          {/* Analysis-area failures collapse to a compact warning icon next to
              the run status. Clicking it expands the full error(s) in a
              scrollable popover instead of dumping the raw text into the page. */}
          <RunErrorIndicator errors={discovery.summary?.errors} />
          {discovery.areas_requested?.map(a => (
            <span key={a} style={{
              fontSize: 11, padding: '1px 7px', borderRadius: 'var(--db-radius)',
              background: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)',
            }}>{a}</span>
          ))}
          <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
            {discovery.total_steps} queries · completed in {durationSec}s
          </span>
        </div>
        {/* What this run found, by what to do about it. Computed here rather
            than persisted: it is a count over fields every run already
            writes, and a stored copy would go stale the moment a document is
            re-validated from the dashboard. */}
        <div style={{ marginTop: 8 }}>
          <TierTally insights={insights} />
        </div>
      </div>

      {/* Questions the agent raised — a collapsible right-edge drawer (default
          open) rather than an inline block, so the main column keeps its width.
          Renders nothing when there are no pending questions. */}
      <QuestionsDrawer
        projectId={id}
        questions={questions}
        onResolved={(qid) => setQuestions((prev) => prev.filter((q) => q.id !== qid))}
        storageKey="dbx-questions-drawer-run"
        viewAllHref={`/projects/${id}/questions`}
      />

      {/* Hero KPI Cards */}
      <div style={{
        display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 24,
      }}>
        <StatCard label="Total Insights" value={totalInsights} />
        <StatCard label="Act now" value={criticalCount}
          subtitle={`Of ${totalInsights} total insights`}
          valueColor={criticalCount > 0 ? 'var(--db-red-text)' : undefined} />
        <StatCard label="Recommendations" value={recommendations.length} />
        <StatCard label="Avg. Confidence" value={`${avgConfidence}%`}
          subtitle={`${discovery.summary?.queries_executed || 0} queries executed`} />
      </div>

      {/* Insights Section */}
      <SectionHeader title="Insights" count={filtered.length} />

      {insights.length > 0 ? (
        <>
          {/* Filter bar */}
          <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
            {tierChips.map(sev => (
              <button key={sev} onClick={() => setPriorityFilter(sev)} style={{
                fontSize: 12, padding: '4px 12px',
                border: `0.5px solid var(--db-border-strong)`,
                borderRadius: 'var(--db-radius)',
                background: priorityFilter === sev ? 'var(--db-blue-bg)' : 'var(--db-bg-white)',
                color: priorityFilter === sev ? 'var(--db-blue-text)' : 'var(--db-text-secondary)',
                cursor: 'pointer', fontFamily: 'inherit', transition: 'all 120ms ease',
              }}>{sev}</button>
            ))}
            {restatedInsights.length + restatedRecs.length > 0 && (
              <button onClick={() => setShowRestated(v => !v)} style={{
                fontSize: 12, padding: '4px 12px',
                border: `0.5px solid var(--db-border-strong)`,
                borderRadius: 'var(--db-radius)',
                background: showRestated ? 'var(--db-blue-bg)' : 'var(--db-bg-white)',
                color: showRestated ? 'var(--db-blue-text)' : 'var(--db-text-secondary)',
                cursor: 'pointer', fontFamily: 'inherit', transition: 'all 120ms ease',
              }}>{restatedToggleLabel(restatedInsights.length + restatedRecs.length, showRestated)}</button>
            )}
            <span style={{ flex: 1 }} />
            <SortDropdown value={sortBy} onChange={setSortBy} />
          </div>

          {/* Insights Table */}
          <div style={{
            background: 'var(--db-bg-white)',
            border: '1px solid var(--db-border-default)',
            borderRadius: 'var(--db-radius-lg)',
            // Scroll, do not clip — the same card as the project insights
            // list. With the band labels holding their width, a narrow window
            // can leave the table wider than the card, and `hidden` drops the
            // right-hand columns with nothing to say it did.
            overflowX: 'auto',
            marginBottom: 24,
          }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr>
                  <Th width="32%">Insight</Th>
                  <Th>Priority</Th>
                  <Th>Severity</Th>
                  <Th>Area</Th>
                  <Th>Validation</Th>
                  <Th>Confidence</Th>
                  <Th width="70px">Feedback</Th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((insight, idx) => (
                  <InsightRow key={idx} insight={insight} projectId={id} runId={runId} idx={idx}
                    isRead={readInsights.has(String(insight.id || idx))}
                    feedback={feedbackMap[`insight:${insight.id || idx}`]}
                    onFeedbackUpdate={(fb) => handleFeedbackUpdate('insight', String(insight.id || idx), fb)} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : restatedInsights.length > 0 ? (
        // Everything this run reported was judged a restatement. Saying "no
        // issues were detected" would be false, and the reveal control lives
        // inside the branch above — so a run like this had its whole output
        // hidden with no way to reach it. A suppression that cannot be undone
        // is the one thing this feature must never be.
        <EmptyState icon={<IconBulb size={32} />} title="Everything this run found was already reported"
          description={`All ${restatedInsights.length} of this run's insights restate findings already recorded. Nothing here is new — but you can read them.`}
          action={
            <button onClick={() => setShowRestated(true)} style={{
              fontSize: 12, padding: '6px 14px',
              border: '0.5px solid var(--db-border-strong)',
              borderRadius: 'var(--db-radius)',
              background: 'var(--db-bg-white)', color: 'var(--db-text-secondary)',
              cursor: 'pointer', fontFamily: 'inherit',
            }}>{restatedToggleLabel(restatedInsights.length, false)}</button>
          } />
      ) : (
        <EmptyState icon={<IconBulb size={32} />} title="No insights found"
          description="No issues were detected in this discovery run." />
      )}

      {/* Recommendations Section */}
      <div style={{ marginTop: '2.5rem' }}>
        <SectionHeader title="Recommendations" count={recommendations.length} />
      </div>

      {recommendations.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {visibleRecs.map((rec, idx) => (
            <RecommendationCard key={idx} rec={rec} projectId={id} discoveryId={runId} idx={idx}
              // allInsights, not the filtered list: the card resolves
              // related_insight_ids by searching this array, and a
              // recommendation whose source insight is a hidden restatement
              // would otherwise lose its "Addresses" links. Hiding a duplicate
              // from a LIST must not sever a reference to it.
              insights={allInsights}
              isRead={readRecs.has(String(rec.id || idx))}
              feedback={feedbackMap[`recommendation:${rec.id || idx}`]}
              onFeedbackUpdate={(fb) => handleFeedbackUpdate('recommendation', String(rec.id || idx), fb)} />
          ))}
          {!showAllRecs && hiddenRecCount > 0 && (
            <div onClick={() => setShowAllRecs(true)} style={{
              background: 'var(--db-bg-white)',
              border: '1px dashed var(--db-border-strong)',
              borderRadius: 'var(--db-radius-lg)',
              padding: '16px 20px',
              cursor: 'pointer',
              opacity: 0.7,
              textAlign: 'center',
              transition: 'opacity 120ms ease',
            }}
            onMouseEnter={e => { e.currentTarget.style.opacity = '1'; }}
            onMouseLeave={e => { e.currentTarget.style.opacity = '0.7'; }}
            >
              <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--db-text-secondary)' }}>
                + {hiddenRecCount} more recommendations
              </span>
            </div>
          )}
        </div>
      ) : (
        <EmptyState icon={<IconClipboardX size={32} />} title="No recommendations available"
          description={recEmptyReason} />
      )}

      {/* Transparency: How the AI Found This */}
      {((explorationLog && explorationLog.length > 0) ||
        (analysisLog && analysisLog.length > 0)) && (
        <div style={{ marginTop: '2.5rem' }}>
          <SectionHeader title="How the AI Found This" />
          <Accordion variant="separated" styles={{
            item: { borderColor: 'var(--db-border-default)' },
            control: { fontSize: 13 },
          }}>
            {explorationLog && explorationLog.length > 0 && (
              <Accordion.Item value="exploration">
                <Accordion.Control>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <IconDatabase size={16} />
                    <span style={{ fontWeight: 500 }}>Exploration Steps ({explorationLog.length})</span>
                  </span>
                </Accordion.Control>
                <Accordion.Panel>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {explorationLog.map((step, idx) => (
                      <div key={idx} style={{
                        border: '1px solid var(--db-border-default)',
                        borderRadius: 'var(--db-radius)',
                        padding: '10px 12px',
                      }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <span style={{ fontSize: 12, fontWeight: 600 }}>Step {step.step}</span>
                            {/* Datasource this step queried — shown only for a non-primary
                                datasource, so single-warehouse runs stay unlabeled. */}
                            {step.warehouse_id && step.warehouse_id !== 'default' && (
                              <MicroBadge color="blue">{step.warehouse_id}</MicroBadge>
                            )}
                          </span>
                          <span style={{ display: 'flex', gap: 4 }}>
                            {step.row_count > 0 && <MicroBadge>{step.row_count} rows</MicroBadge>}
                            {step.execution_time_ms > 0 && <MicroBadge>{step.execution_time_ms}ms</MicroBadge>}
                            {step.fixed && <MicroBadge color="amber">auto-fixed</MicroBadge>}
                            {step.error && <MicroBadge color="red">error</MicroBadge>}
                            {step.query && !step.error && (
                              <FeedbackButtons projectId={id} discoveryId={runId} targetType="exploration_step"
                                targetId={String(step.step)}
                                feedback={feedbackMap[`exploration_step:${step.step}`]}
                                onUpdate={(fb) => handleFeedbackUpdate('exploration_step', String(step.step), fb)} />
                            )}
                          </span>
                        </div>
                        {step.thinking && (
                          <div style={{ fontSize: 12, color: 'var(--db-text-tertiary)', marginBottom: 4 }}>{step.thinking}</div>
                        )}
                        {step.query && (
                          <Code block style={{ fontSize: 11, maxHeight: 80, overflow: 'auto' }}>{step.query}</Code>
                        )}
                        {step.error && <div style={{ fontSize: 12, color: 'var(--db-red-text)', marginTop: 4 }}>{step.error}</div>}
                      </div>
                    ))}
                  </div>
                </Accordion.Panel>
              </Accordion.Item>
            )}

            {analysisLog && analysisLog.length > 0 && (
              <Accordion.Item value="analysis">
                <Accordion.Control>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <IconBulb size={16} />
                    <span style={{ fontWeight: 500 }}>Analysis by Area ({analysisLog.length})</span>
                  </span>
                </Accordion.Control>
                <Accordion.Panel>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {analysisLog.map((step, idx) => (
                      <div key={idx} style={{
                        border: '1px solid var(--db-border-default)',
                        borderRadius: 'var(--db-radius)',
                        padding: '10px 12px',
                      }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 13, fontWeight: 500 }}>{step.area_name || step.area_id}</span>
                          <span style={{ display: 'flex', gap: 4 }}>
                            <MicroBadge>{step.relevant_queries} queries</MicroBadge>
                            <MicroBadge>{step.tokens_in + step.tokens_out} tokens</MicroBadge>
                            {step.duration_ms > 0 && <MicroBadge>{(step.duration_ms / 1000).toFixed(1)}s</MicroBadge>}
                            {step.error && <MicroBadge color="red">error</MicroBadge>}
                          </span>
                        </div>
                        {step.error && <div style={{ fontSize: 12, color: 'var(--db-red-text)', marginTop: 4 }}>{step.error}</div>}
                      </div>
                    ))}
                  </div>
                </Accordion.Panel>
              </Accordion.Item>
            )}

            {validationLog && validationLog.length > 0 && (
              <Accordion.Item value="validation">
                <Accordion.Control>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <IconSearch size={16} />
                    <span style={{ fontWeight: 500 }}>Validation ({validationLog.length})</span>
                  </span>
                </Accordion.Control>
                <Accordion.Panel>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {validationLog.map((v, idx) => (
                      <ValidationLogRow key={idx} entry={v} />
                    ))}
                  </div>
                </Accordion.Panel>
              </Accordion.Item>
            )}
          </Accordion>
        </div>
      )}
    </Shell>
  );
}

/* ========== Insight Table Row ========== */

function InsightRow({ insight, projectId, runId, idx, isRead, feedback, onFeedbackUpdate }: {
  insight: Insight; projectId: string; runId: string; idx: number;
  isRead: boolean;
  feedback?: TargetFeedback; onFeedbackUpdate: (fb: TargetFeedback | null) => void;
}) {
  return (
    <tr id={insight.id ? `insight-${insight.id}` : undefined}
      style={{ borderBottom: '1px solid var(--db-border-default)' }}
      onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
    >
      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
        <Link href={`/projects/${projectId}/discoveries/${runId}/insights/${insight.id || idx}`}
          style={{
            fontSize: 13, fontWeight: 500, color: 'var(--db-text-link)',
            textDecoration: 'none', cursor: 'pointer', maxWidth: 320,
            display: 'flex', alignItems: 'center',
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
        {/* `showDriver={false}` to match the project insights list. A driver
            figure beside the band in a dense table put a number on one of the
            two lists and not the other, for the same findings -- and the
            figure is a severity INPUT, not the severity, so a reader comparing
            the lists had to work out which. It stays on the insight detail
            page, which has room and is where someone goes for the derivation. */}
        <SeverityCell scoring={insight.evidence_scoring} severity={insight.severity} labelForm="short"
          showDriver={false} analysisArea={insight.analysis_area} />
      </td>
      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
        <AreaBadge area={insight.analysis_area} />
        {/* The same chips the project insights list carries. They were added
            to one list and not the other, so the kind of business risk a
            finding carries was visible on a project's list and absent from
            the run that produced it -- the same findings, two readings. */}
        <RiskFlagChips scoring={insight.evidence_scoring} size="xs" labels="ids" />
      </td>
      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
        <InsightValidationBadge validation={insight.validation} />
      </td>
      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
        <ConfidenceCell scoring={insight.evidence_scoring} confidence={insight.confidence} labelForm="short" />
      </td>
      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
        <FeedbackButtons projectId={projectId} discoveryId={runId} targetType="insight"
          targetId={String(insight.id || idx)}
          feedback={feedback} onUpdate={onFeedbackUpdate} />
      </td>
    </tr>
  );
}

/* ========== Recommendation Card ========== */

function RecommendationCard({ rec, projectId, discoveryId, idx, insights, isRead, feedback, onFeedbackUpdate }: {
  rec: Recommendation; projectId: string; discoveryId: string; idx: number;
  insights: Insight[];
  isRead: boolean;
  feedback?: TargetFeedback | null; onFeedbackUpdate?: (fb: TargetFeedback | null) => void;
}) {
  const effortColors: Record<string, { bg: string; color: string }> = {
    low: { bg: '#EAF3DE', color: '#3B6D11' },
    medium: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
    high: { bg: '#FAECE7', color: '#993C1D' },
  };

  // Derive effort from priority
  const effort = rec.priority <= 1 ? 'low' : rec.priority <= 3 ? 'medium' : 'high';
  const effortStyle = effortColors[effort] || effortColors.medium;

  return (
    <div id={rec.id ? `recommendation-${rec.id}` : undefined} style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      padding: '16px 20px',
    }}>
      {/* Title row */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 6 }}>
        <Link href={`/projects/${projectId}/discoveries/${discoveryId}/recommendations/${rec.id || idx}`}
          style={{
            fontSize: 14, fontWeight: 500, flex: 1,
            color: 'var(--db-text-primary)', textDecoration: 'none',
            display: 'flex', alignItems: 'center',
          }}
          onMouseEnter={e => { e.currentTarget.style.color = 'var(--db-text-link)'; }}
          onMouseLeave={e => { e.currentTarget.style.color = 'var(--db-text-primary)'; }}
        >
          <UnreadDot unread={!isRead} />
          <span>{rec.title}</span>
        </Link>
        <RestatedBadge doc={rec} />
        <FeedbackButtons projectId={projectId} discoveryId={discoveryId} targetType="recommendation"
          targetId={String(rec.id || idx)} feedback={feedback} onUpdate={onFeedbackUpdate} />
      </div>

      {/* Pills + impact row */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <Pill bg={effortStyle.bg} color={effortStyle.color}>
          {effort.charAt(0).toUpperCase() + effort.slice(1)} effort
        </Pill>
        {rec.expected_impact?.estimated_improvement && (
          rec.expected_impact.estimated_improvement.length > 30
            ? <span style={{ fontSize: 12, color: 'var(--db-green-text)' }}>
                {rec.expected_impact.estimated_improvement}
              </span>
            : <Pill bg="var(--db-green-bg)" color="var(--db-green-text)">
                {rec.expected_impact.estimated_improvement}
              </Pill>
        )}
      </div>

      {/* Metadata */}
      <div style={{ display: 'flex', gap: 16, fontSize: 12, color: 'var(--db-text-tertiary)', marginBottom: 8, flexWrap: 'wrap' }}>
        {rec.target_segment && (
          <span>{rec.segment_size?.toLocaleString() || ''} {rec.target_segment}</span>
        )}
        {rec.expected_impact?.metric && (
          <span>{rec.expected_impact.metric}</span>
        )}
        {/* The band, or — on a recommendation written before the scorer
            existed — its stored number marked legacy. The guard keeps a
            recommendation that carries neither silent, as it was before. */}
        {(rec.evidence_scoring || rec.confidence > 0) && (
          <ConfidenceCell scoring={rec.evidence_scoring} confidence={rec.confidence} size="xs" />
        )}
      </div>

      {/* Related Insights */}
      {rec.related_insight_ids && rec.related_insight_ids.length > 0 && (() => {
        const relatedInsights = rec.related_insight_ids
          .map(rid => insights.find(i => i.id === rid))
          .filter(Boolean) as Insight[];
        if (relatedInsights.length === 0) return null;
        return (
          <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)', fontWeight: 500 }}>Addresses:</span>
            {relatedInsights.map((insight, i) => (
              <Link key={i} href={`/projects/${projectId}/discoveries/${discoveryId}/insights/${insight.id}`}
                style={{
                  fontSize: 11, padding: '1px 8px', borderRadius: 'var(--db-radius)',
                  background: 'var(--db-blue-bg)', color: 'var(--db-blue-text)',
                  textDecoration: 'none', transition: 'opacity 120ms ease',
                }}
                onMouseEnter={e => { e.currentTarget.style.opacity = '0.8'; }}
                onMouseLeave={e => { e.currentTarget.style.opacity = '1'; }}
              >
                {insight.name}
              </Link>
            ))}
          </div>
        );
      })()}

      {/* Description */}
      {rec.description && (
        <div style={{ fontSize: 13, color: 'var(--db-text-secondary)', lineHeight: 1.6, marginBottom: rec.actions?.length ? 0 : undefined }}>
          {rec.description}
        </div>
      )}

      {/* Action Steps */}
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
}

/* ========== Page-Specific Components ========== */

function MicroBadge({ children, color }: { children: React.ReactNode; color?: 'red' | 'amber' | 'blue' }) {
  const bg = color === 'red' ? 'var(--db-red-bg)' : color === 'amber' ? 'var(--db-amber-bg)' : color === 'blue' ? 'var(--db-blue-bg)' : 'var(--db-bg-muted)';
  const textColor = color === 'red' ? 'var(--db-red-text)' : color === 'amber' ? 'var(--db-amber-text)' : color === 'blue' ? 'var(--db-blue-text)' : 'var(--db-text-tertiary)';
  return (
    <span style={{
      fontSize: 10, fontWeight: 500, padding: '1px 6px', borderRadius: 4,
      background: bg, color: textColor,
    }}>{children}</span>
  );
}

function SortDropdown({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, { toggle, close }] = useDisclosure(false);
  const options = ['Priority', 'Severity', 'Confidence', 'Area'];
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
          zIndex: 10, minWidth: 140,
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

