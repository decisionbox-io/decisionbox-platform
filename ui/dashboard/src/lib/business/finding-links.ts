// Where a link to a finding goes, in each of the two views (#519).
//
// Components the business view REUSES rather than copies — the Ask panel's
// citations, the executive summary's — build links to findings. In the full
// view those are the dashboard's /projects/{id}/discoveries/{runId}/... routes;
// inside the business view they have to stay inside it, or a citation would
// bounce the reader out of the view they are reading in.
//
// So those components take a `linkBase` and ask here. In the full view they
// keep their own route literals exactly as they are — which is what the
// overlay-drift guard reads, and also means the full view provably does not
// change — and this module answers only for the business base.

import { businessRoutes } from '@/lib/business/routes';

export type LinkBase = 'full' | 'business';

export interface FindingRef {
  type: 'insight' | 'recommendation' | 'source_chunk' | string;
  id: string;
}

/**
 * The business view's own address for a cited finding.
 *
 * A knowledge-source chunk has no finding to open and no business screen of
 * its own — the business view does not serve knowledge sources — so a citation
 * of one stays where the reader is rather than leading to a page that would
 * explain it needs the full view. Returning null says "do not make this a
 * link"; the caller renders the source's text instead.
 */
/** The business view's own document library. */
export function businessReportsHref(): string {
  return businessRoutes.reports;
}

/**
 * A finding's address in the business view, naming the project it belongs
 * to where the caller knows it.
 *
 * The project is a cookie every tab shares, and a finding is resolved by
 * id inside ONE project — so a link that does not say which project it
 * means can be reloaded, or opened by a colleague, against another one
 * and reported missing. The callers that have no project to hand (a
 * citation inside a shared renderer) omit it and keep the old behaviour.
 */
export function businessFindingHref(ref: FindingRef, projectId?: string): string | null {
  if (ref.type === 'insight') return businessRoutes.insight(ref.id, projectId);
  if (ref.type === 'recommendation') return businessRoutes.recommendation(ref.id, projectId);
  return null;
}
