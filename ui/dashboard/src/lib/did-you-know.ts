// "Did you know …" under a pending answer: when it is asked for, how fast it
// turns over, and where a line leads. The mobile app keeps the same timings;
// keep the two in step.
//
// Pure, so the rules are tested apart from the component that shows them
// (`components/ask/DidYouKnow.tsx`).

import type { DidYouKnowItem } from '@/lib/ask-assist-api';
import { businessFindingHref } from '@/lib/business/finding-links';

/** How long an answer has been pending before the lines are asked for: a
 *  quick answer never makes the call. */
export const DID_YOU_KNOW_AFTER_MS = 5000;
/** How often the line turns over, and how often with reduced motion. */
export const DID_YOU_KNOW_ROTATE_MS = 8000;
export const DID_YOU_KNOW_ROTATE_MS_REDUCED = 12_000;

/** Which view a line opens its finding in. */
export type DidYouKnowView = 'business' | 'full';

/**
 * Where a line leads: its finding's page in the view it was shown in.
 *
 * The business view opens a finding by id, naming the project (a cookie
 * every tab shares). The full view's finding page is addressed by its
 * discovery as well; without one — a server that does not send it — the
 * line opens the project's list of that kind instead.
 */
export function didYouKnowHref(item: DidYouKnowItem, view: DidYouKnowView, projectId: string): string {
  if (view === 'business') {
    return businessFindingHref({ type: item.finding_kind, id: item.finding_id }, projectId) ?? '';
  }
  const kind = item.finding_kind === 'insight' ? 'insights' : 'recommendations';
  const project = encodeURIComponent(projectId);
  if (!item.discovery_id) return `/projects/${project}/${kind}`;
  return `/projects/${project}/discoveries/${encodeURIComponent(item.discovery_id)}/${kind}/${encodeURIComponent(item.finding_id)}`;
}
