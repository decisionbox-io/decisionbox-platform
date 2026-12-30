// Usage analytics API client (#539). Mirrors the enterprise handler mounted at
// /api/v1/usage: the heartbeat every signed-in person's browser sends, and the
// admin-only reads behind the Usage page. Lives in the enterprise overlay — the
// feature is enterprise-only. The handler returns bare objects, not the {data}
// envelope.

import type { AskSessionSource } from '@/lib/api';
import type { ToolEvent } from '@/lib/ask-api';

export type UsageArea = 'ask' | 'insights' | 'recommendations' | 'summary' | 'reports' | 'other';
export type UsageBucket = 'day' | 'week';

export interface UsageTotals {
  active_people: number;
  questions: number;
  charts: number;
  reports: number;
  summaries_opened: number;
  summaries_read: number;
  seconds_active: number;
}

export interface UsagePoint {
  start: string;
  active_people: number;
  questions: number;
  charts: number;
  reports: number;
  seconds_active: number;
}

export interface UsageOverview {
  totals: UsageTotals;
  previous: UsageTotals;
  series: UsagePoint[];
  tracking_since?: string;
}

export interface UsagePerson {
  sub: string;
  email: string;
  last_active_at?: string;
  seconds_active: number;
  questions: number;
  charts: number;
  reports: number;
  summaries_opened: number;
  summaries_read: number;
  first_seen_at?: string;
  known: boolean;
}

export interface UsageQuestion {
  session_id: string;
  message_index: number;
  question: string;
  project_id: string;
  project_name: string;
  asked_at: string;
  charts: number;
}

export interface UsageReport {
  id: string;
  title: string;
  format: string;
  project_id: string;
  project_name: string;
  session_id?: string;
  versions: number;
  created_at: string;
}

export interface UsageSummaryReading {
  discovery_id: string;
  project_id: string;
  project_name: string;
  title: string;
  version?: number;
  first_opened_at: string;
  seconds: number;
  read: boolean;
  summary_found: boolean;
}

export interface UsagePersonDetail {
  person: UsagePerson;
  questions: UsageQuestion[];
  questions_total: number;
  reports: UsageReport[];
  summaries: UsageSummaryReading[];
  time_by_area: { area: UsageArea; seconds: number }[];
}

export interface UsageSummaryReader {
  sub: string;
  email: string;
  seconds: number;
  read: boolean;
}

export interface UsageSummaryRow {
  discovery_id: string;
  project_id: string;
  project_name: string;
  title: string;
  version?: number;
  generated_at?: string;
  opened: number;
  read: number;
  average_reading_seconds: number;
  readers: UsageSummaryReader[];
  summary_found: boolean;
}

export interface UsageConversationMessage {
  question: string;
  answer: string;
  sources: AskSessionSource[];
  tool_events?: ToolEvent[];
  model: string;
  created_at: string;
}

export interface UsageConversation {
  conversation: {
    id: string;
    project_id: string;
    user_id: string;
    title: string;
    messages: UsageConversationMessage[];
    created_at: string;
    updated_at: string;
  };
  person: UsagePerson;
  project_name: string;
}

export interface UsageQuery {
  from: Date;
  to: Date;
  tz: string;
  bucket: UsageBucket;
  projectId?: string;
}

export interface HeartbeatBody {
  project_id: string;
  area: UsageArea;
  ref_id: string;
  seconds: number;
}

export interface HeartbeatConfig {
  heartbeat_seconds: number;
  idle_seconds: number;
  summary_read_seconds: number;
}

/** An HTTP failure, carrying the status so callers can tell "no access" from "broken". */
export class UsageApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'UsageApiError';
  }
}

const BASE = '/api/v1/usage';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // fall through to the status check
  }
  if (!res.ok) {
    const msg = (json as { error?: string } | null)?.error;
    throw new UsageApiError(msg || `request failed: ${res.status}`, res.status);
  }
  return json as T;
}

export function rangeParams(q: UsageQuery, extra?: Record<string, string>): string {
  const p = new URLSearchParams({
    from: q.from.toISOString(),
    to: q.to.toISOString(),
    tz: q.tz,
    bucket: q.bucket,
  });
  if (q.projectId) p.set('project_id', q.projectId);
  for (const [k, v] of Object.entries(extra ?? {})) p.set(k, v);
  return p.toString();
}

export const usageApi = {
  overview: (q: UsageQuery) => request<UsageOverview>(`${BASE}/overview?${rangeParams(q)}`),

  people: (q: UsageQuery) =>
    request<{ people: UsagePerson[] }>(`${BASE}/people?${rangeParams(q)}`).then((r) => r.people),

  person: (q: UsageQuery, sub: string, limit: number, skip: number) =>
    request<UsagePersonDetail>(
      `${BASE}/person?${rangeParams(q, { sub, limit: String(limit), skip: String(skip) })}`,
    ),

  summaries: (q: UsageQuery) =>
    request<{ summaries: UsageSummaryRow[] }>(`${BASE}/summaries?${rangeParams(q)}`).then((r) => r.summaries),

  /** Every project the caller can filter by, by name. */
  projects: () =>
    request<{ projects: { id: string; name: string }[] }>(`${BASE}/projects`).then((r) => r.projects),

  conversation: (sessionId: string) =>
    request<UsageConversation>(`${BASE}/conversations/${encodeURIComponent(sessionId)}`),

  /**
   * Reports active time. `keepalive` lets the last one leave while the page is
   * unloading.
   */
  heartbeat: (body: HeartbeatBody, keepalive = false) =>
    request<HeartbeatConfig>(`${BASE}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify(body),
      keepalive,
    }),
};
