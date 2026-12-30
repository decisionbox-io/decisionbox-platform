// Enterprise API client for insight scoring.
//
//   GET  /api/v1/projects/{id}/insight-scoring           the weight table, resolved
//   PUT  /api/v1/projects/{id}/insight-scoring           replace the project's weights
//   POST /api/v1/projects/{id}/insight-scoring/preview   re-weigh the last run, writing nothing

'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';

export type CategoryWeights = Record<string, number>;

/**
 * The weight stored for a category, or undefined. An own-property read, so a
 * legal category id such as `constructor` cannot pick up an inherited member.
 */
export function weightOf(weights: CategoryWeights, id: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(weights, id) ? weights[id] : undefined;
}

export interface ScoringCategory {
  id: string;
  // The pack's label; absent for an id the pack does not declare.
  label?: string;
  pack_weight?: number;
  global?: boolean;
  /**
   * True where the project's pack DECLARES this category, whether or not it
   * gives it a usable weight. Not the same question as `pack_weight` being
   * present: a taxonomy entry with an omitted or out-of-range weight is
   * declared and arrives unweighted, and clearing a project weight leaves it
   * in the table rather than removing the row.
   */
  in_pack?: boolean;
}

export interface InsightScoringView {
  categories: ScoringCategory[];
  project: { category_weights: CategoryWeights };
  // What the project's next run will pin, resolved by the server: never
  // re-derived here, so the page cannot apply the precedence differently.
  effective_weights: CategoryWeights;
  // The project's own weights without the pack's — what wins over any pack's
  // declared weight.
  override_weights: CategoryWeights;
}

export interface MovedInsight {
  id: string;
  name: string;
  analysis_area: string;
  tier_before: string;
  tier_after: string;
  severity_before: string;
  severity_after: string;
  weight_before: number;
  weight_after: number;
}

export interface ScoringPreview {
  run: { run_id?: string; discovery_id: string; discovery_date: string } | null;
  insights: number;
  not_scored: number;
  other_engine: number;
  tiers_before: Record<string, number>;
  tiers_after: Record<string, number>;
  moved_up: MovedInsight[];
  moved_down: MovedInsight[];
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(path, { ...options, headers: { ...headers, ...(options?.headers as Record<string, string>) } });
  } catch (err) {
    throw new Error(`Cannot connect to DecisionBox API. Original error: ${(err as Error).message}`);
  }
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return (json.data ?? json) as T;
}

export const insightScoringApi = {
  get: (projectId: string) =>
    request<InsightScoringView>(`/api/v1/projects/${projectId}/insight-scoring`),

  // Replaces the project's table whole: an id left out is cleared.
  saveProject: (projectId: string, weights: CategoryWeights) =>
    request<InsightScoringView>(`/api/v1/projects/${projectId}/insight-scoring`, {
      method: 'PUT',
      body: JSON.stringify({ category_weights: weights }),
    }),

  preview: (projectId: string, weights: CategoryWeights) =>
    request<ScoringPreview>(`/api/v1/projects/${projectId}/insight-scoring/preview`, {
      method: 'POST',
      body: JSON.stringify({ category_weights: weights }),
    }),
};

/**
 * The category weights that win over a pack's declared weight for this
 * project, as the server resolves them. Pages that label a pack's categories
 * with "the weight the scorer will apply" read this rather than deriving it.
 *
 * With insight scoring unavailable the route is not mounted, so the project
 * document is read directly instead — the same answer by a different path.
 * Undefined while loading; NULL when the read failed, which is not the same as
 * "nothing applies": a screen labelling categories then says the numbers are
 * the pack's own rather than presenting them as what the scorer will use.
 *
 * `refreshKey` re-reads when it changes, for a screen that should show the
 * weights as they stand at a later moment than when it mounted. Every read
 * starts by dropping the previous answer, so a read that fails leaves the
 * labels on the pack's weights rather than on overrides that may have changed.
 */
export function useCategoryWeightOverrides(projectId: string | undefined, refreshKey?: unknown): CategoryWeights | null | undefined {
  const { enabled, loading } = useFeatureEnabled('insight-scoring');
  // Each answer is kept with the read it answers. One for an earlier read --
  // another project, the feature's other state, an earlier refreshKey -- is
  // never returned: until the current read settles the hook says undefined.
  const key = `${projectId}|${enabled}|${String(refreshKey)}`;
  const [answer, setAnswer] = useState<{ key: string; weights: CategoryWeights | null } | undefined>();

  useEffect(() => {
    if (!projectId || loading) return;
    let cancelled = false;
    const read = enabled
      ? insightScoringApi.get(projectId).then((v) => v.override_weights)
      : api.getProject(projectId).then((p) => p.category_weights);
    read
      // A prototype-less copy: the consumers index it by category id, and a
      // legal id such as `constructor` must not read an inherited member.
      .then((w) => { if (!cancelled) setAnswer({ key, weights: Object.assign(Object.create(null), w ?? {}) }); })
      .catch(() => { if (!cancelled) setAnswer({ key, weights: null }); });
    return () => { cancelled = true; };
  }, [projectId, enabled, loading, key]);

  return answer?.key === key ? answer.weights : undefined;
}
