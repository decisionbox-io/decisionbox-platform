// The person's Feed, as the API serves it (bots/feed): typed cards a page at
// a time, already in reading order. The server decides what is in it and in
// what order; a client draws the card types it knows and skips the others.

import type { BotUpdate, CardAuthor } from '@/lib/bots-api';
import type { InsightDoc, RecommendationDoc } from '@/lib/business/finding';

export interface FeedSummary {
  discovery_id: string;
  version: number;
  generated_at: string;
  issue: { title?: string; date_label?: string };
  /** The summary's own words: its headline, deck and opening paragraph. */
  lead: { headline: string; headline_accent?: string; deck?: string; article?: { text: string; lede?: boolean }[] };
}

export type FeedCard =
  | { id: string; type: 'message'; message: { update: BotUpdate; bot?: CardAuthor } }
  | { id: string; type: 'finding'; finding: { kind: 'insight'; insight: InsightDoc; read: boolean } | { kind: 'recommendation'; recommendation: RecommendationDoc; read: boolean } }
  | { id: string; type: 'summary'; summary: FeedSummary }
  | { id: string; type: 'questions'; questions: { questions: string[] } };

export interface FeedPage {
  items: FeedCard[];
  next_cursor?: string;
}

/** The card types this client draws. */
export const KNOWN_CARDS = new Set(['message', 'finding', 'summary', 'questions']);

export const feedApi = {
  /** A page of the Feed: the first without a cursor, the next with the last page's. */
  page: async (projectId: string, cursor?: string): Promise<FeedPage> => {
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const res = await fetch(`/api/v1/bots/projects/${encodeURIComponent(projectId)}/feed${q}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error((body && (body.error as string)) || `Could not load the feed (${res.status})`);
    }
    const page = (await res.json()) as FeedPage;
    return { items: (page.items ?? []).filter((c) => KNOWN_CARDS.has(c.type)), next_cursor: page.next_cursor };
  },
};
