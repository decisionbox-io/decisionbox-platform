// The business view's routes, and the map from a full-dashboard route to the
// business screen that answers the same question.
//
// Mirrors decisionbox-chat-app `lib/src/routing/routes.dart`: the business view
// serves exactly what the mobile client serves, so the paths are the mobile
// app's paths under a /b prefix. No /b route carries a project id — the active
// project is ambient, as it is on the phone (`workspace.selectedProjectId`),
// which is why the mapping below also reports the project a full-view path
// named so the caller can make it the active one.
//
// Pure: no imports, no Next types. Both the middleware and the full view's own
// shell gate resolve a path through `businessDestination`, so the two can never
// disagree about where a route leads.

/** The business view's root. */
export const BUSINESS_ROOT = '/b';

/** A not-yet-created conversation, as a path segment. */
export const NEW_THREAD_ID = 'new';

function q(value: string): string {
  return encodeURIComponent(value);
}

/**
 * A fresh "New chat" location. The nonce makes each invocation a distinct
 * route, so New chat starts a blank conversation even when the reader is
 * already on one — without it the router keeps the mounted screen and its
 * session, and nothing appears to happen. Same reason routes.dart carries one.
 */
function nonce(): string {
  return String(Date.now());
}

export const businessRoutes = {
  /** Home, where the business view opens: the bot feed, then the project overview (#579). */
  home: BUSINESS_ROOT,
  /** The overview's old address; it forwards to Home, which shows the bot
   *  feed and then the overview (#579). */
  overview: `${BUSINESS_ROOT}/home`,

  insights: `${BUSINESS_ROOT}/insights`,
  /** One insight, naming its project where the caller knows it — the
   *  active project is a cookie every tab shares. */
  insight: (id: string, projectId?: string) =>
    `${BUSINESS_ROOT}/insights/${q(id)}${projectId ? `?p=${q(projectId)}` : ''}`,
  /** The insights list, pre-filtered to one severity (its wire value). */
  insightsBySeverity: (severity: string) => `${BUSINESS_ROOT}/insights?severity=${q(severity)}`,
  /** Pre-filtered to one analysis area (its wire value, not the label). */
  insightsByArea: (area: string) => `${BUSINESS_ROOT}/insights?area=${q(area)}`,
  /** The insights whose claims checked out against the warehouse. */
  insightsChecked: `${BUSINESS_ROOT}/insights?checked=true`,
  /** One topic's insights from one learning session: a Team Bot's "See all". */
  insightsForSession: (area: string, discoveryId: string, projectId?: string) =>
    `${BUSINESS_ROOT}/insights?area=${q(area)}&run=${q(discoveryId)}${projectId ? `&p=${q(projectId)}` : ''}`,

  recommendations: `${BUSINESS_ROOT}/recommendations`,
  /** One recommendation, naming its project the same way. */
  recommendation: (id: string, projectId?: string) =>
    `${BUSINESS_ROOT}/recommendations/${q(id)}${projectId ? `?p=${q(projectId)}` : ''}`,

  /** Search lives inside the Insights page (#579); /b/search forwards there. */
  search: `${BUSINESS_ROOT}/insights`,
  /**
   * A search, as an address. It names the project it was run in for the
   * same reason an asked question does: no /b route carries a project, so a
   * link copied to a colleague would otherwise run against whichever one
   * they happen to have open.
   */
  searchFor: (query: string, projectId?: string) =>
    `${BUSINESS_ROOT}/insights?q=${q(query)}${projectId ? `&p=${q(projectId)}` : ''}`,

  threads: `${BUSINESS_ROOT}/threads`,
  /** The person's bots in the active project (#555). */
  bots: `${BUSINESS_ROOT}/bots`,
  /** One of their bots, on one of its tabs, naming its project the same way. */
  bot: (botId: string, projectId?: string, tab?: 'updates' | 'chat' | 'about' | 'settings') =>
    `${BUSINESS_ROOT}/bots/${q(botId)}` +
    (projectId || tab
      ? `?${[projectId ? `p=${q(projectId)}` : '', tab ? `tab=${tab}` : ''].filter(Boolean).join('&')}`
      : ''),
  /** One of a bot's messages, on its Updates, shown whole: where a Feed card leads. */
  botUpdate: (botId: string, projectId: string, updateId: string) =>
    `${BUSINESS_ROOT}/bots/${q(botId)}?p=${q(projectId)}&update=${q(updateId)}`,
  /** A bot's Chat, replying to one of its cards: the next question goes with it. */
  botReply: (botId: string, projectId: string, cardId: string) =>
    `${BUSINESS_ROOT}/bots/${q(botId)}?p=${q(projectId)}&tab=chat&reply=${q(cardId)}`,
  /** Makes a new bot and opens its interview. */
  newBot: `${BUSINESS_ROOT}/bots/new`,
  /** One of the project's Team Bots: opens the reader's own copy of it. */
  teamBot: (areaId: string, projectId?: string) =>
    `${BUSINESS_ROOT}/team/${q(areaId)}${projectId ? `?p=${q(projectId)}` : ''}`,
  /**
   * One conversation. It names the project it belongs to for the same
   * reason a search does — and for one more: the active project is a
   * cookie shared by every tab, so another tab switching project turns a
   * reload of this conversation into a request the wrong project answers
   * with "no such conversation".
   */
  thread: (sessionId: string, projectId?: string) =>
    `${BUSINESS_ROOT}/threads/${q(sessionId)}${projectId ? `?p=${q(projectId)}` : ''}`,
  newThread: `${BUSINESS_ROOT}/threads/${NEW_THREAD_ID}`,
  newThreadFresh: () => `${BUSINESS_ROOT}/threads/${NEW_THREAD_ID}?n=${nonce()}`,
  /** A blank new chat in one project: where files picked in the chat bar
   *  under another screen are taken. */
  newChatIn: (projectId: string) => `${BUSINESS_ROOT}/threads/${NEW_THREAD_ID}?p=${q(projectId)}&n=${nonce()}`,
  /**
   * A new chat that opens by asking [question] — the home's ask bar.
   *
   * The question carries the project it was typed in. The thread screen is
   * remounted when the reader switches project, and it reads the question
   * out of the address again: without this, a switch made while the
   * question was still in the URL asked it a second time, of the project
   * they had just moved to.
   */
  askQuestion: (question: string, projectId?: string) =>
    `${BUSINESS_ROOT}/threads/${NEW_THREAD_ID}?q=${q(question)}` +
    `${projectId ? `&p=${q(projectId)}` : ''}&n=${nonce()}`,
  /**
   * A new chat seeded from a finding — "Ask about this". The seed travels as
   * query parameters so the thread route keeps one shape. [question] is the
   * reader's own picked question, not seed prose.
   */
  askAbout: (seed: { type: string; id: string; question?: string; projectId?: string }) =>
    `${BUSINESS_ROOT}/threads/${NEW_THREAD_ID}?seed_type=${q(seed.type)}&seed_id=${q(seed.id)}` +
    // Empty as well as absent: a `q=` the screen would then try to ask is
    // worse than no parameter at all.
    `${seed.question ? `&q=${q(seed.question)}` : ''}` +
    // The project the FINDING belongs to, question or no question: the
    // seed is an id the server resolves inside one project, so a copied
    // link opened against another one claimed the anchor in the composer
    // and then answered without it.
    `${seed.projectId ? `&p=${q(seed.projectId)}` : ''}&n=${nonce()}`,

  lists: `${BUSINESS_ROOT}/lists`,
  list: (listId: string) => `${BUSINESS_ROOT}/lists/${q(listId)}`,

  summaries: `${BUSINESS_ROOT}/summaries`,
  /**
   * One summary, addressed by the discovery run it was written for — which is
   * how the server addresses it too. A version opens that version rather than
   * the latest: a history row names a version, and the run may have been
   * regenerated since the list was read.
   */
  summary: (discoveryId: string, version?: number, page?: string, projectId?: string) => {
    const params = new URLSearchParams();
    if (version && version > 0) params.set('version', String(version));
    // The section a reader was reading. The full view addresses it the same
    // way, so a link from there lands on the same part of the document.
    if (page && page !== 'lead') params.set('page', page);
    // And the project the run belongs to. The API will serve the summary
    // to a reader whose active project is another one, and this screen
    // then refuses to show it — correctly, since its citations are this
    // project's — so the link says which project it means.
    if (projectId) params.set('p', projectId);
    const query = params.toString();
    return `${BUSINESS_ROOT}/summaries/${q(discoveryId)}${query ? `?${query}` : ''}`;
  },

  reports: `${BUSINESS_ROOT}/reports`,
  /** A new project: files or a data source, then the workspace sets it up. */
  newProject: `${BUSINESS_ROOT}/new-project`,
  projectSetup: (projectId: string) => `${BUSINESS_ROOT}/new-project/${q(projectId)}`,
  settings: `${BUSINESS_ROOT}/settings`,
  settingsPreferences: `${BUSINESS_ROOT}/settings/preferences`,
  /** What Ask and the person's bots know about them (#555). */
  profile: `${BUSINESS_ROOT}/profile`,
  /** The deferred calibration offer, from Home. */
  profileCalibrate: `${BUSINESS_ROOT}/profile?calibrate=1`,

  /** Where a route outside the business view's subset lands. */
  /**
   * A full-view admin page in Settings: a project's at the same path under
   * /b/settings, the deployment's (already under /settings) under /b.
   */
  settingsPage: (fullViewPath: string) =>
    fullViewPath.startsWith('/settings/')
      ? `${BUSINESS_ROOT}${fullViewPath}`
      : `${BUSINESS_ROOT}/settings${fullViewPath}`,

  needsFullView: (from: string) =>
    `${BUSINESS_ROOT}/needs-full-view${from ? `?from=${q(from)}` : ''}`,
};

/** Where a full-dashboard path leads when the reader is in business mode. */
/**
 * The full view's admin pages that the business view shows in Settings
 * (24 Dec 2026), each at its own path there. One segment per entry, `*`
 * for an id. Project creation, learning sessions, fine-tuning and the
 * playbook library are not here: they stay in the full view.
 */
const SETTINGS_PAGES: string[][] = [
  'projects/*/settings',
  'projects/*/settings/insight-scoring',
  'projects/*/settings/schema-editor',
  'projects/*/settings/web-tools',
  'projects/*/data-sources',
  'projects/*/sources',
  'projects/*/discovery-scope',
  'projects/*/schedules',
  'projects/*/prompts',
  'projects/*/prompts/history',
  'projects/*/integrations',
  'projects/*/access',
  'projects/*/governance',
  'projects/*/audit',
  'projects/*/questions',
  'projects/*/ledger',
  'projects/*/features/*',
  'settings/roles',
  'settings/usage',
  'settings/usage/person',
  'settings/usage/conversations/*',
  'settings/license',
  'settings/diagnostics',
].map((pattern) => pattern.split('/'));

/** Whether a full-view path is one of the pages Settings shows. */
export function isSettingsPage(pathname: string): boolean {
  const parts = segments(pathname);
  if (parts[0] === 'projects' && parts[1] === 'new') return false;
  return SETTINGS_PAGES.some(
    (pattern) => pattern.length === parts.length && pattern.every((p, i) => p === '*' || p === parts[i]),
  );
}

/**
 * The full view's address for a Settings page, or null: what a business
 * address under /b/settings/ was mirrored from.
 */
export function fullViewPathOfSettings(pathname: string): string | null {
  if (!pathname.startsWith(`${BUSINESS_ROOT}/settings/`)) return null;
  const full = pathname.startsWith(`${BUSINESS_ROOT}/settings/projects/`)
    ? pathname.slice(`${BUSINESS_ROOT}/settings`.length)
    : pathname.slice(BUSINESS_ROOT.length);
  return isSettingsPage(full) ? full : null;
}

export interface BusinessDestination {
  /** The /b path to go to. */
  url: string;
  /**
   * The project the original path named, when it named one. The caller makes
   * it the active project — otherwise a colleague's link to project B would
   * render project A's findings under project B's URL.
   */
  projectId?: string;
  /**
   * True when the path has a business-view equivalent. False means the reader
   * asked for something the business view does not serve, and [url] is the
   * page that explains that and offers the full view back.
   */
  mapped: boolean;
}

/** The path segments of a URL path, with empty ones dropped. */
function segments(pathname: string): string[] {
  return pathname.split('/').filter(Boolean);
}

/** Keeps one named query parameter, if present, for the mapped destination. */
function carry(search: string, ...names: string[]): string {
  if (!search) return '';
  const from = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const kept = new URLSearchParams();
  for (const name of names) {
    const value = from.get(name);
    if (value) kept.set(name, value);
  }
  const out = kept.toString();
  return out ? `?${out}` : '';
}

/**
 * The business screen that answers the same question as [pathname], or the
 * explanation page when there is none.
 *
 * [search] is the original query string (with or without its leading "?").
 * Parameters are carried over only where the business screen means the same
 * thing by them; everything else is dropped rather than passed to a screen
 * that would ignore it.
 */
export function businessDestination(pathname: string, search = ''): BusinessDestination {
  const parts = segments(pathname);
  const explain = (): BusinessDestination => ({
    url: businessRoutes.needsFullView(
      pathname + (search ? (search.startsWith('?') ? search : `?${search}`) : ''),
    ),
    mapped: false,
  });

  // The project list is the business view's own home, which opens on the
  // active project and offers the chooser when there is none.
  if (parts.length === 0) return { url: businessRoutes.home, mapped: true };

  // The profile is the person's, not the project's, and the same in both views.
  if (parts.length === 2 && parts[0] === 'settings' && parts[1] === 'profile') {
    return { url: businessRoutes.profile, mapped: true };
  }

  // An admin page has a twin in Settings, at the same path there, and the
  // query goes with it: a tab, a date range, a person on the Usage page.
  const query = search ? (search.startsWith('?') ? search : `?${search}`) : '';
  const projectOf = parts[0] === 'projects' ? parts[1] : undefined;
  if (isSettingsPage(pathname)) {
    return { url: businessRoutes.settingsPage(pathname) + query, projectId: projectOf, mapped: true };
  }
  // The Playbook's "edit by chat" is the Assistant on the playbook surface:
  // part of the Playbook page, so it comes to Settings with it.
  if (parts.length === 3 && projectOf && parts[2] === 'ask'
    && new URLSearchParams(query.slice(1)).get('surface') === 'playbook') {
    return { url: businessRoutes.settingsPage(pathname) + query, projectId: projectOf, mapped: true };
  }

  if (parts[0] !== 'projects' || parts.length < 2) return explain();
  const projectId = parts[1];
  // /projects/new creates a project: a write, and not a project id.
  if (projectId === 'new') return explain();

  const rest = parts.slice(2);
  switch (rest.length) {
    case 0:
      return { url: businessRoutes.home, projectId, mapped: true };
    case 1:
      switch (rest[0]) {
        case 'insights':
          return { url: businessRoutes.insights, projectId, mapped: true };
        case 'recommendations':
          return { url: businessRoutes.recommendations, projectId, mapped: true };
        case 'search': {
          // The project rides along, as it does on a search run here: the
          // link named project A, and a reader who switches to B must not
          // have A's words re-submitted — and recorded — against B.
          const asked = new URLSearchParams(
            search.startsWith('?') ? search.slice(1) : search,
          ).get('q');
          return {
            url: asked ? businessRoutes.searchFor(asked, projectId) : businessRoutes.search,
            projectId,
            mapped: true,
          };
        }
        case 'ask': {
          // ?surface=playbook is the Playbook editor — a write surface the
          // business view does not serve, on the same route as Ask.
          const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
          if (params.get('surface') === 'playbook') return explain();
          const question = params.get('q');
          return {
            url: question ? businessRoutes.askQuestion(question) : businessRoutes.threads,
            projectId,
            mapped: true,
          };
        }
        case 'lists':
          return { url: businessRoutes.lists, projectId, mapped: true };
        case 'exec-summaries':
          return { url: businessRoutes.summaries, projectId, mapped: true };
        case 'reports':
          return { url: businessRoutes.reports, projectId, mapped: true };
        default:
          return explain();
      }
    case 2:
      if (rest[0] === 'lists') {
        return { url: businessRoutes.list(rest[1]), projectId, mapped: true };
      }
      return explain();
    case 3:
      // /projects/{id}/discoveries/{runId}/executive-summary
      if (rest[0] === 'discoveries' && rest[2] === 'executive-summary') {
        return {
          url: businessRoutes.summary(rest[1]) + carry(search, 'version', 'page'),
          projectId,
          mapped: true,
        };
      }
      return explain();
    case 4: {
      // /projects/{id}/discoveries/{runId}/{insights|recommendations}/{findingId}
      if (rest[0] !== 'discoveries') return explain();
      // The run rides along. A discovery writes its findings twice — into
      // the run, and then into the standalone collections this view reads
      // — and the second write is not fatal to the first. A finding that
      // only made it into the run opens from the full view's link and
      // nowhere else, so the business detail keeps the run id and offers
      // that address when it cannot find the document.
      const run = `?run=${q(rest[1])}`;
      if (rest[2] === 'insights') {
        return { url: businessRoutes.insight(rest[3]) + run, projectId, mapped: true };
      }
      if (rest[2] === 'recommendations') {
        return { url: businessRoutes.recommendation(rest[3]) + run, projectId, mapped: true };
      }
      return explain();
    }
    default:
      return explain();
  }
}

/** Whether a path is inside the business view. */
export function isBusinessPath(pathname: string): boolean {
  return pathname === BUSINESS_ROOT || pathname.startsWith(`${BUSINESS_ROOT}/`);
}

/**
 * [raw] as a path this app can redirect to, or null.
 *
 * The switch endpoint takes its destination from a form field, so this is the
 * open-redirect guard: only a path on this origin is allowed. "//host" and
 * "/\host" are protocol-relative URLs that browsers follow off-site, which is
 * why a single leading slash is not enough on its own.
 */
export function safeInternalPath(raw: string): string | null {
  if (!raw.startsWith('/')) return null;
  if (raw.startsWith('//') || raw.startsWith('/\\')) return null;
  // A control character can split a header or smuggle a second URL past a
  // naive parser; a path with one is never one of ours.
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

/**
 * The address to land on when the reader picks [picked] from the switcher,
 * or null when the one they are on already fits.
 *
 * A question (`q`) and the project it was typed in (`p`) belong to the link
 * that carried them. A reader who moves to another project is not asking
 * that question again — running a search somewhere else answers a different
 * question with the same words, and on the Ask screen it would send the
 * previous project's question to this one. And `p` left in the address is an
 * instruction the screen honours on sight, which pulled the reader straight
 * back to the project they had just left.
 *
 * Read off `window.location` because this is answered in a click handler,
 * where the live address is the thing that knows.
 */
export function addressAfterSwitch(picked: string): string | null {
  if (typeof window === 'undefined') return null;
  // A project's page in Settings names the project in its path: the same
  // page, for the project picked. Its query belonged to the last one (a
  // data source, a conversation), so it stays behind.
  const parts = segments(window.location.pathname);
  if (parts[0] === 'b' && parts[1] === 'settings' && parts[2] === 'projects' && parts[3]) {
    if (parts[3] === picked) return null;
    const page = parts.slice(4);
    // The playbook's chat is about one data source of the project being left.
    const kept = page[0] === 'ask' ? ['prompts'] : page;
    return `${BUSINESS_ROOT}/settings/projects/${q(picked)}${kept.length ? `/${kept.join('/')}` : ''}`;
  }
  const params = new URLSearchParams(window.location.search);
  const named = params.get('p');
  // A question survives only into the project the address names — which is
  // the reader picking, by hand, the project a link was for. One with no
  // project named is still a question asked somewhere else: dropped too, or
  // the switch re-submits those words, and records them, against the
  // project just opened.
  // The finding a chat is anchored to belongs to the project it was found
  // in. Carried into another project the composer still says it is asking
  // about it, while the server drops a seed it cannot resolve there — an
  // answer presented as grounded in a finding it never saw.
  const seeded = params.has('seed_type') || params.has('seed_id');
  // One THING in one project — a conversation, a finding, a saved list —
  // is stale the moment the reader opens another project, even with
  // nothing else in the address: its id means nothing there, so the
  // screen remounts, asks the new project for it and is told it does not
  // exist. Not when the address names the project BEING opened: that is
  // a link being honoured, and the thing is its own.
  const leaving = scopedPath(window.location.pathname) !== null && named !== picked;
  // A learning session's id (a bot's "See all") belongs to one project too.
  const stale = leaving || (named ? named !== picked : params.has('q') || params.has('run') || seeded);
  if (!stale) return null;
  params.delete('p');
  params.delete('q');
  params.delete('run');
  params.delete('seed_type');
  params.delete('seed_id');
  const query = params.toString();
  // The list rather than the conversation: the chat would otherwise
  // remount and ask the new project for a session it has never heard of.
  // To the list it belongs to, which is the same question asked of the
  // project the reader has just opened.
  const path = leaving
    ? (scopedPath(window.location.pathname) as string)
    : window.location.pathname;
  return query ? `${path}?${query}` : path;
}

/**
 * Where to go instead when [pathname] addresses one thing inside one
 * project, or null when it addresses something a project switch can keep.
 *
 * A blank chat belongs to nobody yet, and a list screen, a search or the
 * home all ask the same question of whichever project is open.
 */
function scopedPath(pathname: string): string | null {
  const parts = segments(pathname);
  if (parts.length !== 3 || parts[0] !== 'b') return null;
  const [, section, id] = parts;
  if (section === 'threads') return id === NEW_THREAD_ID ? null : `${BUSINESS_ROOT}/threads`;
  if (section === 'insights') return businessRoutes.insights;
  if (section === 'recommendations') return businessRoutes.recommendations;
  if (section === 'lists') return businessRoutes.lists;
  // A bot belongs to one project; "new" is the page that makes one.
  if (section === 'bots') return id === 'new' ? null : businessRoutes.bots;
  // A Team Bot is one of this project's topics: the feed is the next best.
  if (section === 'team') return businessRoutes.home;
  // A summary names its run, and the summaries screen opens the newest
  // the project has — which is what a reader who has just switched is
  // looking for.
  if (section === 'summaries') return businessRoutes.summaries;
  return null;
}

