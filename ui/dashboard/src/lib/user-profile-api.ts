// Enterprise API client for user profiles and first-run onboarding.
//
//   GET    /api/v1/me/profile
//   PUT    /api/v1/me/profile/answers
//   GET    /api/v1/me/profile/calibration[?project_id=]
//   PUT    /api/v1/me/profile/calibration
//   POST   /api/v1/me/profile/draft
//   POST   /api/v1/me/profile/accept
//   POST   /api/v1/me/profile/skip
//   DELETE /api/v1/me/profile
//   DELETE /api/v1/user-profiles/{sub}      (admin)
//
// Wire types mirror the Go structs in enterprise userprofile/models.go. Every
// field here is the snake_case name the server emits — keep them in sync.

import { LANGUAGE_SELECT_OPTIONS } from '@/lib/languages';

const API_BASE = '';

// ProfileStatus mirrors the server's three stored statuses plus the wire-only
// "none", which means "no document" — NOT "the API lacks this feature". That
// distinction is the whole reason the server answers 200 with a status instead
// of a 404: see `MISSING` below.
export type ProfileStatus = 'none' | 'pending' | 'accepted' | 'skipped';

// ProfileScope is the server's answer to "may the UI promise a personal
// profile". The client does not re-derive it by sniffing the subject.
export type ProfileScope = 'person' | 'deployment';

export type DetailLevel = 'brief' | 'standard' | 'deep';

export interface Stated {
  role_title?: string;
  function?: string;
  seniority?: string;
  areas?: string[];
  decisions?: string[];
  metrics?: string[];
  goals?: string;
  language?: string;
  detail_level?: DetailLevel;
}

export interface OfferedItem {
  id: string;
  label: string;
  area?: string;
}

export interface Offered {
  insights?: OfferedItem[];
  recommendations?: OfferedItem[];
  questions?: OfferedItem[];
  ask_questions?: string[];
}

export type PickKind = 'insight' | 'recommendation' | 'question' | 'ask_question';
export type Verdict = 'relevant' | 'not_my_area' | 'skipped';

export interface Pick {
  kind: PickKind;
  ref: string;
  verdict: Verdict;
}

export interface Calibration {
  project_id: string;
  discovery_id: string;
  offered: Offered;
  picks?: Pick[];
  offered_at: string;
  answered_at?: string;
  deferred?: boolean;
}

// UnavailableReason names why there is no model-written summary. Generation
// fails soft, so these are normal outcomes rather than errors.
export type UnavailableReason =
  | 'no_project'
  | 'not_configured'
  | 'provider_error'
  | 'empty_output';

export interface Derived {
  summary: string;
  tags?: string[];
  layer: string;
  provider: string;
  model: string;
  prompt_version: number;
  generated_at: string;
  input_tokens: number;
  output_tokens: number;
  fingerprint: string;
  edited_by_user?: boolean;
  model_summary?: string;
  unavailable?: UnavailableReason;
}

export interface Profile {
  subject: string;
  scope: ProfileScope;
  status: ProfileStatus;
  schema_version: number;
  stated: Stated;
  calibration?: Calibration;
  derived?: Derived;
  // pending_derived is a regeneration the person has not saved yet. An
  // accepted profile keeps the summary it was accepted with in `derived`
  // until they do, so the UI shows this one when it is there.
  pending_derived?: Derived;
  created_at: string;
  updated_at: string;
  accepted_at?: string;
  // stale is computed by the server: the stored summary was written from
  // inputs that have since changed.
  stale: boolean;
  // summary_withheld says WHY, when the why is not "your answers changed":
  // the summary was written by an older generation prompt and is no longer
  // sent to a model. Absent on every other profile.
  summary_withheld?: boolean;
  onboarding: { calibration_offer_pending: boolean };
}

export type CalibrationReason =
  | 'no_project'
  | 'no_completed_run'
  | 'no_access'
  | 'nothing_to_show';

export interface CalibrationSet {
  available: boolean;
  reason?: CalibrationReason;
  project_id?: string;
  project_name?: string;
  discovery_id?: string;
  offered: Offered;
  picks?: Pick[];
}

export interface AcceptRequest {
  summary?: string;
  tags?: string[];
}

// MISSING is what a 404 from these routes means, and it means exactly one
// thing: VERSION SKEW. An API older than this release, or a cloud-tenant image
// built before the plugin was mirrored. It never means "you have no profile"
// (that is status "none") and it never means "the feature is switched off" —
// there is no switch.
//
// A sentinel rather than a thrown error, because the gate's correct response
// is to render nothing at all, and a throw would make the common case of an
// older API look like a failure in the console on every page load.
export const MISSING = Symbol('user-profile-endpoint-missing');
export type Missing = typeof MISSING;

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { ...headers, ...(options?.headers as Record<string, string>) },
    });
  } catch (err) {
    throw new Error(`Cannot connect to DecisionBox API. Original error: ${(err as Error).message}`);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return (json.data ?? json) as T;
}

// requestOrMissing resolves to MISSING on a 404 instead of throwing.
async function requestOrMissing<T>(path: string, options?: RequestInit): Promise<T | Missing> {
  try {
    return await request<T>(path, options);
  } catch (err) {
    if ((err as Error).message.includes('404')) {
      return MISSING;
    }
    throw err;
  }
}

export const userProfileApi = {
  // get resolves to MISSING when the endpoint is not there at all. A profile
  // with status "none" is a normal, successful answer.
  get: (): Promise<Profile | Missing> => requestOrMissing<Profile>('/api/v1/me/profile'),

  saveAnswers: (stated: Stated): Promise<Profile> =>
    request<Profile>('/api/v1/me/profile/answers', {
      method: 'PUT',
      body: JSON.stringify(stated),
    }),

  // calibration builds and persists the offered set, or says why it cannot.
  // The second call for the same project returns the stored set, so re-opening
  // the step does not reshuffle the choices.
  calibration: (projectId?: string): Promise<CalibrationSet> => {
    const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    return request<CalibrationSet>(`/api/v1/me/profile/calibration${qs}`);
  },

  savePicks: (picks: Pick[]): Promise<Profile> =>
    request<Profile>('/api/v1/me/profile/calibration', {
      method: 'PUT',
      body: JSON.stringify({ picks }),
    }),

  // draft always resolves: generation fails soft, so a failure arrives as
  // derived.unavailable rather than as a rejection.
  draft: (): Promise<Profile> =>
    request<Profile>('/api/v1/me/profile/draft', { method: 'POST' }),

  accept: (body?: AcceptRequest): Promise<Profile> =>
    request<Profile>('/api/v1/me/profile/accept', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  skip: (): Promise<Profile> =>
    request<Profile>('/api/v1/me/profile/skip', { method: 'POST' }),

  remove: (): Promise<void> =>
    request<void>('/api/v1/me/profile', { method: 'DELETE' }),

  // eraseFor is the operator path, for an access-removal request. Admin-gated
  // server-side; 204 whether or not a row existed.
  eraseFor: (subject: string): Promise<void> =>
    request<void>(`/api/v1/user-profiles/${encodeURIComponent(subject)}`, { method: 'DELETE' }),
};

// ---- display helpers ----

// LANGUAGE_OPTIONS is the project settings list, unchanged and unfiltered.
// A person's output language and a project's are the same question asked of
// different subjects, so offering two different lists was the one thing that
// could not be right. Re-exported rather than rebuilt: a second copy is how
// the two drifted apart to begin with.
//
// Still not an allow-list — the server validates the value structurally, so a
// language this list does not carry is accepted if somebody has one.
export const LANGUAGE_OPTIONS = LANGUAGE_SELECT_OPTIONS;

// DEFAULT_LANGUAGE matches what an unset project resolves to, so the two
// settings agree on the unanswered case as well as the answered ones.
export { DEFAULT_LANGUAGE, labelForLanguage, languageOptionsFor } from '@/lib/languages';

// FUNCTION_SUGGESTIONS are offered in a free-text field. Deliberately not an
// enum: an enum forces every organisation's vocabulary into ours and needs a
// migration the first time somebody says "revenue operations".
export const FUNCTION_SUGGESTIONS = [
  'Finance',
  'Supply chain',
  'Commercial',
  'Marketing',
  'Operations',
  'IT',
  'Data & analytics',
  'HR',
];

export const DETAIL_LEVEL_OPTIONS: { value: DetailLevel; label: string; hint: string }[] = [
  { value: 'brief', label: 'Brief', hint: 'The headline and the number' },
  { value: 'standard', label: 'Standard', hint: 'The finding and why it matters' },
  { value: 'deep', label: 'Deep', hint: 'The evidence and the caveats too' },
];

// unavailableMessage explains an absent summary in the person's terms. Each
// branch is a different, honest sentence — a single "generation failed" would
// send somebody to support for a project nobody has configured yet.
export function unavailableMessage(reason: UnavailableReason | undefined): string {
  switch (reason) {
    case 'no_project':
      return 'We could not write a summary yet because this deployment has no project to read from. Your own answers are saved, and you can regenerate the summary once a project exists.';
    case 'not_configured':
      return 'We could not write a summary because no language model is configured for this deployment yet. Your own answers are saved.';
    case 'provider_error':
      return 'The language model did not answer this time. Your own answers are saved — try regenerating in a moment.';
    case 'empty_output':
      return 'The language model returned nothing usable. Your own answers are saved — try regenerating.';
    default:
      return '';
  }
}

// calibrationMessage explains an unavailable calibration step. Requirement:
// inventing examples would teach the model and the person the wrong thing, so
// each reason says what is actually true.
export function calibrationMessage(reason: CalibrationReason | undefined): string {
  switch (reason) {
    case 'no_project':
      return 'There are no projects here yet, so there is nothing real to calibrate against. We will offer this step once a project has finished a run.';
    case 'no_completed_run':
      return 'No analysis has finished here yet, so there is nothing real to show you. We will offer this step after the first run completes.';
    case 'nothing_to_show':
      return 'The last run did not produce anything to choose between. We will offer this step after a run that does.';
    case 'no_access':
      return 'You do not have access to a project with a completed run yet.';
    default:
      return '';
  }
}

// shownDerived is the summary a person should be looking at: the unsaved
// regeneration when there is one, otherwise what is stored.
export function shownDerived(p: Profile | null | undefined): Derived | undefined {
  return p?.pending_derived ?? p?.derived;
}

// staleMessage is why a summary wants rewriting. The two reasons read
// differently: telling somebody their answers changed when nothing they wrote
// has changed is a warning about something that did not happen.
export function staleMessage(withheld: boolean | undefined): string {
  return withheld
    ? 'This summary was written by an earlier version of DecisionBox and is no longer used when we answer you. Rewrite it to turn it back on — your answers are still here.'
    : 'Your answers changed after this summary was written, so it may no longer match them. Regenerate it when you are ready.';
}

// VERDICT_OPTIONS are the three answers to "is this yours?". "Skip" is an
// EXPLICIT skip, which is why it is a choice rather than the absence of one:
// an unanswered item is simply not in the picks, and the generator treats the
// two differently — an explicit skip is not evidence either way.
export const VERDICT_OPTIONS: { value: Verdict; label: string }[] = [
  { value: 'relevant', label: 'Mine' },
  { value: 'not_my_area', label: 'Not mine' },
  { value: 'skipped', label: 'Skip' },
];

// PICK_KIND_TITLES head the calibration step's groups.
export const PICK_KIND_TITLES: Record<PickKind, string> = {
  insight: 'What the last analysis found',
  recommendation: 'What it suggested doing',
  question: 'What it is unsure about',
  ask_question: 'Questions you could ask it',
};

export interface CalibrationRow {
  kind: PickKind;
  ref: string;
  label: string;
}

// calibrationGroups lays the offered set out as the step shows it: one group
// per kind, in this order, empty groups left out. The analysis area is not
// shown — it is the server's grouping key, not something the person answering
// recognises.
export function calibrationGroups(set: CalibrationSet): { kind: PickKind; rows: CalibrationRow[] }[] {
  const o = set.offered ?? {};
  const items = (kind: PickKind, list: OfferedItem[] | undefined) =>
    (list ?? []).map((i) => ({ kind, ref: i.id, label: i.label }));
  const groups: { kind: PickKind; rows: CalibrationRow[] }[] = [
    { kind: 'insight', rows: items('insight', o.insights) },
    { kind: 'recommendation', rows: items('recommendation', o.recommendations) },
    { kind: 'question', rows: items('question', o.questions) },
    // An example Ask question has no id of its own — it was generated for
    // this person's onboarding and stored on their draft — so the text IS
    // the reference the server validates against.
    { kind: 'ask_question', rows: (o.ask_questions ?? []).map((q) => ({ kind: 'ask_question' as PickKind, ref: q, label: q })) },
  ];
  return groups.filter((g) => g.rows.length > 0);
}

// answeredCount is how many of the rows on screen have an answer. A pick left
// over from a set that has since been rebuilt does not count: it would show
// progress against rows nobody can see.
export function answeredCount(groups: { rows: CalibrationRow[] }[], picks: Pick[]): number {
  const offered = new Set(groups.flatMap((g) => g.rows.map((r) => `${r.kind}:${r.ref}`)));
  return picks.filter((p) => offered.has(`${p.kind}:${p.ref}`)).length;
}

// withVerdict is picks with one row's answer set (or replaced).
export function withVerdict(picks: Pick[], kind: PickKind, ref: string, verdict: Verdict): Pick[] {
  return [...picks.filter((p) => !(p.kind === kind && p.ref === ref)), { kind, ref, verdict }];
}
