// Enterprise API client for question help in Ask (askassist).
//
//   GET  /api/v1/projects/{id}/ask/assist/bank       → { yours, suggested, terms }
//   POST /api/v1/projects/{id}/ask/assist/suggest    { session_id? } → { questions, action? }
//   POST /api/v1/projects/{id}/ask/assist/complete   { draft, session_id? } → { completions, did_you_mean? }
//   POST /api/v1/projects/{id}/ask/assist/action/dismiss { question, session_id? } → { dismissed }
//   POST /api/v1/projects/{id}/ask/assist/didyouknow { question, session_id? } → { items }
//
// Every route answers with an empty result rather than an error when help is
// off or the model is unavailable, so a failure here only ever means the
// composer shows less.

import type { ScheduleRequest } from '@/lib/bots-api';

export interface AssistBank {
  /** The person's own past questions in this project, newest first. */
  yours: string[];
  /** Questions generated for the project. */
  suggested: string[];
  /** The project's table and column names. */
  terms: string[];
}

/**
 * One of the person's bots — or a new one — offering to keep answering what
 * was just asked: on a schedule, once at a moment, or as an alert. Its
 * timing fields are a schedule request's, sent back as they are. Exactly
 * one of `bot_id` (with `bot_name`) and `new_bot` is set.
 */
export interface AssistAction extends ScheduleRequest {
  kind: 'schedule' | 'alert';
  /** The timing in words: "every Monday at 09:00 (Europe/Istanbul)", "Once · Fri 11 Dec, 18:00 (…)". */
  when: string;
  bot_id?: string;
  bot_name?: string;
  new_bot?: { name: string };
  /** One short sentence: why it is worth keeping. */
  why?: string;
}

export interface AssistSuggestions {
  questions: string[];
  /** Only after an answer from the data, in plain Ask. */
  action?: AssistAction;
}

export interface AssistCompletion {
  completions: string[];
  did_you_mean?: string;
}

/**
 * One "Did you know …" line shown while an answer is on its way, and the
 * finding it opens (docs/ask-question-help.md → Did you know).
 */
export interface DidYouKnowItem {
  /** One sentence, already starting "Did you know". */
  text: string;
  finding_id: string;
  finding_kind: 'insight' | 'recommendation';
  /** The finding's discovery: the full view's finding routes are addressed by it. */
  discovery_id?: string;
}

const EMPTY_BANK: AssistBank = { yours: [], suggested: [], terms: [] };

// A line the screens can show and link: text, and a finding of a kind they
// have a page for. Anything else is dropped rather than shown half-working.
function isDidYouKnowItem(v: unknown): v is DidYouKnowItem {
  if (!v || typeof v !== 'object') return false;
  const it = v as Record<string, unknown>;
  return typeof it.text === 'string' && it.text.trim() !== ''
    && typeof it.finding_id === 'string' && it.finding_id !== ''
    && (it.finding_kind === 'insight' || it.finding_kind === 'recommendation');
}

async function call<T>(path: string, fallback: T, init?: RequestInit): Promise<T> {
  try {
    const res = await fetch(path, init);
    if (!res.ok) return fallback;
    const json = await res.json().catch(() => null);
    const data = json && typeof json === 'object' && 'data' in json ? json.data : json;
    return (data ?? fallback) as T;
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    return fallback;
  }
}

function post(body: unknown, signal?: AbortSignal): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal };
}

export const askAssistApi = {
  bank: (projectId: string): Promise<AssistBank> =>
    call<AssistBank>(`/api/v1/projects/${projectId}/ask/assist/bank`, EMPTY_BANK),

  suggest: (projectId: string, sessionId: string | null, signal?: AbortSignal): Promise<AssistSuggestions> =>
    call<AssistSuggestions>(`/api/v1/projects/${projectId}/ask/assist/suggest`, { questions: [] },
      post({ session_id: sessionId ?? undefined }, signal)).then((r) => ({ questions: r.questions ?? [], action: r.action ?? undefined })),

  /** "Not now" on an action: it is not offered again. True when it was kept. */
  dismissAction: (projectId: string, question: string, sessionId: string | null): Promise<boolean> =>
    call<{ dismissed: boolean }>(`/api/v1/projects/${projectId}/ask/assist/action/dismiss`, { dismissed: false },
      post({ question, session_id: sessionId ?? undefined })).then((r) => Boolean(r.dismissed)),

  complete: (projectId: string, draft: string, sessionId: string | null, signal?: AbortSignal): Promise<AssistCompletion> =>
    call<AssistCompletion>(`/api/v1/projects/${projectId}/ask/assist/complete`, { completions: [] },
      post({ draft, session_id: sessionId ?? undefined }, signal)),

  /** Up to four lines for the question being answered; none is a valid answer. */
  didYouKnow: (projectId: string, question: string, sessionId: string | null): Promise<DidYouKnowItem[]> =>
    call<{ items?: unknown }>(`/api/v1/projects/${projectId}/ask/assist/didyouknow`, { items: [] },
      post({ question, session_id: sessionId ?? undefined }))
      .then((r) => (Array.isArray(r.items) ? r.items.filter(isDidYouKnowItem) : [])),
};

export interface AssistItem {
  text: string;
  /**
   * Where it came from: your own past question, a suggested one, the
   * model's completion, or the question with a misspelling corrected
   * ("Did you mean", always the first row).
   */
  source: 'yours' | 'suggested' | 'completion' | 'correction';
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// matchBank finds the bank's questions that fit what has been typed: every
// whole word typed appears in the question, and the word being typed starts
// one of its words. Your own questions come first, then suggested ones;
// within each, a question that starts with the draft first.
export function matchBank(draft: string, bank: AssistBank, limit = 5): AssistItem[] {
  const d = draft.trim();
  if (d.length < 2) return [];
  const typed = words(d);
  if (typed.length === 0) return [];
  const complete = /\s$/.test(draft) ? typed : typed.slice(0, -1);
  const partial = /\s$/.test(draft) ? '' : typed[typed.length - 1];
  const lowerDraft = d.toLowerCase();
  const fits = (q: string) => {
    const qw = words(q);
    if (q.trim().toLowerCase() === lowerDraft) return false;
    if (!complete.every((w) => qw.includes(w))) return false;
    return partial === '' || qw.some((w) => w.startsWith(partial));
  };
  const out: AssistItem[] = [];
  const seen = new Set<string>();
  for (const [list, source] of [[bank.yours, 'yours'], [bank.suggested, 'suggested']] as const) {
    const hits = list.filter(fits);
    hits.sort((a, b) => Number(b.toLowerCase().startsWith(lowerDraft)) - Number(a.toLowerCase().startsWith(lowerDraft)));
    for (const q of hits) {
      const k = q.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ text: q, source });
      if (out.length === limit) return out;
    }
  }
  return out;
}
