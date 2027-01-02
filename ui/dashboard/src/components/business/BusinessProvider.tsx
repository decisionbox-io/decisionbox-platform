'use client';

// The business view's shared state (#519): the active project, the findings
// loaded for it, this reader's conversations, and who they are.
//
// One provider rather than per-screen fetching, because the sidebar needs the
// same numbers the home does — the insight alert badge and the recommendation
// count are on screen on every destination — and the mobile client resolves
// them the same way, through providers the drawer and the home both watch.
// Fetching them per screen would mean the sidebar's badge and the home's tile
// could disagree.
//
// Everything here is a READ. The business view's only writes are the reader's
// own shelf (bookmarks, read marks), which go through the dashboard's existing
// read-state store and lists API, and asking — which the chat panel owns.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { api, type AskSession, type Me } from '@/lib/api';
import {
  EMPTY_SET,
  NO_FINDINGS,
  followedBy,
  type FindingSet,
} from '@/lib/business/finding-set';
import type { FindingKind, ProjectDoc } from '@/lib/business/finding';
import {
  FINDINGS_PAGE_SIZE,
  errorMessage,
  fetchFindingsPage,
} from '@/lib/business/findings-api';
import {
  forgetBusinessProjectId,
  isProjectId,
  rememberBusinessProjectId,
} from '@/lib/business/project-store';
import { linkParamsSpent } from '@/lib/business/link-scope';

/**
 * How many conversations are read for the sidebar, the home's recents and the
 * Chats screen — one request, as on the phone, which reads one page and does
 * not offer older ones either (`thread_list_screen.dart`). The screen says
 * "the most recent N" rather than N when the server filled the page, because
 * then N is a floor and not a total.
 */
export const THREAD_LIMIT = 30;

/**
 * The project this TAB is reading, for code that has to know after its own
 * component is gone — a late answer resolving into a screen the reader has
 * navigated away from, or one the shell has remounted under them.
 *
 * Module scope on purpose: it is a fact about this document, and neither
 * React state (gone with the component) nor the cookie (shared with every
 * other tab, which can be on another project) can say it.
 */
let activeProject: string | null = null;

/** The project this tab is reading. See `activeProject`. */
export function currentTabProject(): string | null {
  return activeProject;
}

/**
 * The HTTP status behind a failed request, or 0 when there was not one — a
 * network failure, an abort, a thrown TypeError. Read off the error rather
 * than through `instanceof`, because the question here is only "what did the
 * server say", and a catch block that can itself throw is worse than useless.
 */
function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : 0;
}

export interface BusinessContextValue {
  /** The project everything on screen is scoped to, or null when none is picked. */
  projectId: string | null;
  project: ProjectDoc | null;
  projects: ProjectDoc[];
  projectsLoading: boolean;
  projectsError: string | null;
  selectProject: (id: string) => void;
  reloadProjects: () => void;

  insights: FindingSet;
  recommendations: FindingSet;
  /** Either list still on its way — for a screen that shows both. */
  findingsLoading: boolean;
  /** Whichever list failed, for a screen that shows both. */
  findingsError: string | null;
  /** The failure for one kind — the list screens ask about their own. */
  errorFor: (kind: FindingKind) => string | null;
  /** Repeats the request that failed for [kind] — the refresh or the page. */
  retryFor: (kind: FindingKind) => void;
  /**
   * Whether ONE kind is still on its way. The two are separate requests, so a
   * slow insights read must not hold a finished recommendations list behind a
   * skeleton.
   */
  loadingFor: (kind: FindingKind) => boolean;
  loadMore: (kind: FindingKind) => void;
  reloadFindings: () => void;

  threads: AskSession[] | null;
  threadsError: string | null;
  reloadThreads: () => void;

  me: Me | null;
  /** False until /me has answered, so a screen can hold off on saying who. */
  identityResolved: boolean;
  /**
   * Whether this deployment signs people in. A no-auth deployment resolves
   * every caller as `anonymous`, so there every list is one shared shelf and
   * one colleague opening a finding marks it read for everybody — which the
   * screens say rather than promising privacy they cannot deliver.
   */
  signedIn: boolean;
  /**
   * The deployment ANSWERED that this caller is anonymous — which is not the
   * same as /me never answering. A screen that says "shared with everyone"
   * on an unresolved identity tells a signed-in reader their saved findings
   * are public, so the two cases have to be separable.
   */
  isAnonymous: boolean;
}

const EMPTY: BusinessContextValue = {
  projectId: null,
  project: null,
  projects: [],
  projectsLoading: true,
  projectsError: null,
  selectProject: () => {},
  reloadProjects: () => {},
  insights: EMPTY_SET,
  recommendations: EMPTY_SET,
  findingsLoading: false,
  findingsError: null,
  errorFor: () => null,
  retryFor: () => {},
  loadingFor: () => false,
  loadMore: () => {},
  reloadFindings: () => {},
  threads: null,
  threadsError: null,
  reloadThreads: () => {},
  me: null,
  identityResolved: false,
  signedIn: false,
  isAnonymous: false,
};

const BusinessContext = createContext<BusinessContextValue>(EMPTY);

export function useBusiness(): BusinessContextValue {
  return useContext(BusinessContext);
}

/** How many times a project outside the list's page is asked for. */
const PROBE_TRIES = 4;
/** The first wait between those attempts; it doubles each time. */
const PROBE_BACKOFF_MS = 1000;

export function BusinessProvider({
  initialProjectId,
  children,
}: {
  /** The active project from the cookie, read on the server so the first paint
   *  is already the right project. */
  initialProjectId: string | null;
  children: ReactNode;
}) {
  const [projectId, setProjectId] = useState<string | null>(
    isProjectId(initialProjectId) ? initialProjectId : null,
  );
  // A project NAMED IN THE ADDRESS. A full page load gets the project from
  // the cookie, read on the server; a client-side navigation into the
  // middleware's redirect does not, because that layout never runs again,
  // and the destination rendered the project the reader was already in.
  //
  // `AddressProject` below OPENS it rather than this deriving it: an
  // override that lasts only while `p` is in the address is not a
  // selection — it does not survive the next navigation, it never reaches
  // the cookie, and it leaves the previous project's findings and
  // conversations on screen under the new project's name, because nothing
  // cleared them. Spent parameters are not instructions: see `link-scope`.
  const addressParams = useSearchParams();
  const named = addressParams.get('p');
  // Asked FIRST, and whatever the address holds: this is also how a spend
  // is retired — it forgets as soon as it is asked about a different
  // address. Behind a `named &&` short-circuit it was never asked on the
  // stripped address that follows a switch, so the spend outlived the
  // switch and suppressed a Back that should have restored the project
  // the earlier entry named.
  const spent = linkParamsSpent(addressParams.toString());
  const namedProject = !spent && named && isProjectId(named) ? named : null;
  const [projects, setProjects] = useState<ProjectDoc[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  // A project asked for by cookie or by link that the list does not contain,
  // and what the server said when it was asked for by id: the document when
  // this reader may open it, null when it refused. See `probed` below.
  const [probe, setProbe] = useState<{ id: string; project: ProjectDoc | null } | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [identityResolved, setIdentityResolved] = useState(false);

  const [insights, setInsights] = useState<FindingSet>(EMPTY_SET);
  const [recommendations, setRecommendations] = useState<FindingSet>(EMPTY_SET);
  // Per kind, because they are two endpoints and two screens: Insights
  // failing says nothing about Recommendations.
  // Which request a kind's error came from, so Retry repeats THAT one: a
  // refresh that failed while rows were already on screen was retried as
  // "load the next page", which asked for the wrong offset — or, on a
  // complete set, did nothing at all.
  const [errorFrom, setErrorFrom] = useState<Record<FindingKind, 'reload' | 'more'>>({
    insight: 'reload',
    recommendation: 'reload',
  });
  const [errors, setErrors] = useState<Record<FindingKind, string | null>>({
    insight: null,
    recommendation: null,
  });
  const [threads, setThreads] = useState<AskSession[] | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);

  // Bumped to re-run a load without changing what is being loaded.
  const [findingsNonce, setFindingsNonce] = useState(0);
  const [threadsNonce, setThreadsNonce] = useState(0);
  const [projectsNonce, setProjectsNonce] = useState(0);

  // The page request in flight for each kind, as "{project}:{generation}"
  // — the same scope the response guard uses. Keyed by kind alone, a
  // reader who asked for more insights in one project and switched before
  // it settled found Load more doing nothing in the project they had just
  // opened, until the old request finished.
  const loadingMoreRef = useRef<Record<FindingKind, string | null>>({
    insight: null,
    recommendation: null,
  });
  // The project a late response has to match to be allowed to land, and
  // which load of it: both are read outside render, by the guards below.
  const projectIdRef = useRef<string | null>(null);
  const generationRef = useRef(0);

  // --- Projects -----------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    api
      .listProjects()
      .then((list) => {
        if (cancelled) return;
        setProjects((list ?? []) as ProjectDoc[]);
        setProjectsError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // NOT an empty list. Treating a failed read as "this deployment has
        // no projects" would invalidate the active project and delete its
        // cookie, so even a reload after the API recovered would have lost
        // the selection the reader arrived with.
        setProjectsError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [projectsNonce]);

  // A project the list does not hold is not necessarily gone. `listProjects`
  // answers with the 50 newest this reader can open, so a project older than
  // that is simply not on the page — and dropping it would make a colleague's
  // link, or the cookie of a reader who works in it every day, unopenable.
  //
  // So it is asked for by id, once, and only the server's refusal drops it.
  const missing = Boolean(projects && projectId && !projects.some((p) => p.id === projectId));
  const probedRef = useRef<string | null>(null);
  // How many times this project has been asked for, and what makes the
  // next attempt happen. Without the second, "asked again on the next
  // attempt" described an attempt that never came: nothing in this
  // effect's dependencies changes, so one timeout left the sidebar saying
  // "No project" — over a project the screens were happily querying —
  // until the reader reloaded the page.
  const probeTries = useRef<{ id: string; tries: number }>({ id: '', tries: 0 });
  const [probeAttempt, setProbeAttempt] = useState(0);
  useEffect(() => {
    if (!missing || !projectId || probedRef.current === projectId) return;
    probedRef.current = projectId;
    const tries = probeTries.current.id === projectId ? probeTries.current.tries : 0;
    probeTries.current = { id: projectId, tries: tries + 1 };
    let cancelled = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    api
      .getProject(projectId)
      .then((doc) => {
        settled = true;
        // Guarded like the failure below: two projects outside the list's
        // page, opened in turn, and the FIRST lookup answering last wrote
        // its project over the one the reader is in — the sidebar then
        // said "No project" about a project every screen was using.
        if (cancelled) return;
        setProbe({ id: projectId, project: (doc ?? null) as ProjectDoc | null });
      })
      .catch((error: unknown) => {
        settled = true;
        if (cancelled) return;
        // Only a definitive answer drops the project. A gateway, a timeout or
        // a 5xx says nothing about whether this reader may open it, and
        // treating it as "gone" clears the cookie — so even a reload after
        // the API recovered would have lost the selection.
        const status = statusOf(error);
        if (status === 401 || status === 403 || status === 404) {
          setProbe({ id: projectId, project: null });
          return;
        }
        // Retryable, so it is retried — a few times, backing off, and then
        // left alone. Still never answered as "gone".
        probedRef.current = null;
        if (tries + 1 >= PROBE_TRIES) return;
        timer = setTimeout(() => setProbeAttempt((n) => n + 1), PROBE_BACKOFF_MS * 2 ** tries);
      });
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      // An unfinished lookup leaves nothing behind. Keeping the marker
      // meant a reader who left an older project while it was in flight
      // and came back by link got no second attempt: "No project" in the
      // sidebar, and everything that needs the project hidden, until a
      // reload.
      if (!settled) probedRef.current = null;
    };
  }, [missing, projectId, probeAttempt]);
  // What the probe came back with FOR THE PROJECT ASKED FOR. A stale answer
  // about the previous selection decides nothing about this one.
  const probed = probe && probe.id === projectId ? probe : null;

  // A cookie can name a project that has been deleted, or one this reader can
  // no longer open. Resolved during render rather than corrected by an effect,
  // so no screen ever renders against a project that is already known to be
  // gone: while the list is unknown the cookie is trusted, a selection the
  // server has refused is dropped, and a deployment with exactly one project
  // picks it — a chooser offering one choice is a click that answers nothing.
  const resolvedProjectId = useMemo(() => {
    if (projects === null) return projectId;
    if (projectId) {
      // A project was asked for. Either it is there, or the answer is none —
      // never a different one: a link to project B's insights showing
      // project A's findings is worse than a chooser.
      if (projects.some((p) => p.id === projectId)) return projectId;
      // Off the first page: trusted while it is being asked for, and kept
      // only if the server serves it.
      return !probed || probed.project ? projectId : null;
    }
    // Nothing was asked for, and there is exactly one to ask for. A chooser
    // offering one choice is a click that answers nothing.
    return projects.length === 1 ? projects[0].id : null;
  }, [projects, projectId, probed]);

  // Read by the late-response guards below, which run outside render. Set in
  // an effect, not during render — a ref written while rendering is not
  // guaranteed to be the one a concurrent render commits.
  useEffect(() => {
    projectIdRef.current = resolvedProjectId;
    activeProject = resolvedProjectId;
    generationRef.current += 1;
  }, [resolvedProjectId]);
  // A reload of the findings is a new generation too: the set a page in
  // flight was built from is gone.
  useEffect(() => {
    generationRef.current += 1;
  }, [findingsNonce]);

  // The cookie follows what was resolved. An effect, because writing a cookie
  // is an external system — and only that: nothing here feeds back into React
  // state.
  useEffect(() => {
    if (projects === null) return;
    if (resolvedProjectId) {
      if (resolvedProjectId !== initialProjectId) rememberBusinessProjectId(resolvedProjectId);
    } else if (projectId || initialProjectId) {
      forgetBusinessProjectId();
    }
  }, [projects, resolvedProjectId, projectId, initialProjectId]);

  const selectProject = useCallback(
    (id: string) => {
      if (!isProjectId(id) || id === resolvedProjectId) {
        // Picking the project that is already active is a no-op. Clearing the
        // sets would blank every screen, and the loading effects — keyed on
        // the resolved id — would not re-run to fill them again.
        return;
      }
      rememberBusinessProjectId(id);
      setProjectId(id);
      // A different project is a different set of findings and
      // conversations — and a different set of things that can go wrong, so
      // the last project's failure does not follow the reader here.
      setInsights(EMPTY_SET);
      setRecommendations(EMPTY_SET);
      setThreads(null);
      // And the failure that belonged to the project being left: the Ask
      // list was showing one project's error, with a retry button, over
      // another project's conversations while they were still loading.
      setThreadsError(null);
      setErrors({ insight: null, recommendation: null });
    },
    [resolvedProjectId],
  );

  // --- Identity -----------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    api
      .getMe()
      .then((principal) => {
        if (cancelled) return;
        setMe(principal ?? null);
      })
      // A deployment with no identity endpoint, or a failed call, is not a
      // signed-in reader — which is what the screens that ask need to know.
      .catch(() => {
        if (!cancelled) setMe(null);
      })
      .finally(() => {
        if (!cancelled) setIdentityResolved(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // --- Findings -----------------------------------------------------------
  useEffect(() => {
    if (!resolvedProjectId) return;
    let cancelled = false;
    // Settled, not all: the two are different endpoints and different
    // screens. One failing used to discard the other's page, so a bad
    // recommendations read left the Insights screen reporting a failure and
    // showing nothing it had already fetched.
    const load = (kind: FindingKind, apply: (set: FindingSet) => void) =>
      fetchFindingsPage(resolvedProjectId, kind)
        .then((page) => {
          if (cancelled) return;
          apply(
            followedBy(EMPTY_SET, page.findings, {
              complete: page.rowsReturned < FINDINGS_PAGE_SIZE,
              consumed: page.rowsReturned,
              unreadable: page.unreadable,
            }),
          );
          setErrors((current) => ({ ...current, [kind]: null }));
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          // Left as "nothing loaded yet" rather than "known empty": a failed
          // read must not render as a project with no findings.
          setErrorFrom((current) => ({ ...current, [kind]: 'reload' }));
          setErrors((current) => ({ ...current, [kind]: errorMessage(error) }));
        });

    void Promise.all([load('insight', setInsights), load('recommendation', setRecommendations)]);
    return () => {
      cancelled = true;
    };
  }, [resolvedProjectId, findingsNonce]);

  const loadMore = useCallback(
    (kind: FindingKind) => {
      if (!resolvedProjectId) return;
      const current = kind === 'insight' ? insights : recommendations;
      if (current.complete) return;
      const setter = kind === 'insight' ? setInsights : setRecommendations;
      // The project this page was asked for, AND which load it belongs to. A
      // reader can switch projects while it is in flight, and neither the
      // page nor its failure may land on the project they switched to — it
      // would append one project's findings to another's, or restore the old
      // set over the new one.
      //
      // The generation is the second half of that: switching away and back
      // before the request settles leaves the project id matching again,
      // while the set it was built from has been replaced. Without it the
      // old page overwrites the fresh one.
      const forProject = resolvedProjectId;
      const forGeneration = generationRef.current;
      const stale = () => forProject !== projectIdRef.current || forGeneration !== generationRef.current;
      // One page at a time per kind FOR THIS PROJECT AND THIS LOAD; a
      // request from before a switch holds nothing here.
      const lock = `${forProject}:${forGeneration}`;
      if (loadingMoreRef.current[kind] === lock) return;
      loadingMoreRef.current[kind] = lock;
      setter({ ...current, loadingMore: true });
      fetchFindingsPage(forProject, kind, current.consumed)
        .then((page) => {
          if (stale()) return;
          setErrors((current) => ({ ...current, [kind]: null }));
          setter(
            followedBy(current, page.findings, {
              complete: page.rowsReturned < FINDINGS_PAGE_SIZE,
              consumed: current.consumed + page.rowsReturned,
              unreadable: page.unreadable,
            }),
          );
        })
        .catch((error: unknown) => {
          if (stale()) return;
          setter({ ...current, loadingMore: false });
          setErrorFrom((previous) => ({ ...previous, [kind]: 'more' }));
          setErrors((previous) => ({ ...previous, [kind]: errorMessage(error) }));
        })
        .finally(() => {
          // Released only by the request that took it: a late one must not
          // unlock the page the reader is waiting for now.
          if (loadingMoreRef.current[kind] === lock) loadingMoreRef.current[kind] = null;
        });
    },
    [resolvedProjectId, insights, recommendations],
  );

  // --- Conversations ------------------------------------------------------
  useEffect(() => {
    if (!resolvedProjectId) return;
    let cancelled = false;
    api
      .listAskSessions(resolvedProjectId, THREAD_LIMIT)
      .then((sessions) => {
        if (cancelled) return;
        setThreads(sessions ?? []);
        setThreadsError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setThreads([]);
        setThreadsError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedProjectId, threadsNonce]);

  const value = useMemo<BusinessContextValue>(() => {
    const page = projects ?? [];
    // A project read by id belongs in the switcher too, or the reader would
    // see every project except the one they are in.
    const offPage = probed?.project ?? null;
    const list = offPage && !page.some((p) => p.id === offPage.id) ? [...page, offPage] : page;
    return {
      projectId: resolvedProjectId,
      project: list.find((p) => p.id === resolvedProjectId) ?? null,
      projects: list,
      projectsLoading: projects === null,
      projectsError,
      selectProject,
      reloadProjects: () => setProjectsNonce((n) => n + 1),
      // No project picked means a KNOWN-empty set, not "still loading":
      // the home shows the chooser, and nothing else has anything to read.
      insights: resolvedProjectId ? insights : NO_FINDINGS,
      recommendations: resolvedProjectId ? recommendations : NO_FINDINGS,
      // Derived rather than a flag an effect has to keep in step: a project is
      // loading exactly while it has a project, no page has arrived and
      // nothing has failed.
      findingsLoading:
        Boolean(resolvedProjectId)
        && ((insights.pages === 0 && errors.insight === null)
          || (recommendations.pages === 0 && errors.recommendation === null)),
      findingsError: errors.insight ?? errors.recommendation,
      errorFor: (kind: FindingKind) => errors[kind],
      retryFor: (kind: FindingKind) => {
        if (errorFrom[kind] === 'more') {
          loadMore(kind);
          return;
        }
        setErrors({ insight: null, recommendation: null });
        setFindingsNonce((n) => n + 1);
      },
      loadingFor: (kind: FindingKind) => {
        const set = kind === 'insight' ? insights : recommendations;
        return Boolean(resolvedProjectId) && set.pages === 0 && errors[kind] === null;
      },
      loadMore,
      reloadFindings: () => {
        setErrors({ insight: null, recommendation: null });
        setFindingsNonce((n) => n + 1);
      },
      threads: resolvedProjectId ? threads : null,
      threadsError,
      reloadThreads: () => setThreadsNonce((n) => n + 1),
      me,
      identityResolved,
      signedIn: Boolean(me && me.sub && me.sub !== 'anonymous'),
      isAnonymous: me?.sub === 'anonymous',
    };
  }, [
    errorFrom,
    resolvedProjectId,
    projects,
    probed,
    projectsError,
    selectProject,
    insights,
    recommendations,
    errors,
    loadMore,
    threads,
    threadsError,
    me,
    identityResolved,
  ]);

  // NOTHING project-scoped is mounted while the address names a project
  // that is not open yet. `AddressProject` opens it in an effect, which
  // runs after its siblings have rendered — and every screen asks for
  // its data as soon as it exists, so a link to project B rendered under
  // A's id fetched B's screen from A, and then again from B. A saved
  // list's rows came from the wrong project; a finding's page wrote the
  // wrong project's "where you were" marker.
  //
  // One render, because `selectProject` is a state change: the next one
  // has the project. Held here rather than screen by screen, so a screen
  // added later cannot forget.
  const awaitingLink = Boolean(namedProject) && namedProject !== resolvedProjectId;

  return (
    <BusinessContext.Provider value={value}>
      <AddressProject named={namedProject} />
      {awaitingLink ? null : children}
    </BusinessContext.Provider>
  );
}

/**
 * Opens the project the address names, if it is not the one open.
 *
 * A component rather than an effect in the provider, and not because of
 * where the code reads better: selecting a project is a state change, and
 * this is the same shape every screen that honours a link already uses —
 * ask the context, and leave the provider's own state machine with one way
 * in. Opening it properly is what makes it stick: the cookie is written,
 * the previous project's findings and conversations are cleared, and the
 * selection survives the next navigation taking `p` out of the address.
 */
function AddressProject({ named }: { named: string | null }) {
  const { projectId, selectProject } = useBusiness();
  useEffect(() => {
    if (!named || named === projectId) return;
    selectProject(named);
  }, [named, projectId, selectProject]);
  return null;
}
