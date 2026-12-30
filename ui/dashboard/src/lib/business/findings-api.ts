// Reading insights and recommendations for the business view (#519).
//
// Both are plain viewer reads on the community API, and both list endpoints
// return the FULL documents — including the validation block with its claims
// and evidence — so a detail screen opened from a list needs no second
// request. The per-id reads exist for a direct link, where there is no list to
// have come from.
//
// Addressed by the finding's own id, as the mobile client addresses them, not
// through the full view's /discoveries/{runId}/... shape: a business reader
// arrives from a tile or a search hit, which name the finding and not the run.

import { api } from '@/lib/api';
import {
  insightToFinding,
  recommendationToFinding,
  type BusinessFinding,
  type FindingKind,
  type InsightDoc,
  type RecommendationDoc,
} from '@/lib/business/finding';

/**
 * The server's own default page size. Stated here so the client's paging
 * arithmetic is honest rather than inferred.
 */
export const FINDINGS_PAGE_SIZE = 50;

export interface FindingsPage {
  findings: BusinessFinding[];
  /**
   * Rows on the wire, which is what says whether there is more: a page shorter
   * than the limit is the last one. Counted separately from the findings
   * parsed out of them so neither figure can be mistaken for the other.
   */
  rowsReturned: number;
  /** Rows that carried no usable id, so could not be addressed or opened. */
  unreadable: number;
}

function toPage<T extends { id?: string }>(
  rows: unknown,
  convert: (row: T) => BusinessFinding,
): FindingsPage {
  // An absent list is a legitimate "none": the envelope carries no `data` for
  // an empty result on some paths.
  if (rows === null || rows === undefined) {
    return { findings: [], rowsReturned: 0, unreadable: 0 };
  }
  if (!Array.isArray(rows)) {
    // Anything else with a 200 is a broken answer, and it must not be able to
    // pass for the end of the list — that would present what is already
    // loaded as the whole project. An error leaves it retryable.
    throw new Error('The server returned an unexpected response.');
  }
  const findings: BusinessFinding[] = [];
  let unreadable = 0;
  for (const row of rows as T[]) {
    // Skip a row that cannot be addressed rather than failing the page: one
    // malformed document should not empty a list the reader needs.
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) {
      unreadable += 1;
      continue;
    }
    findings.push(convert(row));
  }
  return { findings, rowsReturned: rows.length, unreadable };
}

/** One page of findings, newest first (the server orders by `created_at`). */
export async function fetchFindingsPage(
  projectId: string,
  kind: FindingKind,
  offset = 0,
  limit = FINDINGS_PAGE_SIZE,
): Promise<FindingsPage> {
  if (kind === 'insight') {
    const rows = await api.listStandaloneInsights(projectId, limit, offset);
    return toPage<InsightDoc>(rows, insightToFinding);
  }
  const rows = await api.listStandaloneRecommendations(projectId, limit, offset);
  return toPage<RecommendationDoc>(rows, recommendationToFinding);
}

/** One finding, for a direct link. */
export async function fetchFinding(
  projectId: string,
  kind: FindingKind,
  findingId: string,
): Promise<BusinessFinding> {
  if (kind === 'insight') {
    const doc = (await api.getStandaloneInsight(projectId, findingId)) as InsightDoc;
    return insightToFinding(doc);
  }
  const doc = (await api.getStandaloneRecommendation(projectId, findingId)) as RecommendationDoc;
  return recommendationToFinding(doc);
}

/** The server's message where it has one, so a failure says what happened. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong reading this project.';
}
