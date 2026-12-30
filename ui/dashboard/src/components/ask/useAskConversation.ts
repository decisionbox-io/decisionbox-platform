'use client';

// The Ask conversation, without a presentation (#519).
//
// Everything a chat screen has to DO — ask a turn, follow the async
// data-query path (202 → turn_id → durable cursor poll), resume a turn across
// a reload, hydrate a stored conversation, open one by id, start a blank one,
// delete one — lives here, so the two screens that show a conversation can
// look completely different and still be the same conversation.
//
// The full view's `ChatPanel` is one of them. The business view's thread
// screen (#519) is the other: it mirrors the mobile client, which renders a
// conversation as bubbles rather than as the dashboard's rows, and shows
// neither the tool-event transcript nor the model. Those are presentation
// decisions; none of them belongs in here.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  askErrorMessage,
  type AskSession,
  type AskSessionSource,
  type SearchResultItem,
  type SeedContext,
} from '@/lib/api';
import { askApi, pollTurn, isDataQueryStart, type Proposal, type ToolEvent } from '@/lib/ask-api';
import { bsonToPlain } from '@/lib/bson';

/**
 * How many times a conversation named in the address is asked for before it
 * is called unreadable, and how long between tries. Two tries and a beat:
 * enough to ride out a dropped connection, short enough that a reader is not
 * left looking at a spinner.
 */
const OPEN_SESSION_ATTEMPTS = 3;
const OPEN_SESSION_RETRY_MS = 700;

/** Which conversation this is: Ask, the Playbook editor, or one of the
 *  person's bots. */
export type ChatSurface = 'ask' | 'playbook' | 'bot';

export interface DisplayMessage {
  question: string;
  answer: string;
  sources: SearchResultItem[];
  model: string;
  timestamp: string;
  proposals: Proposal[];
  toolEvents?: ToolEvent[];
  status?: string;
  disposition?: string;
  turnId?: string;
  /** Who started the exchange when the person did not: a bot writing first
   *  ('bot_note'), a question they scheduled ('schedule'), or one of their
   *  alerts holding ('alert'). */
  origin?: 'bot_note' | 'schedule' | 'alert';
  /** What the person was replying to with this question: one of a bot's
   *  cards, by id and title. */
  replyTo?: { id: string; title: string };
}

/**
 * One resumable turn per project, not per conversation.
 *
 * Considered and kept: the mobile client stores exactly one too
 * (`active_turn_store.dart`, keyed by subject and project), and the full
 * view's drawer resumes "the project's in-flight turn" without knowing a
 * conversation id to look under. The cost is narrow — a second chat started
 * while the first is still answering overwrites the first's record, so
 * reopening it before the answer is saved shows the saved transcript
 * instead of the running turn — and the alternative rewrites resume for
 * both views to buy it.
 */
function activeTurnKey(projectId: string): string {
  return `db-ask-active-turn:${projectId}`;
}

export interface ActiveTurn { sessionId: string; turnId: string; question: string }

function rememberActiveTurn(projectId: string, t: ActiveTurn) {
  try { window.localStorage.setItem(activeTurnKey(projectId), JSON.stringify(t)); } catch { /* ignore */ }
}
function readActiveTurn(projectId: string): ActiveTurn | null {
  try {
    const raw = window.localStorage.getItem(activeTurnKey(projectId));
    return raw ? (JSON.parse(raw) as ActiveTurn) : null;
  } catch { return null; }
}
/**
 * Forgets the remembered turn — [turnId] when the caller knows which one
 * finished, so a turn completing late cannot delete the record a newer
 * conversation has written since. (One slot per project, see above.)
 */
function forgetActiveTurn(projectId: string, turnId?: string) {
  try {
    if (turnId && readActiveTurn(projectId)?.turnId !== turnId) return;
    window.localStorage.removeItem(activeTurnKey(projectId));
  } catch { /* ignore */ }
}

/**
 * Whether the server has DEFINITIVELY said this caller does not get that
 * conversation — as opposed to a blip, a gateway or an aborted request.
 *
 * The difference decides whether a remembered turn is dropped or retried, and
 * both wrong answers are bad: dropping on a 502 loses a running answer, and
 * retrying on a 404 leaves a conversation that is gone — or was never this
 * reader's, on a browser two people share — rendering its cached question as
 * though it were still being answered.
 */
function isRefused(error: unknown): boolean {
  // Read off the error rather than through `instanceof`: the question is only
  // what the server said, and a catch block that can itself throw — because
  // the class was not what this build imported — is worse than useless.
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 || status === 404 || status === 410;
}

// rememberPlaybookChip reads the Playbook's name off a proposal the turn
// produced, so the mode chip can name what is being edited without a second
// request. A turn that proposed nothing leaves the chip as it was.
function rememberPlaybookChip(
  proposals: Proposal[],
  set: (v: { pack: string } | null) => void,
) {
  for (const p of proposals) {
    const payload = bsonToPlain(p.payload) as { pack_slug?: unknown } | null;
    const slug = payload && typeof payload.pack_slug === 'string' ? payload.pack_slug : '';
    if (slug) {
      set({ pack: slug });
      return;
    }
  }
}

// toSearchItems maps a stored or polled answer's citations to the shape the
// chat renders. A web citation keeps its url and fetched_at, or it could not
// link out or say when it was read.
function toSearchItems(sources: AskSessionSource[] | undefined): SearchResultItem[] {
  return (sources || []).map(s => ({
    id: s.id, type: s.type as SearchResultItem['type'], name: s.name,
    score: s.score, severity: s.severity, analysis_area: s.analysis_area,
    description: s.description || '', discovery_id: s.discovery_id,
    discovered_at: '', url: s.url, fetched_at: s.fetched_at,
  }));
}

function hydrateSessionMessages(messages: AskSession['messages']): DisplayMessage[] {
  return messages.map(m => {
    const raw = ((m as unknown) as { tool_events?: ToolEvent[] }).tool_events;
    const toolEvents = raw && raw.length > 0
      ? raw.map(e => ({ ...e, output: bsonToPlain(e.output) }))
      : undefined;
    return {
      question: m.question,
      answer: m.answer,
      sources: toSearchItems(m.sources),
      model: m.model,
      timestamp: m.created_at,
      proposals: [],
      toolEvents,
      origin: m.origin,
      replyTo: m.reply_to,
    };
  });
}

export interface AskConversationOptions {
  projectId: string;
  /** Anchors a new conversation to an insight / recommendation. */
  seedContext?: SeedContext;
  /** Asked as soon as the conversation opens. */
  initialQuestion?: string;
  surface?: ChatSurface;
  /** The data source a Playbook conversation edits. */
  datasourceId?: string;
  /** Open this existing conversation instead of starting a blank one. */
  initialSessionId?: string;
  /** Resume the project's in-flight turn. False for an explicit new chat. */
  resumeInFlightTurn?: boolean;
  /** Keep the conversation list up to date (the caller shows one). */
  trackHistory?: boolean;
  /**
   * Name the Ask surface on every turn instead of omitting it.
   *
   * Omitting it is what every client did before surfaces existed, and the
   * server keeps such a follow-up on whatever surface the conversation was
   * created with. A screen that can be pointed at any conversation by id
   * (#519) wants the opposite: say what this screen is, and let the server
   * refuse a conversation that belongs somewhere else.
   */
  declareSurface?: boolean;
  /**
   * Put the question on screen the moment it is sent, rather than when the
   * answer comes back.
   *
   * A grounded answer can take a minute, and a screen that shows only
   * "Thinking…" for that minute has lost what the reader asked. The mobile
   * client echoes the question immediately (`_PendingTurn`), and the
   * business view follows it. Off by default: the dashboard's own panel has
   * always shown the pair together, and that is not this issue's to change.
   */
  echoQuestion?: boolean;
  /** Fired when a turn materialises a conversation. */
  onSessionCreated?: (sessionId: string) => void;
  /**
   * On a bot's conversation: one of its cards the next question replies to.
   * Sent with that question only; onReplySent says it went.
   */
  replyTo?: { id: string; title: string } | null;
  onReplySent?: () => void;
}

export function useAskConversation({
  projectId,
  seedContext,
  initialQuestion,
  surface = 'ask',
  datasourceId,
  initialSessionId,
  resumeInFlightTurn = true,
  trackHistory = true,
  declareSurface = false,
  echoQuestion = false,
  onSessionCreated,
  replyTo,
  onReplySent,
}: AskConversationOptions) {
  const id = projectId;
  const isPlaybook = surface === 'playbook';
  // The project's one resumable-turn slot belongs to Ask: a bot's or a
  // Playbook conversation's turn left there would be adopted by the next Ask
  // chat opened in the project.
  const remembersTurns = surface === 'ask';
  // The playbook surface's own context, for the mode chip: which data source
  // and which Playbook this conversation edits. Read from the proposals a
  // turn produced (or a reopened conversation's) rather than fetched on its
  // own — and absent until then, which is when it starts mattering.
  const [playbookChip, setPlaybookChip] = useState<{ pack: string } | null>(null);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AskSession[]>([]);
  // priorSeedSessions are earlier conversations launched from THIS insight /
  // recommendation, shown in the seeded empty state so the user can resume one.
  const [priorSeedSessions, setPriorSeedSessions] = useState<AskSession[]>([]);
  // Why a conversation asked for by id could not be opened (#519), and
  // whether that request is still in flight — the composer stays shut until
  // it settles, or a follow-up typed while the conversation was loading would
  // start a second one instead.
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [openingSession, setOpeningSession] = useState(Boolean(initialSessionId));
  // The finding a conversation reopened by id was started from, as the
  // server stored it: the address that reopens it no longer carries the seed.
  const [sessionSeed, setSessionSeed] = useState<AskSession['seed_context'] | null>(null);
  const seededRef = useRef(false);
  // The conversation was started by something other than a question (an
  // attachment) and has had no question yet.
  const adoptedRef = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  // The question this conversation opened with, once it has been asked.
  const autoAskedRef = useRef<string | null>(null);
  // Whether this conversation is still on screen.
  //
  // The resume slot is one per project (see `activeTurnKey`), and the
  // newest turn is meant to own it. An answer that came back after the
  // reader had opened another chat was writing its own, older turn over
  // the one they were actually watching — and then polling for it — so
  // reloading the newer chat showed nothing running at all. A panel that
  // is gone writes nothing.
  // Questions this browser remembered for turns the server has not yet
  // handed over. Kept by turn id so that any later read — the resume's
  // own poll, or a reconnect the reader asks for — can reveal the right
  // one. See `resumeActiveTurn`.
  const withheld = useRef(new Map<string, string>());
  // Whether the conversation on the composer came from the remembered
  // record alone — nothing has confirmed it is still there. Read by the
  // poll's own failure path, which is where a definitive refusal lands
  // when the first two reads were only blips.
  const unverifiedSessionRef = useRef(false);
  const proveTurn = useCallback((turnId: string) => {
    const question = withheld.current.get(turnId);
    if (question === undefined) return;
    withheld.current.delete(turnId);
    setMessages(prev =>
      prev.map(m => (m.turnId === turnId && !m.question ? { ...m, question } : m)),
    );
  }, []);
  const livingRef = useRef(true);
  useEffect(() => {
    livingRef.current = true;
    return () => {
      livingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (trackHistory) loadSessions();
    if (seedContext) {
      api.listAskSessions(id, 10, { type: seedContext.type, id: seedContext.id })
        .then(s => setPriorSeedSessions(s || []))
        .catch(() => {});
    }
    // A conversation named in the URL (#519) is the one to open: not a new
    // chat, and not the project's resumable in-flight turn — unless that turn
    // belongs to THIS conversation, in which case resuming is exactly right
    // and loading the saved messages alone would drop a running answer.
    if (initialSessionId) {
      // resumeActiveTurn loads the session asynchronously and returns at
      // once, so `openingSession` is NOT cleared here — it is cleared when
      // the session id arrives or the attempt fails, which is what keeps the
      // composer shut until there is a conversation to add to.
      if (readActiveTurn(id)?.sessionId === initialSessionId && resumeActiveTurn()) {
        // nothing further: the resume sets the session id when it lands.
      } else {
        openSessionById(initialSessionId);
      }
      return () => { pollAbortRef.current?.abort(); };
    }
    // A seeded open ("Ask about this", a clicked suggestion) is a fresh
    // conversation — do NOT resume an unrelated in-flight data-query turn
    // stored under the project key, which would swallow the seed and the
    // initial question. Only the generic surface resumes the project's
    // active turn.
    //
    // The playbook surface never resumes either, and for a sharper reason:
    // the active-turn key is per PROJECT, and only an Ask turn ever writes
    // one — so resuming here would pull an Ask conversation's in-flight turn,
    // its session, its messages and its poll, into the Playbook screen. An
    // explicit new chat (`resumeInFlightTurn: false`) is blank for the same
    // reason.
    const resumed = (seedContext || isPlaybook || !resumeInFlightTurn) ? false : resumeActiveTurn();
    // Asked ONCE. React replays a mount effect in development's strict
    // mode, and `loading` is false in the replayed closure — so without
    // this, opening a chat from the home's ask bar posted the question
    // twice, made two conversations and ran the model twice.
    if (!resumed && initialQuestion && autoAskedRef.current !== initialQuestion) {
      autoAskedRef.current = initialQuestion;
      handleAsk(initialQuestion);
    }
    return () => { pollAbortRef.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const loadSessions = () => {
    // Scoped to this surface, so the two histories never mix: a
    // Playbook-editing conversation is not an Ask conversation and must not
    // appear in Ask's list, or the other way round.
    // Omitted for Ask rather than sent as "ask", so the request an existing
    // client makes is byte-identical to the one it made before this existed.
    api.listAskSessions(id, 30, undefined, isPlaybook ? surface : undefined)
      .then(s => setSessions(s || [])).catch(() => {});
  };

  useEffect(() => {
    if (messages.length > 0) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, loading]);

  // A stored conversation comes back with its cards. Proposals live in their
  // own collection, so a hydrated message has none; each message's tool
  // events name the proposals it made, which is how they are placed. A card
  // already on screen is kept as it is — the reader may have just decided it.
  // A failed read leaves the transcript without cards, as it always was.
  const attachStoredProposals = async (sid: string) => {
    let stored: Proposal[];
    try {
      stored = await askApi.listSessionProposals(id, sid);
    } catch {
      return;
    }
    if (!stored || stored.length === 0) return;
    if (isPlaybook) rememberPlaybookChip(stored, setPlaybookChip);
    const byId = new Map(stored.map(p => [p.id, p]));
    setMessages(prev => prev.map(m => {
      const made = (m.toolEvents || [])
        .map(ev => (ev.proposal_id ? byId.get(ev.proposal_id) : undefined))
        .filter((p): p is Proposal => Boolean(p))
        .filter(p => !(m.proposals || []).some(q => q.id === p.id));
      return made.length === 0 ? m : { ...m, proposals: [...(m.proposals || []), ...made] };
    }));
  };

  const handleAsk = async (q?: string) => {
    const text = (q || question).trim();
    if (!text || loading) return;
    // What the project's one resume slot held when this question went out.
    // If it still holds that when the server answers, nothing newer has
    // claimed it and this turn is the one worth remembering — even if the
    // reader has left this screen, because a turn the server is still
    // working on is exactly what resume is for.
    const slotBefore = readActiveTurn(id)?.turnId ?? null;
    // The card this question replies to goes with it, and only with it.
    const reply = replyTo ?? undefined;
    setLoading(true);
    setQuestion('');
    if (reply) onReplySent?.();
    // The question, on screen now. `pending` is its turn id until the server
    // gives it a real one; every path below REPLACES that entry rather than
    // appending, so the question never appears twice.
    const pending = echoQuestion ? `pending:${Date.now()}` : null;
    // When it was asked. The running turn keeps it when it replaces the
    // echo, so the time a pending answer shows does not start again when
    // the server hands back the turn's id.
    const askedAt = new Date().toISOString();
    if (pending) {
      setMessages(prev => [...prev, {
        question: text, answer: '', sources: [], model: '',
        timestamp: askedAt, proposals: [],
        toolEvents: [], status: 'running', turnId: pending, replyTo: reply,
      }]);
    }
    /** Puts this turn where the echo is, or at the end when there is none. */
    const land = (turn: DisplayMessage) => setMessages(prev => {
      if (!pending) return [...prev, turn];
      const at = prev.findIndex(m => m.turnId === pending);
      if (at < 0) return [...prev, turn];
      return prev.map((m, i) => (i === at ? turn : m));
    });
    try {
      // Attach the seed only on the first turn of a fresh, seeded conversation.
      // A conversation an attachment started has no question yet, so its
      // first question still carries the seed.
      const sendSeed = (!sessionId || adoptedRef.current) && !seededRef.current && !!seedContext;
      const resp = await api.askInsights(id, {
        question: text,
        limit: 5,
        session_id: sessionId || undefined,
        seed_context: sendSeed
          ? { type: seedContext!.type, id: seedContext!.id }
          : undefined,
        // Sent on every turn. On a new session it decides the surface; on a
        // follow-up the server checks it against the session's own and
        // refuses a mismatch, which is what stops a conversation changing
        // what it is half way through.
        // Named rather than omitted where the caller asked for that
        // (#519): a business thread URL can name a conversation started on
        // the Playbook surface, and the server keeps a follow-up with no
        // surface on the surface the session was created with — which would
        // hand a read-only screen the Playbook tools. Every other caller
        // still sends nothing, byte for byte what it sent before.
        surface: isPlaybook ? 'playbook' : declareSurface ? surface : undefined,
        datasource_id: isPlaybook ? datasourceId : undefined,
        reply_to: reply?.id,
      });
      if (sendSeed) seededRef.current = true;
      adoptedRef.current = false;
      if (!sessionId && resp.session_id) {
        setSessionId(resp.session_id);
        // The conversation the reader could not open is not the one they
        // are in now: its error must not sit above this answer.
        setSessionError(null);
        onSessionCreated?.(resp.session_id);
      }
      // A turn running in the background — a data-query turn, or any
      // Playbook turn: the override returned 202 with a turn_id.
      if (isDataQueryStart(resp)) {
        const sid = resp.session_id;
        // Closed while the server was thinking (see `livingRef`). The turn
        // is still remembered — the reader can come back to it — unless a
        // newer one has taken the slot since, which is the case this guard
        // exists for: an older answer landing last must not displace the
        // conversation the reader actually moved to. Nothing is polled
        // from a panel that is gone either way.
        if (!livingRef.current) {
          if (remembersTurns && (readActiveTurn(id)?.turnId ?? null) === slotBefore) {
            rememberActiveTurn(id, { sessionId: sid, turnId: resp.turn_id, question: text });
          }
          return;
        }
        if (remembersTurns) {
          rememberActiveTurn(id, { sessionId: sid, turnId: resp.turn_id, question: text });
        }
        land({
          question: text, answer: '', sources: [], model: '',
          timestamp: askedAt, proposals: [],
          toolEvents: [], status: 'running', turnId: resp.turn_id, replyTo: reply,
        });
        await runPoll(resp.turn_id, sid, resp.poll_interval_ms);
        return;
      }
      const proposals = ((resp as unknown) as { proposals?: Proposal[] }).proposals ?? [];
      if (isPlaybook) rememberPlaybookChip(proposals, setPlaybookChip);
      land({
        question: text,
        answer: resp.answer,
        sources: resp.sources,
        model: resp.model,
        timestamp: new Date().toISOString(),
        proposals,
        replyTo: reply,
      });
      if (trackHistory) loadSessions();
    } catch (e: unknown) {
      // The server's own message, when it has one worth reading.
      //
      // A project that has not been configured for per-layer models is
      // refused with an instruction naming the settings page (#407).
      // Replacing every failure with the embedding hint sent those users to
      // fix something unrelated — and the one error in this product that
      // tells you exactly what to do was the one being thrown away.
      const detail = e instanceof Error ? e.message.trim() : '';
      // A used-up seat allowance isn't a failure: the server's sentence
      // says so and when it comes back, so it is shown on its own.
      const seatLimit = (e as { code?: string } | null)?.code === 'seat_limit_reached';
      const answer = seatLimit && detail
        ? detail
        : detail
          ? `Sorry, I could not answer this question. ${detail}`
          : 'Sorry, I could not answer this question. Make sure embedding is configured for this project.';
      land({
        question: text,
        answer,
        sources: [],
        model: '',
        timestamp: new Date().toISOString(),
        proposals: [],
      });
    } finally {
      setLoading(false);
    }
  };

  const runPoll = async (
    turnId: string,
    sid: string,
    intervalMs?: number,
    since?: string,
    /** Called the first time the server answers about this turn. */
    onProven?: (turnId: string) => void,
  ) => {
    pollAbortRef.current?.abort();
    const ac = new AbortController();
    pollAbortRef.current = ac;
    setLoading(true);
    try {
      const final = await pollTurn(id, turnId, {
        intervalMs, since, signal: ac.signal,
        onEvents: (evs) => {
          onProven?.(turnId);
          setMessages(prev => prev.map(m =>
            m.turnId === turnId ? { ...m, toolEvents: [...(m.toolEvents || []), ...evs] } : m));
        },
        // A save_note (or other mutation) tool attaches an approvable proposal to
        // the turn; merge it onto the message (deduped by id) so the existing
        // ProposalCard renders under this answer, same as the classic path.
        onProposals: (props) => {
          if (isPlaybook) rememberPlaybookChip(props, setPlaybookChip);
          setMessages(prev => prev.map(m => {
            if (m.turnId !== turnId) return m;
            const byId = new Map((m.proposals || []).map(p => [p.id, p]));
            for (const p of props) byId.set(p.id, p);
            return { ...m, proposals: Array.from(byId.values()) };
          }));
        },
      });
      onProven?.(turnId);
      setMessages(prev => prev.map(m => m.turnId === turnId ? {
        ...m,
        answer: final.answer || final.error || 'No answer was produced.',
        status: final.status,
        disposition: final.disposition,
        // The citations arrive with the answer, so they show at once rather
        // than only after a reload.
        sources: final.sources ? toSearchItems(final.sources) : m.sources,
      } : m));
      forgetActiveTurn(id, turnId);
      if (trackHistory) loadSessions();
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      // Polling gave up — the network, or a server that stopped answering
      // about this turn. The turn itself may well still be running, and
      // its record is deliberately NOT forgotten, so a reload or
      // `reconnect` picks it up again. What must not survive is the
      // spinner: nothing is waiting for anything, and a screen that goes
      // on saying "Thinking…" for ever is telling the reader something
      // that is not true.
      // A REFUSAL is different: the server has answered, and the answer
      // is that this turn is not this caller's — or is not there at all.
      // Nothing is left to come back to, so the record goes; and a
      // session id that only ever came from that record goes with it,
      // or the composer keeps posting follow-ups into a conversation
      // that may have been deleted.
      if (isRefused(e)) {
        forgetActiveTurn(id, turnId);
        setMessages(prev => prev.filter(m => m.turnId !== turnId || Boolean(m.answer)));
        if (unverifiedSessionRef.current) {
          unverifiedSessionRef.current = false;
          setSessionId(null);
        }
        void sid;
        return;
      }
      setMessages(prev => prev.map(m => m.turnId === turnId ? { ...m, status: 'disconnected' } : m));
      void sid;
    } finally {
      if (pollAbortRef.current === ac) {
        pollAbortRef.current = null;
        setLoading(false);
      }
    }
  };

  const resumeActiveTurn = (): boolean => {
    const active = readActiveTurn(id);
    if (!active) return false;
    // A turn is in flight until proven otherwise. The session read lands
    // first and sets the conversation's id, which is enough to make the
    // composer look ready — so a reader could send a follow-up before the
    // answer it is supposed to follow even exists, and the server would
    // take it as the next question in the conversation.
    setLoading(true);
    void (async () => {
      // Everything below is a read the reader can walk away from. Each
      // await is followed by this check, because the effect's cleanup
      // can only abort a poll that has STARTED — a resume that reached
      // `runPoll` after the screen was gone went on asking the server
      // about a turn nobody was watching, from a screen that no longer
      // existed.
      const gone = () => !livingRef.current;
      // Whether the session id on the composer came from a successful
      // read or from the remembered record alone.
      let unverifiedSession = false;
      try {
        const full = await api.getAskSession(id, active.sessionId);
        if (gone()) return;
        unverifiedSessionRef.current = false;
        setSessionId(full.id);
        seededRef.current = true;
        setMessages(hydrateSessionMessages(full.messages ?? []));
        void attachStoredProposals(full.id);
      } catch (err: unknown) {
        if (isRefused(err)) {
          // Not this caller's conversation to resume: the record goes, and
          // the screen says what happened rather than showing a cached
          // question as a turn still running.
          forgetActiveTurn(id, active.turnId);
          setSessionId(null);
          setMessages([]);
          setSessionError(askErrorMessage(err));
          setOpeningSession(false);
          setLoading(false);
          return;
        }
        // A blip. The record names the conversation, so the turn below still
        // belongs to it — without this the answer appears and the NEXT
        // question starts a different conversation, silently.
        //
        // Unverified, though: nothing has confirmed the conversation is
        // still there, so if the turn read below is REFUSED this goes
        // again (see `unverifiedSession`). Left attached, the composer
        // posted every later question to a conversation that may have
        // been deleted, and each one failed.
        unverifiedSession = true;
        unverifiedSessionRef.current = true;
        setSessionId(active.sessionId);
      }
      // Whether the server has confirmed this turn is this reader's. Until
      // it has, the remembered question stays off the screen — and the
      // question itself is kept where ANY later read of this turn can
      // reveal it, including a reconnect the reader asks for by hand.
      let unproven = false;
      try {
        const status = await askApi.getTurn(id, active.turnId);
        if (gone()) return;
        if (status.terminal) {
          forgetActiveTurn(id, active.turnId);
          setOpeningSession(false);
          // Nothing is running after all; the composer opens.
          setLoading(false);
          // The turn finished before we could resume polling. The hydrated
          // session messages carry the answer + tool events but proposals live
          // in a separate collection (proposals: []), so a save_note card would
          // be lost. Merge the terminal poll's proposals onto the message whose
          // tool events reference them (else the last, finalized message).
          const props = status.proposals ?? [];
          // And the answer itself, when the session does not have it yet: a
          // turn can reach terminal a moment before the server appends its
          // message to the stored conversation, and the hydrate above then
          // produced a transcript with the question missing and the answer
          // nowhere — visible only after a later reload. The turn is holding
          // it; put it on screen.
          setMessages((prev) => {
            // `hydrateSessionMessages` carries no turn ids — a stored message
            // is just a question and an answer — so an ANSWERED message with
            // this question is this turn, already saved. Without that the
            // reader saw their question and its answer twice. Answered, and
            // id-less, on purpose: a reader who asks the same question twice
            // is owed both answers, and a running placeholder is not a copy.
            const answer = status.answer || status.error;
            if (!answer) return prev;
            // A stored message carries no turn id, so the pair itself is the
            // identity: the same question AND the same answer is this turn,
            // already saved. The same question with a different answer is a
            // second ask, and the reader is owed it.
            const already = prev.some((m) => m.turnId === active.turnId
              || (!m.turnId && m.question === active.question && m.answer === answer));
            if (already) return prev;
            return [...prev, {
              question: active.question,
              answer,
              sources: [],
              model: '',
              timestamp: new Date().toISOString(),
              proposals: props,
              toolEvents: status.events ?? [],
              status: status.status,
              disposition: status.disposition,
              turnId: active.turnId,
            }];
          });
          if (props.length > 0) {
            setMessages(prev => {
              if (prev.length === 0) return prev;
              const ids = new Set(props.map(p => p.id));
              let idx = prev.findIndex(m => (m.toolEvents || []).some(ev => ev.proposal_id && ids.has(ev.proposal_id)));
              if (idx < 0) idx = prev.length - 1;
              const byId = new Map((prev[idx].proposals || []).map(p => [p.id, p]));
              for (const p of props) byId.set(p.id, p);
              return prev.map((m, i) => i === idx ? { ...m, proposals: Array.from(byId.values()) } : m);
            });
          }
          return;
        }
      } catch (err: unknown) {
        // A REFUSAL is not a blip. The remembered question is text this
        // browser cached, and the turn it belongs to is the server's to
        // hand over: on a shared browser — or a legacy `anonymous`
        // conversation two readers can both open — showing it anyway puts
        // one reader's question on another reader's screen. Dropped, with
        // the record, rather than rendered on trust.
        if (isRefused(err)) {
          forgetActiveTurn(id, active.turnId);
          // And the conversation goes with it when nothing confirmed it:
          // a turn this reader may not have, on a session read that never
          // answered, is not a conversation to keep posting into.
          if (unverifiedSession) setSessionId(null);
          setOpeningSession(false);
          setLoading(false);
          return;
        }
        // Transient: resume polling, but WITHOUT putting the question on
        // screen. The read that would have proved this turn is this
        // reader's did not answer, and the question is only what this
        // browser remembered — on a shared one, that is somebody else's
        // sentence. The poll's own read proves it, and fills it in.
        unproven = true;
      }
      // Matched on the turn alone: a reader who asks the same question twice
      // is owed both answers, and this placeholder is the one still running.
      setMessages(prev => prev.some(m => m.turnId === active.turnId) ? prev : [...prev, {
        question: unproven ? '' : active.question, answer: '', sources: [], model: '',
        timestamp: new Date().toISOString(), proposals: [],
        toolEvents: [], status: 'running', turnId: active.turnId,
      }]);
      // Settled whichever way the session read went: a conversation opened by
      // id (#519) waits on this, and a resume that never cleared it left the
      // composer shut for the rest of the session with nothing said.
      setOpeningSession(false);
      if (gone()) return;
      if (unproven) withheld.current.set(active.turnId, active.question);
      void runPoll(active.turnId, active.sessionId, undefined, undefined, proveTurn);
    })();
    return true;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    handleAsk();
  };

  const startNewChat = () => {
    pollAbortRef.current?.abort();
    forgetActiveTurn(id);
    setMessages([]);
    setSessionId(null);
    setSessionSeed(null);
    setQuestion('');
    seededRef.current = true; // a manual new chat drops the seed anchor
  };

  const loadSession = async (session: AskSession) => {
    pollAbortRef.current?.abort();
    try {
      const full = await api.getAskSession(id, session.id);
      setSessionId(full.id);
      setSessionSeed(full.seed_context ?? null);
      seededRef.current = true;
      setMessages(hydrateSessionMessages(full.messages ?? []));
      void attachStoredProposals(full.id);
    } catch {
      startNewChat();
      handleAsk(session.title);
    }
  };

  // One conversation by id, for a direct link to it. Unlike loadSession this
  // has no row to fall back on: a session that cannot be read leaves the panel
  // on a new chat and says so, rather than asking a question made up out of a
  // title it does not have.
  const openSessionById = async (wanted: string) => {
    pollAbortRef.current?.abort();
    // A refusal is an answer and is shown at once. Anything else — a
    // gateway, a dropped connection, a server restarting — is tried again
    // before this conversation is declared unreadable: this runs the moment
    // a blank chat takes its own address, and a single unlucky read there
    // replaces an answer that is on the screen with an error.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const full = await api.getAskSession(id, wanted);
        setSessionId(full.id);
        setSessionSeed(full.seed_context ?? null);
        seededRef.current = true;
        // `messages: null` is what an older build stored for a conversation
        // with nothing in it, and the server returns the field as it is.
        setMessages(hydrateSessionMessages(full.messages ?? []));
        void attachStoredProposals(full.id);
        break;
      } catch (err: unknown) {
        if (!isRefused(err) && attempt < OPEN_SESSION_ATTEMPTS - 1) {
          await new Promise((resolve) => setTimeout(resolve, OPEN_SESSION_RETRY_MS));
          continue;
        }
        setSessionId(null);
        setMessages([]);
        setSessionError(askErrorMessage(err));
        break;
      }
    }
    setOpeningSession(false);
  };

  const deleteSession = async (e: React.MouseEvent, sessionToDelete: AskSession) => {
    e.stopPropagation();
    try {
      await api.deleteAskSession(id, sessionToDelete.id);
      if (sessionId === sessionToDelete.id) startNewChat();
      loadSessions();
    } catch { /* ignore */ }
  };

  // seedActive is true only while the seed still governs the conversation:
  // after "New chat" (seededRef flipped true) the next turn is unanchored, so
  // neither the empty-state heading nor the chip should claim the chat is about
  // the seed. setMessages([]) in startNewChat re-renders, so the ref reads fresh.
  // Asked for a conversation, and it is not here yet and has not failed.
  const restoring = openingSession && !sessionId && !sessionError;
  const seedActive = !!seedContext && !seededRef.current;
  const showSeedChip = seedActive && messages.length === 0 && !sessionId;

  return {
    /** The turns so far, oldest first. */
    messages,
    /** For a caller that updates one in place — a resolved proposal. */
    setMessages,
    sessionId,
    /** A turn is in flight. */
    loading,
    /** The conversation asked for by id has not arrived and has not failed. */
    restoring,
    sessionError,
    /** The finding a conversation reopened by id is about, from the server. */
    sessionSeed,
    /** The composer's text. */
    question,
    setQuestion,
    /** This project's conversations, when the caller tracks history. */
    sessions,
    /** Earlier conversations launched from the same finding. */
    priorSeedSessions,
    /** Which Playbook a playbook conversation is editing, once it says. */
    playbookChip,
    /** The seed still governs this conversation. */
    seedActive,
    showSeedChip,
    /** Scroll anchor for the foot of the transcript. */
    bottomRef,
    ask: handleAsk,
    submit: handleSubmit,
    startNew: startNewChat,
    openSession: loadSession,
    /**
     * Take over a conversation something else started — an attachment
     * uploaded before the first question. A no-op once there is one.
     */
    adoptSession: (sid: string) => {
      if (sessionId) return;
      adoptedRef.current = true;
      setSessionId(sid);
      setSessionError(null);
      onSessionCreated?.(sid);
      if (trackHistory) loadSessions();
    },
    /**
     * Go back to watching a turn this screen stopped hearing about.
     *
     * By turn id, because the project's resume slot holds ONE turn and it
     * may not be this conversation's: a chat started in another tab takes
     * it, and reading the slot here loaded that conversation's transcript
     * into the one on screen. Given no id — a reload's worth of recovery,
     * where the slot is all there is — it falls back to the remembered
     * turn.
     */
    reconnect: (turnId?: string) => {
      // Never over a turn that is still being watched: there is one poll
      // controller, so reconnecting an older answer aborted the newer
      // one's poll — leaving THAT turn marked running, with nothing
      // listening and no way to pick it up.
      if (loading) return false;
      if (turnId && sessionId) {
        // From the start of the turn's event log, because where this
        // screen got to is exactly what it lost. The server replays from
        // the beginning without a cursor, and appending that to what is
        // already on screen drew every chart twice — so the turn's events
        // are cleared and rebuilt from the replay.
        setMessages(prev => prev.map(m => (m.turnId === turnId ? { ...m, toolEvents: [] } : m)));
        // With the same proof callback: a question withheld because the
        // first read failed is revealed by THIS read succeeding, and
        // without it a successful reconnect showed the answer under an
        // empty bubble.
        void runPoll(turnId, sessionId, undefined, undefined, proveTurn);
        return true;
      }
      return resumeActiveTurn();
    },
    deleteSession,
    loadSessions,
    isPlaybook,
  };
}
