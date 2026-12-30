// Enterprise API client for the agentic-Ask flow:
//   - POST /api/v1/projects/{id}/ask                    (override)
//   - POST /api/v1/projects/{id}/proposals/{pid}/apply  (member+)
//   - POST /api/v1/projects/{id}/proposals/{pid}/reject (member+)
//
// Mirrors the request/response shape of the community ask flow plus the
// Phase 2 additions: ToolEvents transcript, proposal IDs returned with
// the assistant message, proposal apply/reject endpoints.

import type { AskSessionSource } from '@/lib/api';

const API_BASE = '';

export type ProposalStatus = 'pending' | 'applied' | 'rejected';

export interface ToolEvent {
  round: number;
  name: string;
  args?: Record<string, unknown>;
  output?: unknown;
  error?: string;
  proposal_id?: string;
  latency_ms?: number;
}

export interface Proposal {
  id: string;
  project_id: string;
  session_id: string;
  created_by: string;
  type: string;
  title: string;
  description?: string;
  payload: Record<string, unknown>;
  status: ProposalStatus;
  applied_at?: string;
  rejected_at?: string;
  applied_result_id?: string;
  applied_by?: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface AskRequest {
  question: string;
  session_id?: string;
}

export interface AskResponse {
  answer: string;
  session_id: string;
  model: string;
  tool_events?: ToolEvent[];
  proposal_ids?: string[];
}

// StartTurnResponse is the 202 body the /ask override returns when a turn
// runs in the background — a data-query turn on ask-serve, or a Playbook turn
// in the API — and progress is read from the durable turn log by cursor.
export interface StartTurnResponse {
  session_id: string;
  turn_id: string;
  status: string;
  poll_interval_ms: number;
}

// isDataQueryStart detects the 202 data-query shape returned through the
// shared /ask route (a classic RAG response carries an `answer`, never a
// `turn_id` + status="running").
export function isDataQueryStart(resp: unknown): resp is StartTurnResponse {
  const r = resp as Partial<StartTurnResponse> | null;
  return !!r && typeof r.turn_id === 'string' && r.turn_id.length > 0 && r.status === 'running';
}

// TurnEventsResponse is one cursor poll of the turn log: only events newer
// than the `since` cursor, the current status, and (when terminal) the final
// answer + disposition.
export interface TurnEventsResponse {
  status: string;
  terminal: boolean;
  next_cursor: string;
  events: ToolEvent[];
  answer?: string;
  disposition?: string;
  error?: string;
  // sources are what a terminal turn's answer cites — insights, knowledge
  // passages, outside web pages — delivered with the answer.
  sources?: AskSessionSource[];
  // proposals carries any ask_proposals rows referenced by this page's events
  // (a save_note tool sets ToolEvent.proposal_id). Rendered as approve/discard
  // cards under the assistant message, same as the classic path.
  proposals?: Proposal[];
}

// QuerySummary is the bounded, summary-only payload carried in a query_data
// tool event's `output` — never the full result set.
export interface QuerySummary {
  // step is the per-turn query id (e.g. "q2") a chart references as its source.
  step?: string;
  sql: string;
  purpose?: string;
  row_count: number;
  truncated: boolean;
  columns: string[];
  preview: Record<string, unknown>[];
  note?: string;
  fixed?: boolean;
  execution_time_ms?: number;
}

// The tool name whose `output` carries a ChartSpec.
export const RENDER_CHART = 'render_chart';

// ChartSpec mirrors the Go charts.ChartSpec (libs/go-common/charts) — the
// renderer-agnostic chart artifact carried in a render_chart tool event's
// `output`. Its data is an exact projection of the query preview named by
// source_step_id (hard-grounded server-side; never invented).
export type ChartType = 'bar' | 'line' | 'area' | 'pie' | 'scatter' | 'kpi';

// NumberFormat is a presentation-only hint (never affects grounding):
// 'currency' prefixes the unit's symbol, 'percent' appends %, else plain number.
export type NumberFormat = 'number' | 'currency' | 'percent';

export interface ChartAxis {
  field: string;
  label?: string;
  type?: 'category' | 'time' | 'number';
  unit?: string;
  format?: NumberFormat;
}

export interface ChartSeries {
  field: string;
  label?: string;
  unit?: string;
  format?: NumberFormat;
}

export interface ChartKPI {
  value: number;
  unit?: string;
  format?: NumberFormat;
  delta?: number;
  value_field: string;
  delta_field?: string;
}

export interface ChartSpec {
  type: ChartType;
  title?: string;
  caption?: string;
  x?: ChartAxis;
  y?: ChartSeries[];
  series_by?: string;
  stacked?: boolean;
  data?: Record<string, unknown>[];
  source_step_id: string;
  kpi?: ChartKPI;
}

// chartEventsOf returns the ChartSpecs from a message's render_chart tool
// events, in order, skipping any errored (rejected) chart events.
export function chartEventsOf(events: ToolEvent[] | undefined): ChartSpec[] {
  if (!events) return [];
  const out: ChartSpec[] = [];
  for (const ev of events) {
    if (ev.name === RENDER_CHART && !ev.error && ev.output && typeof ev.output === 'object') {
      out.push(ev.output as ChartSpec);
    }
  }
  return out;
}

// AskToolingNotAvailableError is thrown by ask() when the project's LLM
// provider does not support tool use (the API returns 409 with a body
// shaped { error: "tooling_not_available", ... }). Callers (the Ask page)
// catch it explicitly and render the blocking banner.
export class AskToolingNotAvailableError extends Error {
  provider: string;
  constructor(message: string, provider: string) {
    super(message);
    this.name = 'AskToolingNotAvailableError';
    this.provider = provider;
  }
}

/**
 * The server's refusal, with the status still on it.
 *
 * A plain `new Error('API error: 404')` loses the one fact a caller needs
 * to tell "you may not have this" from "that did not get through" — and
 * the message is the server's own text whenever it sends one, so there is
 * nothing to parse either. Resume reads this to decide whether a
 * remembered turn is dropped or retried: a cached question rendered on a
 * refusal is one reader's words on another reader's screen.
 */
function apiError(message: string, status: number, code?: unknown): Error {
  // The server's machine-readable reason, when it sends one (a used-up seat
  // allowance is `seat_limit_reached`): what the caller branches on.
  return Object.assign(new Error(message), { status, ...(typeof code === 'string' && code ? { code } : {}) });
}


async function postJSON<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(
      `Cannot connect to DecisionBox API. Make sure the API is running. Original error: ${(err as Error).message}`,
    );
  }

  const json = await res.json().catch(() => ({}));
  if (res.status === 409 && json?.error === 'tooling_not_available') {
    throw new AskToolingNotAvailableError(json.message ?? 'Tooling is not available', json.provider ?? '');
  }
  if (!res.ok) {
    throw apiError(json?.error || `API error: ${res.status}`, res.status, json?.code);
  }
  return (json.data ?? json) as T;
}

async function getJSON<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`);
  } catch (err) {
    throw new Error(
      `Cannot connect to DecisionBox API. Make sure the API is running. Original error: ${(err as Error).message}`,
    );
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw apiError(json?.error || `API error: ${res.status}`, res.status, json?.code);
  }
  return (json.data ?? json) as T;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface PollHandlers {
  // onEvents is invoked with each batch of newly-arrived events, in order.
  onEvents?: (events: ToolEvent[]) => void;
  // onProposals is invoked with any proposals referenced by a poll page's
  // events (e.g. a save_note proposal), so the caller can render approve/discard
  // cards as they arrive.
  onProposals?: (proposals: Proposal[]) => void;
  // intervalMs is the poll cadence (defaults to 2s; the server suggests one
  // in the start-turn response).
  intervalMs?: number;
  // since resumes a poll from a prior cursor (e.g. after a page reload).
  since?: string;
  // signal cancels the poll.
  signal?: AbortSignal;
}

// maxConsecutivePollErrors bounds how many back-to-back transient read failures
// (network blip, proxy 502, API restart) pollTurn tolerates before giving up.
// The turn keeps running server-side, so giving up only stops *this* poll — a
// caller can reattach later. At the default 2s cadence this is ~1 minute.
const maxConsecutivePollErrors = 30;

// pollTurn cursor-polls the durable turn log until the turn reaches a terminal
// status, surfacing each new event batch via onEvents, and resolves with the
// final poll (carrying the answer/disposition). Mirrors the discovery
// run-step polling pattern — disconnect-safe because progress is durable.
// Transient read failures are retried (the turn is durable); only an abort or
// sustained failure stops it.
export async function pollTurn(
  projectId: string,
  turnId: string,
  handlers: PollHandlers = {},
): Promise<TurnEventsResponse> {
  let since = handlers.since ?? '';
  const interval = handlers.intervalMs && handlers.intervalMs > 0 ? handlers.intervalMs : 2000;
  let consecutiveErrors = 0;
  for (;;) {
    if (handlers.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    let resp: TurnEventsResponse;
    try {
      resp = await askApi.getTurn(projectId, turnId, since);
      consecutiveErrors = 0;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // Transient — the durable turn is unaffected. Back off and retry until a
      // sustained outage exhausts the budget.
      if (++consecutiveErrors > maxConsecutivePollErrors) throw err;
      await sleep(interval, handlers.signal);
      continue;
    }
    if (resp.events && resp.events.length > 0) {
      since = resp.next_cursor || since;
      handlers.onEvents?.(resp.events);
    }
    if (resp.proposals && resp.proposals.length > 0) {
      handlers.onProposals?.(resp.proposals);
    }
    if (resp.terminal) return resp;
    await sleep(interval, handlers.signal);
  }
}

export const askApi = {
  // ask runs the agentic Ask flow. The handler may produce proposal
  // cards alongside the final answer; the IDs come back in
  // proposal_ids, the full transcript in tool_events.
  ask: (projectId: string, body: AskRequest) =>
    postJSON<AskResponse>(`/api/v1/projects/${projectId}/ask`, body),

  // applyProposal commits the change. Returns the updated proposal
  // (status=applied, applied_at set, applied_result_id pointing at the
  // newly-created resource). Throws on 410 Gone (already applied or
  // rejected).
  applyProposal: (projectId: string, proposalId: string) =>
    postJSON<Proposal>(`/api/v1/projects/${projectId}/proposals/${proposalId}/apply`, {}),

  // rejectProposal discards the proposal. Returns status=rejected.
  // Throws on 410 Gone (already applied or rejected).
  rejectProposal: (projectId: string, proposalId: string) =>
    postJSON<Proposal>(`/api/v1/projects/${projectId}/proposals/${proposalId}/reject`, {}),

  // getTurn reads one cursor page of a background turn's event log. `since`
  // is the opaque cursor from the previous poll (empty for the first read).
  getTurn: (projectId: string, turnId: string, since?: string) =>
    getJSON<TurnEventsResponse>(
      `/api/v1/projects/${projectId}/ask/turns/${turnId}${since ? `?since=${encodeURIComponent(since)}` : ''}`,
    ),

  // listSessionProposals returns the proposals a stored conversation's answers
  // made, in every state, so reopening it shows their cards again. Each
  // message's tool events carry the ids that place them.
  listSessionProposals: (projectId: string, sessionId: string) =>
    getJSON<Proposal[]>(`/api/v1/projects/${projectId}/ask/sessions/${sessionId}/proposals`),
};
