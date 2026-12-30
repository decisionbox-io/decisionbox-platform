// Where a person is in the product, for usage analytics (#539): which project,
// which area, and — for an executive summary — which one. Pure: the tracker
// passes in the path, the query string, the business view's project for this
// tab and the summary on screen, so this maps the same way in tests.
//
// The full view carries the project in the path (/projects/{id}/…). The
// business view (/b/…) does not: its project is ambient — this tab's, else
// `?p=` on a shared link, else the active-project cookie.
//
// The summary never comes from the path: only a summary actually on screen
// (see usage-summary.ts) is one the person can be reading.

import type { UsageArea } from '@/lib/usage-api';

export interface UsageLocation {
  projectId: string;
  area: UsageArea;
  refId: string;
}

// Ids the API accepts in a heartbeat; anything else is dropped rather than sent.
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function id(value: string | null | undefined): string {
  return value && ID.test(value) ? value : '';
}

const FULL_AREAS: Record<string, UsageArea> = {
  ask: 'ask',
  insights: 'insights',
  recommendations: 'recommendations',
  'exec-summaries': 'summary',
  reports: 'reports',
};

const BUSINESS_AREAS: Record<string, UsageArea> = {
  threads: 'ask',
  insights: 'insights',
  recommendations: 'recommendations',
  summaries: 'summary',
  reports: 'reports',
};

export interface BusinessProject {
  /** The project this tab is showing, once the business view has resolved it. */
  tab: string | null;
  /** The remembered project (a cookie shared by every tab). */
  cookie: string | null;
}

export function usageLocation(
  pathname: string,
  search: URLSearchParams,
  business: BusinessProject,
  shownSummaryId: string | null,
  askPanelProjectId: string | null = null,
): UsageLocation {
  // The Ask side panel, while open, is where the person is — whatever page it
  // covers, and in its own project.
  if (id(askPanelProjectId)) {
    return { projectId: id(askPanelProjectId), area: 'ask', refId: '' };
  }
  const parts = pathname.split('/').filter(Boolean);

  if (parts[0] === 'projects' && parts[1] && parts[1] !== 'new') {
    const projectId = id(parts[1]);
    // Under a run: its executive summary, and one insight or recommendation
    // (/projects/{id}/discoveries/{runId}/insights/{insightId}).
    if (parts[2] === 'discoveries' && parts[4] === 'executive-summary') {
      return { projectId, area: 'summary', refId: id(shownSummaryId) };
    }
    if (parts[2] === 'discoveries' && (parts[4] === 'insights' || parts[4] === 'recommendations')) {
      return { projectId, area: parts[4], refId: '' };
    }
    return { projectId, area: FULL_AREAS[parts[2] ?? ''] ?? 'other', refId: '' };
  }

  if (parts[0] === 'b') {
    const projectId = id(business.tab) || id(search.get('p')) || id(business.cookie);
    const area = BUSINESS_AREAS[parts[1] ?? ''] ?? 'other';
    // /b/summaries and /b/summaries/{id} both show one summary.
    const refId = area === 'summary' ? id(shownSummaryId) : '';
    return { projectId, area, refId };
  }

  return { projectId: '', area: 'other', refId: '' };
}

/** Two locations are the same place for the purpose of attributing time. */
export function sameLocation(a: UsageLocation, b: UsageLocation): boolean {
  return a.projectId === b.projectId && a.area === b.area && a.refId === b.refId;
}
