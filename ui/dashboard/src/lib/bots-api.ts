// Enterprise API client for people's own bots (#555).
//
//   DELETE /api/v1/bots/me                                  erase all of the caller's bots and devices
//   GET    /api/v1/bots/unread                              unread cards per bot and per project
//   GET    /api/v1/bots/projects/{pid}                      the caller's bots in a project
//   POST   /api/v1/bots/projects/{pid}                      a new bot (a draft) and its first question
//   GET    /api/v1/bots/projects/{pid}/updates              the latest cards from all their bots
//   GET    /api/v1/bots/projects/{pid}/bots/{id}            open a bot
//   PATCH  /api/v1/bots/projects/{pid}/bots/{id}            name, colour, switches, brief
//   DELETE /api/v1/bots/projects/{pid}/bots/{id}
//   POST   …/bots/{id}/interview                            answer → the next question and the brief
//   DELETE …/bots/{id}/interview                            stop asking again (a bot at work)
//   POST   …/bots/{id}/start                                put the brief to work
//   POST   …/bots/{id}/reshape                              ask again
//   GET    …/bots/{id}/updates[/{uid}], POST …/read, POST …/updates/{uid}/feedback
//   GET    …/bots/{id}/notes, DELETE …/notes/{nid}
//   GET    …/bots/{id}/schedules, DELETE …/schedules/{sid}
//   POST   …/bots/{id}/schedules                           a schedule or alert from outside its chat
//   PATCH  …/schedules/{sid}                               pause or resume {enabled}
//   POST   …/schedules/{sid}/run                           run it now, paused or not
//   POST   …/updates/{uid}/accept, …/updates/{uid}/dismiss  answer a suggestion card
//   GET    /api/v1/bots/projects/{pid}/team                 the project's Team Bots (#579)
//   POST   …/team/{area}/open                              the caller's own copy of one, made on first open
//   PATCH  …/team/{area}                                    an admin's rename / new look, for everyone
//   GET    …/nav, PUT …/nav                                 how the caller arranged their sidebar
//
// Every route is the caller's own; nothing here names another person. Wire
// types mirror the Go structs in enterprise bots/ — keep them in sync.

export type BotColor =
  | 'teal' | 'amber' | 'violet' | 'rose' | 'blue' | 'green'
  | 'indigo' | 'orange' | 'slate' | 'lime';

export type BotShape =
  | 'round' | 'squircle' | 'pill' | 'drop' | 'hexagon'
  | 'diamond' | 'flower' | 'burst' | 'cloud' | 'leaf';

export interface When {
  every: 'day' | 'week' | 'month' | 'hours';
  time?: string;
  weekdays?: string[];
  day_of_month?: number;
  hours?: number;
  timezone?: string;
}

export interface Proposal {
  id: string;
  title: string;
  question: string;
  when: When;
  /** An alert: it writes only when this holds. */
  only_if?: string;
  accepted: boolean;
  /** The cadence in words. */
  every?: string;
}

export interface Brief {
  purpose: string;
  watches: string;
  writes_when: string;
  cant_do: string;
  style: string;
  after_run: boolean;
  proposals?: Proposal[];
}

export interface InterviewTurn {
  role: 'bot' | 'person';
  text: string;
  choices?: string[];
  multi?: boolean;
  at: string;
}

export interface Bot {
  id: string;
  project_id: string;
  /** Empty until the interview's first answer. */
  name: string;
  color: BotColor;
  shape: BotShape;
  /** 'team' for the caller's own copy of one of the project's Team Bots. */
  kind?: 'team';
  /** The analysis area a Team Bot reports on. */
  area_id?: string;
  /** Answering a schedule, or a learning session on its topic is running. */
  working: boolean;
  status: 'draft' | 'active';
  brief: Brief;
  /** The brief the interview is writing; Start makes it the brief. */
  draft?: Brief;
  /** Present while it is being set up or asked again. */
  interview?: InterviewTurn[];
  /** The interview's last word proposes the brief rather than asking. */
  ready: boolean;
  after_run: boolean;
  push: boolean;
  /** Its cards by email too; off until the person switches it on. */
  email: boolean;
  pages: string[];
  /** The Ask session new messages go to; absent while a draft. */
  current_page?: string;
  unread: number;
  last_used_at: string;
  started_at?: string;
  created_at: string;
}

export interface BotList {
  bots: Bot[];
  /** How many bots one person may have in a project. */
  max: number;
  has_profile: boolean;
}

export type UpdateKind = 'run' | 'schedule' | 'alert' | 'suggestion';

/**
 * A schedule or alert as a screen asks for one: the schedule_question
 * tool's fields. Recurring (`every` with `time`, `weekdays`, `day_of_month`
 * or `hours`) or one time (`at`, a local `YYYY-MM-DDTHH:MM` on `timezone`);
 * `only_if` makes it an alert.
 */
export interface ScheduleRequest {
  title: string;
  question: string;
  only_if?: string;
  every?: When['every'];
  time?: string;
  weekdays?: string[];
  day_of_month?: number;
  hours?: number;
  at?: string;
  timezone?: string;
}

/** What a suggestion card offers: a schedule request, its kind and its timing in words. */
export interface Offer extends ScheduleRequest {
  kind: 'schedule' | 'alert';
  when: string;
}

/** A new bot made from an offer: its schedule, the name offered, and the Ask conversation it came from. */
export interface SeedRequest extends ScheduleRequest {
  name?: string;
  session_id?: string;
}

export interface BotUpdate {
  id: string;
  bot_id: string;
  project_id: string;
  kind: UpdateKind;
  title: string;
  body: string;
  schedule_id?: string;
  every?: string;
  page_id: string;
  sources?: number;
  read_at?: string;
  not_useful?: boolean;
  /** The body is an answer from the data, and the reader's role may no
   *  longer see those: it was left out. */
  withheld?: boolean;
  /** A suggestion card: what it offers to set up. */
  offer?: Offer;
  /** A suggestion card the person answered, and how. */
  used_at?: string;
  outcome?: 'accepted' | 'dismissed';
  /** The learning session a Team Bot's card is about. */
  discovery_id?: string;
  created_at: string;
}

/** Who wrote a card in the feed: enough to show its name and face. */
export interface CardAuthor {
  name: string;
  color: BotColor;
  shape: BotShape;
  kind?: string;
  area_id?: string;
}

/** One of the project's Team Bots as the caller sees it. */
export interface TeamBot {
  area_id: string;
  name: string;
  description: string;
  shape: BotShape;
  color: BotColor;
  /** False until a learning session covered its topic. */
  available: boolean;
  /** A learning session on its topic is running. */
  working: boolean;
  /** A topic the caller said is theirs, on their profile. */
  mine: boolean;
  /** The caller's own copy, once there is one. */
  bot_id?: string;
  unread: number;
}

export interface TeamList {
  team: TeamBot[];
  /** The caller may rename a Team Bot and change its look. */
  can_manage: boolean;
}

/** How the caller arranged their bots in a project's sidebar. Keys are
 *  `team:<area id>` and `bot:<bot id>`. */
/**
 * A person's "for you" order of the latest learning session's findings (#579):
 * written after each session by a fast model from their profile. Empty lists
 * before there is one; the screens then keep the project's order.
 */
export interface PersonalOrder {
  discovery_id?: string;
  insight_ids: string[];
  recommendation_ids: string[];
}

export interface BotNav {
  order: string[];
  pinned: string[];
  sections: { name: string; keys: string[] }[];
  show_all: boolean;
}

export interface BotNote {
  id: string;
  bot_id: string;
  text: string;
  created_at: string;
}

export interface BotSchedule {
  id: string;
  bot_id: string;
  title: string;
  question: string;
  /** An alert: checked on the cadence, writes only when this holds. */
  only_if?: string;
  every: string;
  /** False while paused: listed, but it runs only when asked to run now. */
  enabled: boolean;
  next_run_at?: string;
  last_run_at?: string;
  /** Set while a "run now" waits for the server to pick it up. */
  run_requested_at?: string;
  /** "running", "started", "answered", "alerted", "checked: not met",
   *  or "failed: …" / "skipped: …" with the reason. */
  last_status?: string;
  /** One time: when it runs. */
  once_at?: string;
  /** A one-time one that ran: it is not run again and has no switch. */
  done?: boolean;
  done_at?: string;
  created_at: string;
}

export interface BotsUnread {
  bots: Record<string, number>;
  projects: Record<string, number>;
  total: number;
}

export interface BotChange {
  name?: string;
  color?: BotColor;
  shape?: BotShape;
  after_run?: boolean;
  push?: boolean;
  email?: boolean;
  brief?: Partial<Pick<Brief, 'purpose' | 'watches' | 'writes_when' | 'cant_do' | 'style'>>;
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
  if (res.status === 204) return undefined as T;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `API error: ${res.status}`);
  return (json.data ?? json) as T;
}

const p = (projectId: string) => `/api/v1/bots/projects/${encodeURIComponent(projectId)}`;
const b = (projectId: string, botId: string) => `${p(projectId)}/bots/${encodeURIComponent(botId)}`;
const post = (body?: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body ?? {}) });

export const botsApi = {
  erase: () => request<void>('/api/v1/bots/me', { method: 'DELETE' }),
  unread: () => request<BotsUnread>('/api/v1/bots/unread'),
  list: (projectId: string) => request<BotList>(p(projectId)),
  create: (projectId: string) => request<Bot>(p(projectId), { method: 'POST' }),
  /** A new bot made from an offer: its interview starts from it. */
  createSeeded: (projectId: string, seed: SeedRequest) => request<Bot>(p(projectId), post({ seed })),
  projectUpdates: async (projectId: string) =>
    (await request<{ updates: BotUpdate[] }>(`${p(projectId)}/updates`)).updates ?? [],
  team: (projectId: string) => request<TeamList>(`${p(projectId)}/team`),
  openTeam: (projectId: string, areaId: string) =>
    request<Bot>(`${p(projectId)}/team/${encodeURIComponent(areaId)}/open`, post()),
  changeTeam: (projectId: string, areaId: string, change: { name?: string; shape?: BotShape; color?: BotColor }) =>
    request<TeamBot>(`${p(projectId)}/team/${encodeURIComponent(areaId)}`, { method: 'PATCH', body: JSON.stringify(change) }),
  nav: (projectId: string) => request<BotNav>(`${p(projectId)}/nav`),
  order: (projectId: string) => request<PersonalOrder>(`${p(projectId)}/order`),
  setNav: (projectId: string, nav: BotNav) =>
    request<BotNav>(`${p(projectId)}/nav`, { method: 'PUT', body: JSON.stringify(nav) }),
  open: (projectId: string, botId: string) => request<Bot>(b(projectId, botId)),
  change: (projectId: string, botId: string, change: BotChange) =>
    request<Bot>(b(projectId, botId), { method: 'PATCH', body: JSON.stringify(change) }),
  remove: (projectId: string, botId: string) => request<void>(b(projectId, botId), { method: 'DELETE' }),
  answer: (projectId: string, botId: string, answer: { answer?: string; picked?: string[]; done?: boolean }) =>
    request<Bot>(`${b(projectId, botId)}/interview`, post(answer)),
  cancelInterview: (projectId: string, botId: string) =>
    request<Bot>(`${b(projectId, botId)}/interview`, { method: 'DELETE' }),
  start: (projectId: string, botId: string, accepted: string[]) =>
    request<{ bot: Bot; schedules: BotSchedule[] }>(`${b(projectId, botId)}/start`, post({ accepted })),
  reshape: (projectId: string, botId: string) => request<Bot>(`${b(projectId, botId)}/reshape`, post()),
  updates: async (projectId: string, botId: string) =>
    (await request<{ updates: BotUpdate[] }>(`${b(projectId, botId)}/updates`)).updates ?? [],
  card: (projectId: string, botId: string, cardId: string) =>
    request<BotUpdate>(`${b(projectId, botId)}/updates/${encodeURIComponent(cardId)}`),
  markRead: (projectId: string, botId: string) => request<void>(`${b(projectId, botId)}/read`, post()),
  feedback: (projectId: string, botId: string, updateId: string, notUseful: boolean) =>
    request<void>(`${b(projectId, botId)}/updates/${encodeURIComponent(updateId)}/feedback`, post({ not_useful: notUseful })),
  notes: async (projectId: string, botId: string) =>
    (await request<{ notes: BotNote[] }>(`${b(projectId, botId)}/notes`)).notes ?? [],
  deleteNote: (projectId: string, botId: string, noteId: string) =>
    request<void>(`${b(projectId, botId)}/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' }),
  schedules: async (projectId: string, botId: string) =>
    (await request<{ schedules: BotSchedule[] }>(`${b(projectId, botId)}/schedules`)).schedules ?? [],
  deleteSchedule: (projectId: string, botId: string, scheduleId: string) =>
    request<void>(`${b(projectId, botId)}/schedules/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' }),
  setScheduleEnabled: (projectId: string, botId: string, scheduleId: string, enabled: boolean) =>
    request<BotSchedule>(`${b(projectId, botId)}/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  runSchedule: (projectId: string, botId: string, scheduleId: string) =>
    request<BotSchedule>(`${b(projectId, botId)}/schedules/${encodeURIComponent(scheduleId)}/run`, post()),
  addSchedule: (projectId: string, botId: string, req: ScheduleRequest) =>
    request<BotSchedule>(`${b(projectId, botId)}/schedules`, post(req)),
  /** Sets up what a suggestion card offers: as it is, or as the person edited it. */
  acceptSuggestion: (projectId: string, botId: string, updateId: string, req?: ScheduleRequest) =>
    request<{ schedule: BotSchedule; card: BotUpdate | null }>(
      `${b(projectId, botId)}/updates/${encodeURIComponent(updateId)}/accept`,
      post(req),
    ),
  dismissSuggestion: (projectId: string, botId: string, updateId: string) =>
    request<BotUpdate>(`${b(projectId, botId)}/updates/${encodeURIComponent(updateId)}/dismiss`, post()),
};
