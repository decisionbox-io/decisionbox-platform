// An insight or a recommendation, in one model (#519).
//
// Ported from the mobile client's `features/findings/models/finding.dart`, and
// for the reason that file gives: the two server documents differ in their
// headline fields — an insight has a `name`, a severity and an affected count;
// a recommendation has a `title`, a priority and an expected impact — but
// everything the UI does with them afterwards is identical. Render the prose,
// show the verdict, offer "Ask about this", bookmark it, mark it read.
// Modelling them separately would duplicate every screen for no gain.
//
// The community `api.ts` types are the input. Two fields the API serves are
// missing from them — `Project.business_summary` and
// `StandaloneInsight.description_md` — so they are declared here rather than
// in the community client: two optional strings are not worth a platform PR,
// and the business view is the only reader that wants them.

import type {
  InsightValidation,
  Project,
  Scoring,
  SearchResultItem,
  StandaloneInsight,
  StandaloneRecommendation,
} from '@/lib/api';
import { priorityChip, priorityTierRank } from '@/lib/business/scoring';

export type FindingKind = 'insight' | 'recommendation';

export function kindSingular(kind: FindingKind): string {
  return kind === 'insight' ? 'Insight' : 'Recommendation';
}

export function kindPlural(kind: FindingKind): string {
  return kind === 'insight' ? 'Insights' : 'Recommendations';
}

/**
 * How bad an insight is. Free-form server-side, so `other` carries anything
 * this build does not know rather than dropping it.
 */
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info' | 'other';

const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export function parseSeverity(value: string | null | undefined): Severity {
  const raw = value?.trim().toLowerCase();
  if (!raw) return 'other';
  return (SEVERITIES as string[]).includes(raw) ? (raw as Severity) : 'other';
}

/** Ordering for a list that leads with what matters. Lower sorts first. */
export function severityRank(severity: Severity): number {
  const at = SEVERITIES.indexOf(severity);
  return at < 0 ? SEVERITIES.length : at;
}

/** The severities a reader triages by, most urgent first. */
export const TRIAGE_SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];

/**
 * The counts per triage severity, and the worst one that actually has
 * something in it.
 *
 * A tile that groups severities cannot lead anywhere true, so the tile names
 * ONE severity — the worst with findings — and opens exactly that. Nothing in
 * triage at all means an all-informational project, where critical is an
 * honest zero and matches the breakdown bar beneath it.
 */
export function worstWithFindings(findings: BusinessFinding[]): Severity {
  for (const severity of TRIAGE_SEVERITIES) {
    if (findings.some((f) => f.severity === severity)) return severity;
  }
  return 'critical';
}

/** The projected impact of acting on a recommendation. */
export interface ExpectedImpact {
  metric?: string;
  estimatedImprovement?: string;
  reasoning?: string;
}

/** "Churn +4%" — the headline a business reader scans for. */
export function impactSummary(impact: ExpectedImpact | undefined): string | null {
  if (!impact) return null;
  const { metric, estimatedImprovement } = impact;
  if (!estimatedImprovement) return metric || null;
  if (!metric) return estimatedImprovement;
  return `${metric} ${estimatedImprovement}`;
}

export interface BusinessFinding {
  id: string;
  kind: FindingKind;
  /** `name` for an insight, `title` for a recommendation. */
  headline: string;
  discoveryId?: string;
  /** Plain-text prose — the fallback for documents written before `description_md`. */
  description: string;
  /** Markdown prose authored for display. Present on current documents. */
  descriptionMd?: string;
  analysisArea?: string;
  // --- insight-shaped ---
  /**
   * The severity WORD. Since the scoring epic it is the derived band mirrored
   * onto the document — `high`, `medium` or `low` — and on anything from
   * before it, the analysis model's own guess, which could also be `critical`
   * or `info`. Both still arrive, which is why this stays the free-form union
   * and `scoring` below is what says whether it was derived.
   */
  severity: Severity;
  riskScore?: number;
  confidence?: number;
  targetSegment?: string;
  /**
   * The derived grade: priority tier, severity band, confidence band and the
   * engine's own words for each. Absent on a document written before the
   * scorer existed. Read through `lib/business/scoring.ts`, which is where
   * this view decides what to show of it.
   */
  scoring?: Scoring;
  // --- recommendation-shaped ---
  priority?: number;
  segmentSize?: number;
  expectedImpact?: ExpectedImpact;
  actions: string[];
  relatedInsightIds: string[];
  recommendationCategory?: string;
  // --- shared ---
  validation?: InsightValidation;
  duplicateOf?: string;
  similarityScore?: number;
  observedAt?: string;
}

/** The prose to render, preferring the authored Markdown. */
export function findingBody(finding: BusinessFinding): string {
  return finding.descriptionMd && finding.descriptionMd.length > 0
    ? finding.descriptionMd
    : finding.description;
}

/** Never a blank row, whatever the document carries. */
export function displayHeadline(finding: BusinessFinding): string {
  const headline = finding.headline.trim();
  return headline || `Untitled ${kindSingular(finding.kind).toLowerCase()}`;
}

/**
 * Whether this restates another finding already reported. Surfaced rather than
 * silently dropped: the judgement is a similarity score and it can be wrong.
 */
export function isRestatement(finding: BusinessFinding): boolean {
  return Boolean(finding.duplicateOf);
}

/**
 * The API's standalone insight, plus the Markdown field it actually serves.
 *
 * The business view reads the standalone collections — addressed by the
 * finding's own id — never the copies embedded in a discovery document, so
 * these are the only two shapes it has to know.
 */
export type InsightDoc = StandaloneInsight & { description_md?: string };

export type RecommendationDoc = StandaloneRecommendation & { description_md?: string };

/** The API's project, plus the business blurb it serves but the client omits. */
export type ProjectDoc = Project & { business_summary?: string };

/**
 * What the project is about: the generated business summary when there is one,
 * the operator's description otherwise. Same precedence as the mobile app's
 * `Project.about`.
 */
export function projectAbout(project: ProjectDoc | null): string | null {
  if (!project) return null;
  return project.business_summary?.trim() || project.description?.trim() || null;
}

export function insightToFinding(doc: InsightDoc): BusinessFinding {
  return {
    id: doc.id,
    kind: 'insight',
    headline: doc.name ?? '',
    discoveryId: doc.discovery_id,
    description: doc.description ?? '',
    descriptionMd: doc.description_md,
    analysisArea: doc.analysis_area,
    severity: parseSeverity(doc.severity),
    riskScore: doc.risk_score,
    confidence: doc.confidence,
    targetSegment: doc.target_segment,
    scoring: doc.evidence_scoring,
    actions: [],
    relatedInsightIds: [],
    validation: doc.validation,
    duplicateOf: doc.duplicate_of,
    similarityScore: doc.similarity_score,
    observedAt: doc.discovered_at || doc.created_at,
  };
}

export function recommendationToFinding(doc: RecommendationDoc): BusinessFinding {
  const impact = doc.expected_impact;
  return {
    id: doc.id,
    kind: 'recommendation',
    headline: doc.title ?? '',
    discoveryId: doc.discovery_id,
    description: doc.description ?? '',
    descriptionMd: doc.description_md,
    // A recommendation document carries NO analysis area, and
    // `recommendation_category` is not one — it names a segment and is often
    // empty. The area is the area of the insights it came from, which
    // `resolveRecommendationArea` reads off `related_insight_ids` once the
    // insights are loaded.
    analysisArea: undefined,
    // A recommendation carries no severity WORD of its own either; its
    // urgency is its priority, which the card renders instead. The scorer
    // does grade it: its confidence is its own verdict's, and its severity
    // band is inherited from the most severe insight it cites.
    severity: 'other',
    confidence: doc.confidence,
    scoring: doc.evidence_scoring,
    targetSegment: doc.target_segment,
    priority: doc.priority,
    segmentSize: doc.segment_size,
    expectedImpact: impact
      ? {
          metric: impact.metric || undefined,
          estimatedImprovement: impact.estimated_improvement || undefined,
          reasoning: impact.reasoning || undefined,
        }
      : undefined,
    actions: doc.actions ?? [],
    relatedInsightIds: doc.related_insight_ids ?? [],
    recommendationCategory: doc.recommendation_category,
    validation: doc.validation,
    duplicateOf: doc.duplicate_of,
    similarityScore: doc.similarity_score,
    observedAt: doc.created_at,
  };
}

/**
 * The analysis area a recommendation belongs to.
 *
 * Derived, not stored: the document has no `analysis_area`, and
 * `recommendation_category` is a segment that is frequently empty — grouping
 * on it silently produces one bucket called nothing. The area is the one its
 * related insights were found in, so it is resolved against the insights in
 * hand and left undefined when none of them is loaded.
 */
export function resolveRecommendationArea(
  recommendation: BusinessFinding,
  insightsById: Map<string, BusinessFinding>,
): string | undefined {
  for (const id of recommendation.relatedInsightIds) {
    const area = insightsById.get(id)?.analysisArea;
    if (area) return area;
  }
  return undefined;
}

/** A search hit, as the same card every other list renders. */
export function searchResultToFinding(item: SearchResultItem): BusinessFinding | null {
  if (item.type !== 'insight' && item.type !== 'recommendation') return null;
  return {
    id: item.id,
    kind: item.type,
    // An insight's headline is `name`, a recommendation's is `title`; the
    // search response carries `name` always and `title` only sometimes.
    headline: item.title || item.name || '',
    discoveryId: item.discovery_id,
    description: item.description ?? '',
    analysisArea: item.analysis_area,
    severity: parseSeverity(item.severity),
    actions: [],
    relatedInsightIds: [],
    validation: item.validation,
    duplicateOf: item.duplicate_of,
    similarityScore: undefined,
    // NO SCORING: the search response does not carry the block, so a result
    // card shows the severity WORD rather than the tier its list row would.
    // Not a contradiction — on a scored document that word IS the derived
    // band, mirrored onto the document by the scorer — but it is one axis
    // instead of two, and closing it means the search API serving the block.
  };
}

/**
 * The order a reader should meet insights in: the ranking's, then the
 * severity word, then newest.
 *
 * The engine's priority tier leads because it is the judgement that folds
 * severity together with how far the evidence can be trusted — severity alone
 * puts a severe finding nothing has checked above a smaller one the warehouse
 * confirmed, and the tier routes exactly that case to "Investigate" instead.
 * Documents from before the scorer carry no tier and fall through to the word
 * they do have, after everything the engine ranked.
 *
 * The tie-break used to be the affected count. It is gone for the reason the
 * dashboard dropped it from every list and sort picker: an integer the
 * analysis model writes about its own finding, with no population denominator
 * anywhere in a run to turn it into a share, so it ordered nothing. Still
 * stored and still served — Ask can answer the question when someone asks it.
 */
/**
 * Insights in the reader's own topics first (the areas their profile marks as
 * theirs), each part by ranking. Only the order changes: nothing is left out.
 */
export function yoursFirst(
  insights: BusinessFinding[],
  mine: Set<string>,
  sort: (a: BusinessFinding, b: BusinessFinding) => number = byRanking,
): BusinessFinding[] {
  const ranked = [...insights].sort(sort);
  if (mine.size === 0) return ranked;
  const own = (f: BusinessFinding) => Boolean(f.analysisArea && mine.has(f.analysisArea));
  return [...ranked.filter(own), ...ranked.filter((f) => !own(f))];
}

/**
 * The "for you" order (#579): the latest learning session's findings in the
 * order a fast model put them for this person from their profile ([order], ids),
 * then everything else as [yoursFirst] has it. Without an order, [yoursFirst].
 * Only the order changes: nothing is left out.
 */
export function forYou(
  findings: BusinessFinding[],
  order: string[] | null | undefined,
  mine: Set<string>,
  sort: (a: BusinessFinding, b: BusinessFinding) => number = byRanking,
): BusinessFinding[] {
  const rest = yoursFirst(findings, mine, sort);
  if (!order || order.length === 0) return rest;
  const at = new Map(order.map((id, i) => [id, i]));
  const picked = findings.filter((f) => at.has(f.id)).sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0));
  return [...picked, ...rest.filter((f) => !at.has(f.id))];
}

export function byRanking(a: BusinessFinding, b: BusinessFinding): number {
  const tier = priorityTierRank(a.scoring) - priorityTierRank(b.scoring);
  if (tier !== 0) return tier;
  const rank = severityRank(a.severity) - severityRank(b.severity);
  if (rank !== 0) return rank;
  return byNewest(a, b);
}

/**
 * Top priority first — the engine's tier where it graded one, and the
 * document's own `priority` number otherwise.
 *
 * A recommendation carries both, and they are different things: the tier is
 * derived from the severity it inherits and its own verdict, while `priority`
 * is the analysis model's ordering of its own output. The card shows the
 * tier, so the list has to sort by it — a legacy priority-1 appearing above a
 * scored "Investigate" is a list whose order contradicts its own rows.
 *
 * A document with neither sorts last, not first.
 */
export function byPriority(a: BusinessFinding, b: BusinessFinding): number {
  const tier = priorityTierRank(a.scoring) - priorityTierRank(b.scoring);
  if (tier !== 0) return tier;
  return (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER);
}

/** Newest first, for a list with nothing better to order by. */
export function byNewest(a: BusinessFinding, b: BusinessFinding): number {
  return new Date(b.observedAt ?? 0).getTime() - new Date(a.observedAt ?? 0).getTime();
}

/**
 * What the evidence check said, in the words the lists group by. A check
 * that never ran, or could not reach a verdict, is "Not checked".
 */
export type EvidenceWord = 'Supported' | 'Partial evidence' | 'Not checked' | 'Rejected';

export function evidenceWord(finding: BusinessFinding): EvidenceWord {
  const v = finding.validation as { combined?: string; status?: string } | undefined;
  switch (v?.combined || v?.status) {
    case 'confirmed':
    case 'supported':
      return 'Supported';
    case 'partial':
    case 'adjusted':
      return 'Partial evidence';
    case 'rejected':
      return 'Rejected';
    default:
      return 'Not checked';
  }
}

const EVIDENCE_RANK: Record<EvidenceWord, number> = {
  Supported: 0,
  'Partial evidence': 1,
  'Not checked': 2,
  Rejected: 3,
};

/** One group of the reading order: a priority and what the evidence said. */
export interface ReadingGroup {
  key: string;
  /** "Act now · Supported". */
  label: string;
  findings: BusinessFinding[];
}

/**
 * The order people read findings in (Can, 21 Dec 2026: "people will read it,
 * not machines"): grouped by priority and then by how well the evidence held
 * up — "Act now · Supported" first, so a manager starts with the strongest
 * evidence even when nearly everything is urgent — and anything the check
 * rejected last, whatever its priority, so a disputed claim never leads the
 * queue.
 *
 * Inside a group: the reader's own picks from the latest learning session in
 * the order given ([order], the "for you" order), then their own topics
 * ([mine]), then by priority score; a tie keeps the input's order, so pass
 * the findings already ranked (byRanking / byPriority). Without [order]
 * and [mine] it is the same order for everyone ("By priority"). Each finding
 * appears once; nothing is left out.
 */
export function readingGroups(
  findings: BusinessFinding[],
  order?: string[] | null,
  mine: Set<string> = new Set(),
): ReadingGroup[] {
  const picked = new Map((order ?? []).map((id, i) => [id, i]));
  const own = (f: BusinessFinding) => Boolean(f.analysisArea && mine.has(f.analysisArea));
  const score = (f: BusinessFinding) => f.scoring?.priority_score ?? -Infinity;
  const within = (a: BusinessFinding, b: BusinessFinding) => {
    const pa = picked.get(a.id);
    const pb = picked.get(b.id);
    if (pa !== undefined || pb !== undefined) return (pa ?? Infinity) - (pb ?? Infinity);
    if (own(a) !== own(b)) return own(a) ? -1 : 1;
    const sa = score(a);
    const sb = score(b);
    if (sa !== sb) return sb - sa;
    // A tie keeps the order it came in (the sort is stable): callers pass
    // the list already ranked, severity then newest.
    return 0;
  };
  const groups = new Map<string, { tierRank: number; evidence: EvidenceWord; label: string; findings: BusinessFinding[] }>();
  for (const f of findings) {
    const evidence = evidenceWord(f);
    const tier = priorityChip(f.scoring)?.value ?? 'Not ranked';
    const tierRank = priorityTierRank(f.scoring);
    const key = `${tierRank}:${evidence}`;
    const g = groups.get(key) ?? { tierRank, evidence, label: `${tier} · ${evidence}`, findings: [] };
    g.findings.push(f);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => {
      const rejected = Number(a.evidence === 'Rejected') - Number(b.evidence === 'Rejected');
      if (rejected !== 0) return rejected;
      if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
      return EVIDENCE_RANK[a.evidence] - EVIDENCE_RANK[b.evidence];
    })
    .map(([key, g]) => ({ key, label: g.label, findings: g.findings.sort(within) }));
}

/** The reading order as one sequence: what Previous and Next walk. */
export function readingOrder(
  findings: BusinessFinding[],
  order?: string[] | null,
  mine?: Set<string>,
): BusinessFinding[] {
  return readingGroups(findings, order, mine).flatMap((g) => g.findings);
}
