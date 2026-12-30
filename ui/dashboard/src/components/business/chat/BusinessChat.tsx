'use client';

// A conversation, in the mobile client's design (#519).
//
// The mobile app renders a conversation as the reader's question in a bubble
// on the right and the grounded answer beneath it on the left, with the
// charts and documents that answer produced and its sources folded away
// (`features/chat/widgets/message_bubble.dart`). Two things it deliberately
// does NOT show, and nor does this:
//
//   the tool-event transcript — "a tool name, its arguments, its latency and
//     the model that ran it are the vocabulary of the system rather than of
//     the question"; what the events GROUND is kept, the log is not;
//   the model — same reason, and the people who read this view asked for it
//     to go.
//
// The conversation itself is `useAskConversation`, the same one the full
// view's panel uses. This is only its face.

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import {
  IconArrowBackUp,
  IconChartBar,
  IconChevronDown,
  IconChevronRight,
  IconDatabase,
  IconFileText,
  IconFolder,
  IconLink,
  IconMessages,
  IconPaperclip,
  IconPlus,
  IconX,
} from '@tabler/icons-react';
import type { AskSession, SearchResultItem } from '@/lib/api';
import { chartEventsOf, type Proposal, type ToolEvent } from '@/lib/ask-api';
import { downloadReport, reportArtifactsOf, reportFilename } from '@/lib/reports-api';
import ReportCard from '@/components/ask/ReportCard';
import AnswerStatusLine from '@/components/ask/AnswerStatus';
import DidYouKnow from '@/components/ask/DidYouKnow';
import ProposalCard from '@/components/projects/ProposalCard';
import SuggestedQuestions from '@/components/business/findings/SuggestedQuestions';
import { uploadStyleReference } from '@/components/ask/StyleReferenceButton';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import Markdown from '@/components/common/Markdown';
import { useAskConversation, type DisplayMessage } from '@/components/ask/useAskConversation';
import { useAttachments } from '@/components/ask/useAttachments';
import { AttachmentChips, SentFiles, useFileDrop } from '@/components/ask/AttachmentsBar';
import { useQuestionAssist } from '@/components/ask/useQuestionAssist';
import Composer from '@/components/business/chat/Composer';
import { useDockHandoff } from '@/components/business/chat/ChatDock';
import { QuestionPills } from '@/components/business/chat/QuestionPills';
import { AskAction } from '@/components/business/bots/AskAction';
import { AssistantAvatar } from '@/components/business/bots/BotAvatar';
import { attachmentDownloadURL, filesUsedLine, formatSize, type AskAttachment } from '@/lib/ask-attachments-api';
import { useBusiness } from '@/components/business/BusinessProvider';
import ThreadRows from '@/components/business/ThreadRows';
import { useMediaQuery } from '@/components/business/BusinessTheme';
import { usePermissions } from '@/components/PermissionProvider';
import { businessFindingHref, businessReportsHref } from '@/lib/business/finding-links';
import { businessRoutes } from '@/lib/business/routes';
import { InlineError, NewChatAnchor, Panel, SectionLabel } from '@/components/business/kit';
import { useGreeting } from '@/components/business/useGreeting';
import { relativeDate } from '@/lib/business/format';
import { displayHeadline, kindSingular, type FindingKind } from '@/lib/business/finding';
import type { FindingSet } from '@/lib/business/finding-set';

// Recharts is client-only (ResponsiveContainer needs the DOM); load without SSR.
const ChartCard = dynamic(() => import('@/components/projects/ChartCard'), { ssr: false });

export interface BusinessChatProps {
  projectId: string;
  projectName?: string;
  /** An existing conversation, or undefined for a blank one. */
  sessionId?: string;
  /** Asked as soon as it opens. */
  initialQuestion?: string;
  /**
   * Asked in an EXISTING conversation once it has opened — a bot's chat bar
   * on its other tabs. `initialQuestion` is for a new conversation only.
   */
  askOnOpen?: string;
  /** The finding this conversation is anchored to, if any. */
  seed?: { type: FindingKind; id: string; title: string };
  /** What this conversation is called, and when it was started. */
  title?: string;
  startedAt?: string;
  /** Whether this mount began as a blank chat (no in-flight turn to adopt). */
  fresh: boolean;
  onSessionCreated?: (sessionId: string) => void;
  /**
   * A turn has finished. The conversation list lives outside this panel —
   * the sidebar's recents and the Chats screen — and a list that only hears
   * about NEW conversations shows a stale message count and the wrong order
   * for every follow-up, and zero messages for a chat that has just
   * answered.
   */
  onTurnComplete?: () => void;
  /**
   * The conversation's surface. 'bot' is a conversation with one of the
   * person's bots: its exchanges may have been started by the bot, and it
   * never adopts another conversation's running turn.
   */
  surface?: 'ask' | 'bot';
  /**
   * The face that works while an answer is on the way: the bot's own on its
   * Chat tab. On Ask, the Assistant's.
   */
  thinkingFace?: React.ReactNode;
  /** The composer's prompt, when the screen has its own. */
  composerPlaceholder?: string;
  /**
   * On a bot's conversation: one of its cards the next question replies to,
   * shown above the box to type in until it is sent or dismissed.
   */
  replyTo?: { id: string; title: string } | null;
  /** The reply went with a question, or the person dismissed it. */
  onReplyDone?: () => void;
  /**
   * Shown at the top of the transcript, above this conversation's messages,
   * in the same scrolling area: a bot's earlier pages.
   */
  before?: React.ReactNode;
}

/** What the panel has open down its right-hand side, if anything. */
type AsideKind = 'resources' | 'threads' | null;

/**
 * Below this, an aside COVERS the conversation rather than sitting beside
 * it. The same number is in `business.css` (`.dbx-b-resources`) and the two
 * have to agree: the stylesheet decides the layout, and this decides what
 * the panel does about it — what a tap means, and where the keyboard may
 * go while something is covered.
 */
const ASIDE_COVERS = '(max-width: 720px)';

export default function BusinessChat({
  projectId,
  projectName,
  title,
  startedAt,
  sessionId,
  initialQuestion,
  askOnOpen,
  seed,
  fresh,
  onSessionCreated,
  onTurnComplete,
  surface = 'ask',
  thinkingFace,
  composerPlaceholder,
  replyTo,
  onReplyDone,
  before,
}: BusinessChatProps) {
  const { me, signedIn, threads, threadsError, insights, recommendations } = useBusiness();
  const conversation = useAskConversation({
    projectId,
    seedContext: seed,
    initialQuestion,
    initialSessionId: sessionId,
    // A blank chat is blank: the project's running turn belongs to the
    // conversation that started it, which has its own address here.
    resumeInFlightTurn: !fresh && surface !== 'bot',
    surface,
    // The sidebar and the Chats screen are the conversation list; the panel
    // does not keep a second one.
    trackHistory: false,
    // This screen opens whatever conversation its address names, so it says
    // which surface it is: a Playbook conversation reached by id would
    // otherwise keep its own surface and answer with the Playbook tools
    // behind a read-only screen.
    declareSurface: true,
    // The question appears as it is sent, not when the answer arrives: a
    // grounded answer can take a minute, and the phone shows the question
    // for all of it.
    echoQuestion: true,
    onSessionCreated,
    replyTo: surface === 'bot' ? replyTo : undefined,
    onReplySent: onReplyDone,
  });
  const {
    messages,
    setMessages,
    sessionId: liveSessionId,
    // Earlier conversations started from the same finding, and the loader
    // that opens one. The full view offers them; so does the phone.
    priorSeedSessions,
    ask: askNow,
    loading,
    question,
    setQuestion,
    submit,
    restoring,
    sessionError,
    sessionSeed,
    bottomRef,
    reconnect,
    adoptSession,
  } = conversation;



  // Files attached to this conversation, read by the model on demand. Not a
  // project write — they belong to this conversation alone — so the
  // read-only business view offers them like the full view does.
  const attachments = useAttachments({
    projectId,
    sessionId: liveSessionId,
    revision: messages.length,
    onSessionStarted: adoptSession,
  });
  // The files waiting in the composer go with the question being sent.
  const submitWithFiles = (event: React.FormEvent) => {
    if (question.trim()) attachments.markSent(messages.length);
    submit(event);
  };
  // Question help: suggestions, matches while typing, did you mean.
  const assist = useQuestionAssist({
    projectId,
    sessionId: liveSessionId,
    draft: question,
    setDraft: setQuestion,
    turnCount: messages.length,
    busy: loading || restoring,
  });
  const drop = useFileDrop(attachments);

  // Files picked in the chat bar under another screen, and what was typed
  // there: this is the chat the bar opened for them. Uploaded here, as any
  // file attached here is, once the conversation is ready for them;
  // nothing is asked until the reader sends.
  const takeHandoff = useDockHandoff(projectId);
  const handedDraft = useRef<string | null>(null);
  useEffect(() => {
    if (restoring || !attachments.available) return;
    const handoff = takeHandoff();
    if (!handoff) return;
    // Not over a draft of its own: a bot's Chat stays open behind its
    // other tabs.
    if (handoff.draft.trim() && !question.trim()) {
      handedDraft.current = handoff.draft;
      setQuestion(handoff.draft);
    }
    void attachments.add(handoff.files);
  }, [restoring, attachments, takeHandoff, setQuestion, question]);
  // A draft typed in the bar arrives finished: no completions for it
  // covering the file it came with.
  useEffect(() => {
    if (handedDraft.current === null || question !== handedDraft.current) return;
    handedDraft.current = null;
    assist.dismiss();
  }, [question, assist]);

  // A question for this existing conversation, asked once it has opened.
  const askedOnOpen = useRef<string | null>(null);
  useEffect(() => {
    if (!askOnOpen || restoring || loading || !liveSessionId || askedOnOpen.current === askOnOpen) return;
    askedOnOpen.current = askOnOpen;
    void askNow(askOnOpen);
  }, [askOnOpen, restoring, loading, liveSessionId, askNow]);

  // The documents feature, because a style reference is a document-plugin
  // route; without it the button would 404 whatever the reader does.
  const { enabled: reportsEnabled } = useFeatureEnabled('reports');
  // Restyling a conversation's reports needs what every report route needs:
  // reports.generate and ask.data_query (a report carries query rows).
  // Unresolved means "not yet known", and the provider answers admin for a
  // deployment that signs nobody in.
  const { can, resolved: rolesResolved } = usePermissions();
  const mayUpload = rolesResolved && can('reports.generate', 'viewer') && can('ask.data_query', 'viewer');
  // What the upload said, shown where the reader's attention already is.
  const [styleNotice, setStyleNotice] = useState<{ message: string; ok: boolean } | null>(null);
  // What is open down the right, and nothing by default: a panel nobody
  // asked for is just a narrower conversation. ONE at a time — what this
  // conversation produced, or the other conversations — because two asides
  // beside a transcript leave no transcript.
  const [aside, setAside] = useState<AsideKind>(null);
  const asideCovers = useMediaQuery(ASIDE_COVERS);
  const [uploadingStyle, setUploadingStyle] = useState(false);

  const takeStyleReference = async (file: File) => {
    if (!liveSessionId) return;
    setUploadingStyle(true);
    setStyleNotice(null);
    const result = await uploadStyleReference(projectId, liveSessionId, file);
    setStyleNotice(result);
    setUploadingStyle(false);
  };

  // A turn ends when the panel stops waiting. Tracked in a ref rather than
  // watched from outside, because `loading` is also true while a resumed
  // turn is being found.
  const wasLoading = useRef(false);
  useEffect(() => {
    if (wasLoading.current && !loading) onTurnComplete?.();
    wasLoading.current = loading;
  }, [loading, onTurnComplete]);

  const resources = resourcesOf(messages, projectId, attachments.files, liveSessionId);
  // What is ACTUALLY on screen down the right — `aside` is what the reader
  // asked for, and the resources pane also needs something to list. The two
  // drifted apart once: a turn dropped by a failed poll took the last chart
  // with it, the pane stopped rendering, and the transcript stayed inert
  // behind nothing at all.
  const showResources = aside === 'resources' && resources.length > 0;
  const showThreads = aside === 'threads';
  const covered = asideCovers && (showResources || showThreads);

  const empty = messages.length === 0 && !loading;
  // The finding this conversation is about, named above it for as long as it
  // lasts (Can, 23 Dec): the one it was opened from, or, reopened from a
  // list, the one the server stored with it.
  const about = seed ?? aboutFromSession(sessionSeed, insights, recommendations);
  const name = signedIn ? firstName(me?.email) : undefined;

  return (
    <ThinkingFace.Provider value={thinkingFace ?? (surface === 'ask' ? <AssistantAvatar size={22} working /> : null)}>
    <div
      data-testid="b-chat"
      // The answer is rendered by the dashboard's Markdown component, and the
      // charts and report cards are the dashboard's too — all of them draw
      // from `--db-*` tokens, which have no dark column. `dbx-b-embed` says
      // what those names mean in here; without it the answer is near-black
      // text on a near-black surface, which is exactly how it looked.
      className="dbx-b-embed"
      {...drop.handlers}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 10 }}
    >
      {drop.overlay}
      {/* The CARD is the conversation: its name across the top and the
          transcript under it. The composer is not in it — it sits below,
          in the space the panel used to leave empty, where a web page
          puts the thing you type into. Can's call, and he is right: it
          reads as a page with an input rather than a phone's screen with
          a tray at the bottom. */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
          minHeight: 0,
          // The conversation in a panel, as it was before the restyle (Can,
          // 22 Dec: "chat must have a background / panel").
          background: 'var(--dbx-surface)',
          border: '1px solid var(--dbx-border-default)',
          borderRadius: 'var(--dbx-radius-lg)',
          boxShadow: '0 1px 2px rgba(11, 19, 36, 0.04)',
          overflow: 'hidden',
        }}
      >
      {(surface !== 'bot' || resources.length > 0) && (
      <ChatHeader
        title={title}
        startedAt={startedAt}
        fresh={fresh}
        seed={seed}
        messages={messages}
        projectId={projectId}
        resourceCount={resources.length}
        threadCount={(threads ?? []).length}
        // The provider answers an empty list for a FAILED read too, and a
        // toggle hidden on zero would then hide the only way to the error
        // and to the retry beside it.
        threadsFailed={Boolean(threadsError)}
        aside={aside}
        onToggleAside={(which) => setAside((open) => (open === which ? null : which))}
        // A bot's screen has its own heading and is one conversation, not a
        // list of them: no second title, no count of this page's questions,
        // no other chats, no new one — only the files and resources, when
        // there are some.
        bot={surface === 'bot'}
      />
      )}
      {/* `position: relative` so that on a phone, where there is no room
          beside the transcript, an aside can cover it instead. */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, position: 'relative' }}>
      <div
        data-testid="b-chat-transcript"
        // Out of the tab order while something is over it. A pane that
        // covers the conversation but leaves its links and its Sources
        // button reachable puts the keyboard somewhere invisible — the
        // same trap the phone drawer taught.
        inert={covered ? true : undefined}
        // Its insets are in business.css: narrower on a phone, so an answer's
        // table fits the column.
        className="dbx-b-transcript"
        style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}
      >
        <div
          style={{
            maxWidth: 'var(--dbx-chat-max-width)',
            margin: '0 auto',
            // A conversation with nothing in it centres its greeting rather
            // than pinning it to the top of a tall empty screen, which is
            // what made a desktop window read as a stretched phone.
            minHeight: empty ? '100%' : undefined,
            display: empty ? 'flex' : undefined,
            flexDirection: empty ? 'column' : undefined,
            justifyContent: empty ? 'center' : undefined,
          }}
        >
          {sessionError && (
            <p
              role="alert"
              data-testid="b-chat-error"
              style={{
                margin: '0 0 14px',
                padding: '10px 12px',
                borderRadius: 'var(--dbx-radius)',
                background: 'var(--dbx-critical-surface)',
                color: 'var(--dbx-critical)',
                fontSize: 13.5,
              }}
            >
              {sessionError}
            </p>
          )}

          {before}
          {seed && empty && (
            <>
              <SeedChip title={seed.title} kind={seed.type} id={seed.id} projectId={projectId} />
              {/* The questions the app offers on a seeded start — the same
                  ones the finding's own page shows, because they are about
                  the finding and not about where they were clicked. */}
              <SuggestedQuestions
                projectId={projectId}
                kind={seed.type}
                findingId={seed.id}
                // Asked straight away: a suggestion is a question the reader
                // has chosen, not a draft to edit.
                onPick={(picked) => void askNow(picked)}
              />
              {priorSeedSessions.length > 0 && (
                <PriorConversations kind={seed.type} sessions={priorSeedSessions} projectId={projectId} />
              )}
            </>
          )}

          {about && !empty && (
            <SeedChip title={about.title} kind={about.type} id={about.id} projectId={projectId} />
          )}

          {empty && !seed && (
            <Greeting
              name={name}
              projectName={projectName}
              projectId={projectId}
              suggestions={surface === 'ask' ? assist.suggestions : []}
              recent={surface === 'ask' ? (threads ?? []).slice(0, 3) : []}
              onPick={(q) => {
                attachments.markSent(messages.length);
                void askNow(q);
              }}
            />
          )}

          {messages.map((message, index) => (
            <Turn
              key={`${message.turnId ?? index}`}
              message={message}
              projectId={projectId}
              sessionId={liveSessionId}
              sentFiles={
                <SentFiles files={attachments.sentWith(index)} projectId={projectId} sessionId={liveSessionId} />
              }
              filesLine={filesUsedLine(message.toolEvents, attachments.files.map((f) => f.name))}
              // The turn ON SCREEN, not whatever the project's one resume
              // slot happens to hold — another tab's chat can own that.
              // And not while a newer turn is being watched: one poll at a
              // time, so this would stop the answer the reader is waiting
              // for.
              onReconnect={loading ? undefined : () => void reconnect(message.turnId)}
              onProposalResolved={(updated) =>
                setMessages((prev) =>
                  prev.map((m, i) =>
                    i !== index
                      ? m
                      : { ...m, proposals: m.proposals.map((p) => (p.id === updated.id ? updated : p)) },
                  ),
                )
              }
            />
          ))}

          {/* One spinner. A turn that is on screen and still running shows
              its own, right under the question it belongs to; this is for
              the moment before there is a turn to show — opening a
              conversation, or a question whose request has not come back. */}
          {loading && !messages.some((m) => m.status === 'running' && !m.answer) && <Thinking />}
          <div ref={bottomRef} />
        </div>
      </div>
      {showResources && (
        <Resources
          items={resources}
          onClose={() => setAside(null)}
          // Jumping to a chart UNDER an opaque pane looks like a tap that
          // did nothing. Where the pane covers the conversation, picking
          // something is also asking to see it.
          closeOnJump={asideCovers}
        />
      )}
      {showThreads && (
        <Conversations
          projectId={projectId}
          // The conversation on screen is the live one once it exists: a
          // chat that started blank and has now been answered has an id,
          // and it is in the list.
          activeId={liveSessionId ?? sessionId}
          onClose={() => setAside(null)}
        />
      )}
      </div>

      {styleNotice && (
        <StyleNotice notice={styleNotice} onDismiss={() => setStyleNotice(null)} />
      )}

      </div>

      <AttachmentChips attachments={attachments} />
      {/* A finding's own suggested questions already sit under its greeting;
          these are for a chat about the whole project, and for what to ask
          after an answer. */}
      {/* What to ask after an answer. Before the first one, the greeting
          offers its own starting questions. */}
      {!question.trim() && !loading && !restoring && messages.length > 0 && assist.suggestions.length > 0 && (
        <QuestionPills
          label="Ask next"
          questions={assist.suggestions}
          style={{ padding: '2px 2px 12px' }}
          onPick={(q) => {
            attachments.markSent(messages.length);
            void askNow(q);
          }}
        />
      )}
      {/* After an answer from the data, one of the person's bots may offer
          to keep answering it. Plain Ask only: a bot's own chat has its
          tools for that. Keyed by the question, so a new offer starts
          afresh. */}
      {surface === 'ask' && assist.action && !loading && !restoring && (
        <AskAction key={assist.action.question} projectId={projectId} sessionId={liveSessionId} action={assist.action} />
      )}

      {surface === 'bot' && replyTo && (
        <ReplyingTo title={replyTo.title} onDismiss={() => onReplyDone?.()} />
      )}
      <Composer
        value={question}
        onChange={setQuestion}
        onSubmit={submitWithFiles}
        assist={assist}
        onAttach={attachments.available ? (files) => void attachments.add(files) : undefined}
        attachAccept={attachments.config?.accept_extensions.join(',')}
        attachBusy={attachments.pending.length > 0}
        // Shut while a style reference is uploading, as on the phone: a
        // report asked for meanwhile can reach the server first and come
        // back in the old style.
        disabled={loading || restoring || uploadingStyle}
        // Offered on a conversation that exists — the route is addressed by
        // session — where the deployment has the documents feature the
        // route belongs to, and to a reader the server would take it from
        // (`mayUpload`): a picker that can only ever answer 403 is not an
        // offer.
        onStyleReference={
          reportsEnabled && liveSessionId && mayUpload ? takeStyleReference : undefined
        }
        styleBusy={uploadingStyle}
        placeholder={
          restoring
            ? 'Opening this conversation…'
            : composerPlaceholder
              ? composerPlaceholder
              : seed
              ? `Ask a question about this ${seed.type}…`
              : projectName
                ? `Ask about ${projectName}…`
                : 'Ask a question…'
        }
      />
    </div>
    </ThinkingFace.Provider>
  );
}

/** Who is answering, working, beside "Thinking…" (see `thinkingFace`). */
const ThinkingFace = createContext<React.ReactNode>(null);

/**
 * Earlier conversations about the same finding.
 *
 * On the phone and in the full view, a seeded start offers them: "ask about
 * this" twice should not mean starting from nothing twice.
 */
function PriorConversations({
  kind,
  sessions,
  projectId,
}: {
  kind: FindingKind;
  sessions: AskSession[];
  /** On every link: the project cookie is shared between tabs. */
  projectId: string;
}) {
  return (
    <div data-testid="b-chat-prior" style={{ marginBottom: 16 }}>
      <SectionLabel>Earlier conversations about this {kind}</SectionLabel>
      <Panel rows>
        {/* Each one goes to its OWN address: loading a transcript in place
            left the reader on /b/threads/new, so a reload lost the
            conversation — and the shared loader's failure path re-asks the
            title as a question nobody typed. */}
        {sessions.map((session) => (
          <Link
            key={session.id}
            href={businessRoutes.thread(session.id, projectId)}
            className="dbx-b-prow"
            data-testid={`b-chat-prior-${session.id}`}
          >
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 15,
                lineHeight: '22px',
                fontWeight: 600,
              }}
            >
              {session.title || 'Conversation'}
            </span>
            <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)', flexShrink: 0 }}>
              {session.message_count || 0} {(session.message_count || 0) === 1 ? 'message' : 'messages'}
            </span>
          </Link>
        ))}
      </Panel>
    </div>
  );
}

/** What the style upload said, dismissible, just above the composer. */
function StyleNotice({
  notice,
  onDismiss,
}: {
  notice: { message: string; ok: boolean };
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="b-chat-style-notice"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        maxWidth: 'var(--dbx-chat-max-width)',
        width: '100%',
        margin: '0 auto',
        padding: '9px 12px',
        borderRadius: 'var(--dbx-radius)',
        background: notice.ok ? 'var(--dbx-accent-soft)' : 'var(--dbx-critical-surface)',
        color: notice.ok ? 'var(--dbx-text-primary)' : 'var(--dbx-critical)',
        fontSize: 12.5,
        lineHeight: 1.5,
      }}
    >
      <span style={{ flex: 1 }}>{notice.message}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        style={{
          border: 'none',
          background: 'none',
          color: 'inherit',
          fontSize: 14,
          lineHeight: 1,
          cursor: 'pointer',
          padding: 0,
        }}
      >
        ×
      </button>
    </div>
  );
}

/** Where a chart lives in the transcript, for the resources strip. */
function chartAnchor(turnId: string | undefined, index: number): string {
  return `b-chat-chart-${turnId ?? 'turn'}-${index}`;
}

/**
 * Everything this conversation has PRODUCED, down the right.
 *
 * A chart or a document is the part a reader comes back for, and the
 * only way to either was to scroll the transcript until it appeared. So
 * they are listed beside it: documents as what they are — a download,
 * the same URL the card beside the answer offers — and a chart jumps to
 * itself.
 *
 * It takes its width FROM the conversation rather than covering it, so
 * nothing is hidden behind a panel, and it is mounted only while it is
 * open: an aside animated to nothing is still focusable, which is how a
 * keyboard ends up somewhere invisible.
 */
function Resources({
  items,
  onClose,
  closeOnJump,
}: {
  items: { key: string; label: string; href?: string; meta?: string; filename?: string }[];
  onClose: () => void;
  /** This pane is covering the conversation, so a jump has to reveal it. */
  closeOnJump: boolean;
}) {
  // What the server said when a document could not be fetched. A link
  // straight to the download route navigates away from the app and shows
  // its JSON on a blank page; this keeps the reader here and tells them.
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <aside
      data-testid="b-chat-resources"
      aria-label="Files and resources"
      className="dbx-b-resources"
      style={{ '--dbx-aside-width': '268px', padding: '12px 12px 16px' } as React.CSSProperties}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <span
          style={{
            flex: 1,
            fontSize: 13,
            fontWeight: 600,
            color: 'var(--dbx-text-secondary)',
          }}
        >
          Files and resources
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close files and resources"
          data-testid="b-chat-resources-close"
          style={{
            display: 'inline-flex',
            border: 'none',
            background: 'transparent',
            color: 'var(--dbx-text-secondary)',
            cursor: 'pointer',
            padding: 2,
          }}
        >
          <IconX size={16} />
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {items.map((item) =>
          item.href ? (
            <a
              key={item.key}
              href={item.href}
              data-testid="b-chat-resource-document"
              onClick={(event) => {
                event.preventDefault();
                setFailed(null);
                void downloadReport(item.href!, item.filename ?? item.label).catch(
                  (err: unknown) => setFailed(err instanceof Error ? err.message : 'It could not be downloaded.'),
                );
              }}
              style={resourceStyle}
            >
              <IconFileText size={15} style={{ flexShrink: 0, color: 'var(--dbx-accent)' }} />
              <span style={resourceLabel}>{item.label}</span>
              {item.meta && (
                <span style={{ fontSize: 11, color: 'var(--dbx-text-tertiary)' }}>{item.meta}</span>
              )}
            </a>
          ) : (
            <button
              key={item.key}
              type="button"
              data-testid="b-chat-resource-chart"
              onClick={() => {
                if (!closeOnJump) {
                  document.getElementById(item.key)?.scrollIntoView({
                    behavior: 'smooth',
                    block: 'center',
                  });
                  return;
                }
                onClose();
                // On the next frame: the transcript is inert until this
                // pane goes, and neither scrolling nor focusing reaches
                // into an inert subtree. Focus lands on the chart rather
                // than on the body, so the arrow keys still scroll the
                // conversation the reader was just reading.
                requestAnimationFrame(() => {
                  const chart = document.getElementById(item.key);
                  chart?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  chart?.focus({ preventScroll: true });
                });
              }}
              style={{ ...resourceStyle, cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}
            >
              <IconChartBar size={15} style={{ flexShrink: 0, color: 'var(--dbx-accent)' }} />
              <span style={resourceLabel}>{item.label}</span>
            </button>
          ),
        )}
        {failed && (
          <p
            data-testid="b-chat-resource-error"
            style={{ margin: '2px 0 0', fontSize: 12.5, lineHeight: 1.45, color: 'var(--dbx-critical)' }}
          >
            {failed}
          </p>
        )}
      </div>
    </aside>
  );
}

/**
 * The other conversations, down the right.
 *
 * The same rows the Chats screen lists (`ThreadRows`) — not a second list:
 * the titles, the message counts, the "shared" label and the rule about
 * whose conversation may be deleted are decided in one place, and the one
 * being read is marked with the accent. Can asked for it beside the
 * transcript rather than a screen away, which is also where the phone's
 * drawer keeps it.
 */
function Conversations({
  projectId,
  activeId,
  onClose,
}: {
  projectId: string;
  activeId?: string;
  onClose: () => void;
}) {
  const { threads, threadsError, reloadThreads } = useBusiness();
  const router = useRouter();
  const rows = threads ?? [];
  return (
    <aside
      data-testid="b-chat-threads"
      aria-label="Conversations"
      className="dbx-b-resources"
      style={{ '--dbx-aside-width': '288px', padding: '12px 10px 16px' } as React.CSSProperties}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, padding: '0 2px' }}>
        <span className="dbx-b-eyebrow" style={{ flex: 1 }}>
          {/* Recent, not all: the provider holds the most recent page of
              them. Promising the whole history in a pane that shows thirty
              is a promise a reader with two hundred can see broken. */}
          Recent conversations
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close conversations"
          data-testid="b-chat-threads-close"
          style={{
            display: 'inline-flex',
            border: 'none',
            background: 'transparent',
            color: 'var(--dbx-text-secondary)',
            cursor: 'pointer',
            padding: 2,
          }}
        >
          <IconX size={16} />
        </button>
      </div>
      {threadsError && (
        <div style={{ marginBottom: 8 }}>
          <InlineError message={threadsError} onRetry={reloadThreads} testId="b-chat-threads-error" />
        </div>
      )}
      <ThreadRows
        threads={rows}
        projectId={projectId}
        activeId={activeId}
        compact
        // The one on screen has just been removed, so this address no
        // longer resolves: to the list it belonged to, which is what the
        // Chats screen would have shown next anyway.
        //
        // Against the LIVE address, not against the conversation this pane
        // was opened on: a delete that is still in flight when the reader
        // moves to another conversation would otherwise push the list over
        // the one they just opened, draft and all.
        onDeleted={(removed) => {
          if (typeof window === 'undefined') return;
          if (window.location.pathname === `/b/threads/${encodeURIComponent(removed)}`) {
            router.push(businessRoutes.threads);
          }
        }}
      />
      {rows.length === 0 && !threadsError && (
        <p style={{ margin: '2px 4px', fontSize: 12.5, lineHeight: 1.5, color: 'var(--dbx-text-tertiary)' }}>
          {threads === null ? 'Looking for your conversations…' : 'This is your first one.'}
        </p>
      )}
      {/* The provider holds the most recent page of them, not all of them.
          Said with a way to the screen that pages the rest, rather than a
          list that silently stops. */}
      <Link
        href={businessRoutes.threads}
        data-testid="b-chat-threads-all"
        onClick={() => reloadThreads?.()}
        className="dbx-b-btn dbx-b-btn-link"
        style={{ marginTop: 12, marginLeft: 4 }}
      >
        All conversations
      </Link>
    </aside>
  );
}

/** What a conversation has produced, in the order it produced it. */
function resourcesOf(
  messages: DisplayMessage[],
  projectId: string,
  attached: AskAttachment[] = [],
  sessionId: string | null = null,
): { key: string; label: string; href?: string; meta?: string; filename?: string }[] {
  // The files the reader attached, first: they are what the conversation
  // started from, and each downloads like a document.
  const files = sessionId
    ? attached.map((a) => ({
      key: `attachment-${a.id}`,
      label: a.name,
      href: attachmentDownloadURL(projectId, sessionId, a.id),
      filename: a.name,
      meta: `Attached · ${formatSize(a.size)}`,
    }))
    : [];
  const documents = messages.flatMap((m) =>
    reportArtifactsOf(m.toolEvents, projectId).map((doc) => ({
      key: `${doc.reportId}-${doc.version}`,
      label: doc.title,
      href: doc.href,
      filename: reportFilename(doc.title, doc.format, doc.version),
      meta: `${doc.format.toUpperCase()} · v${doc.version}`,
    })),
  );
  const charts = messages.flatMap((m) =>
    chartEventsOf(m.toolEvents).map((spec, index) => ({
      key: chartAnchor(m.turnId, index),
      label: spec.title || spec.caption || 'Chart',
    })),
  );
  return [...files, ...documents, ...charts];
}

const resourceStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  padding: '8px 10px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-default)',
  background: 'var(--dbx-surface)',
  color: 'var(--dbx-text-primary)',
  fontSize: 13,
  fontWeight: 600,
  textDecoration: 'none',
} as const;

const resourceLabel = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const;

/**
 * What this conversation IS, across the top of the panel.
 *
 * "Conversation" told the reader nothing they could not see. The server
 * names every session from its first question and keeps the time it was
 * started, so the panel says which conversation this is and when it
 * began — and then what is in it: how many questions, and how many
 * charts and documents it has produced, counted from the turns on screen
 * rather than claimed. A count that is zero is not shown at all.
 */
function ChatHeader({
  title,
  startedAt,
  fresh,
  seed,
  messages,
  projectId,
  resourceCount,
  threadCount,
  threadsFailed,
  aside,
  onToggleAside,
  bot = false,
}: {
  /** A conversation with one of the person's bots (see BusinessChatProps.surface). */
  bot?: boolean;
  title?: string;
  startedAt?: string;
  fresh: boolean;
  seed?: { type: FindingKind; id: string; title: string };
  messages: DisplayMessage[];
  projectId: string;
  /** How many charts and documents this conversation has produced. */
  resourceCount: number;
  /** How many conversations there are to move between. */
  threadCount: number;
  /** The list could not be read — offered anyway, so it can be retried. */
  threadsFailed: boolean;
  aside: AsideKind;
  onToggleAside: (which: Exclude<AsideKind, null>) => void;
}) {
  // What a bot wrote first is not a question anybody asked.
  const asked = messages.filter((m) => m.question && m.origin !== 'bot_note' && m.origin !== 'alert').length;
  const charts = messages.reduce((n, m) => n + chartEventsOf(m.toolEvents).length, 0);
  const documents = messages.reduce(
    (n, m) => n + reportArtifactsOf(m.toolEvents, projectId).length,
    0,
  );
  // The server's own name for it, which it takes from the first question.
  // Deliberately NOT falling back to that question here: it is the first
  // thing in the transcript immediately below, and a heading that repeats
  // the line under it is noise. A conversation created moments ago has no
  // name until the list reloads, and says "Conversation" until then.
  const heading =
    title || (seed ? `About this ${seed.type}` : fresh ? 'Chat' : 'Conversation');
  const facts = [
    startedAt ? `Started ${relativeDate(startedAt)}` : null,
    asked > 0 ? `${asked} ${asked === 1 ? 'question' : 'questions'}` : null,
    charts > 0 ? `${charts} ${charts === 1 ? 'chart' : 'charts'}` : null,
    documents > 0 ? `${documents} ${documents === 1 ? 'document' : 'documents'}` : null,
  ].filter(Boolean) as string[];

  return (
    <div
      data-testid="b-chat-header"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        // The controls drop BELOW the name rather than squeezing it: on a
        // phone the two pills and New question take the whole row, and the
        // title — the one thing that says which conversation this is — was
        // left with no width at all.
        flexWrap: 'wrap',
        gap: '8px 28px',
        padding: '16px 20px 14px',
        borderBottom: '1px solid var(--dbx-border-default)',
      }}
    >
      <div style={{ flex: '1 1 200px', minWidth: 0 }}>
        {!bot && (
        <h2
          title={heading}
          style={{
            margin: 0,
            fontSize: fresh && !seed ? 32 : 20,
            fontWeight: 700,
            letterSpacing: fresh && !seed ? '-0.025em' : '-0.02em',
            lineHeight: fresh && !seed ? '40px' : '26px',
            color: 'var(--dbx-text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {heading}
        </h2>
        )}
        {!bot && facts.length > 0 && (
          <p
            data-testid="b-chat-facts"
            style={{
              margin: '4px 0 0',
              fontSize: 12,
              lineHeight: '16px',
              color: 'var(--dbx-text-tertiary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {facts.join(' · ')}
          </p>
        )}
      </div>
      {/* The panel's controls, as a group that wraps: a heading, two
          toggles and New question do not fit one line on a narrow
          window, and the heading is the part that must keep its room. */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
        }}
      >
        {!bot && (threadCount > 0 || threadsFailed) && (
          <AsideToggle
            label={threadCount > 0 ? `Conversations (${threadCount})` : 'Conversations'}
            icon={<IconMessages size={15} />}
            open={aside === 'threads'}
            onClick={() => onToggleAside('threads')}
            testId="b-chat-threads-toggle"
          />
        )}
        {resourceCount > 0 && (
          <AsideToggle
            label={`Files & resources (${resourceCount})`}
            icon={<IconFolder size={15} />}
            open={aside === 'resources'}
            onClick={() => onToggleAside('resources')}
            testId="b-chat-resources-toggle"
          />
        )}
        {!bot && <NewChatLink />}
      </div>
    </div>
  );
}

/** One of the panel's right-hand panes, open or shut. */
function AsideToggle({
  label,
  icon,
  open,
  onClick,
  testId,
}: {
  label: string;
  icon: React.ReactNode;
  open: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      data-testid={testId}
      // The portal's outline button; ink border while its pane is open.
      className="dbx-b-btn dbx-b-btn-outline"
      style={{ flexShrink: 0 }}
    >
      {icon}
      {label}
    </button>
  );
}

/** "ayse.k@example.com" → "Ayse": as much of a name as /me has. */
function firstName(email?: string): string | undefined {
  const local = (email ?? '').split('@')[0].split(/[._+-]/)[0];
  return local ? local.charAt(0).toUpperCase() + local.slice(1) : undefined;
}

/**
 * A new chat: a greeting, questions to start from, and the latest
 * conversations to pick up again.
 */
function Greeting({
  name,
  projectName,
  projectId,
  suggestions,
  recent,
  onPick,
}: {
  name?: string;
  projectName?: string;
  projectId: string;
  suggestions: string[];
  recent: AskSession[];
  onPick: (question: string) => void;
}) {
  // See `useGreeting`: the hour belongs to the reader, not to the server.
  const hello = useGreeting();
  return (
    <div data-testid="b-chat-greeting" style={{ width: '100%', maxWidth: 650, margin: '0 auto', padding: '40px 0 24px' }}>
      <AssistantAvatar size={48} />
      <h2 style={{ margin: '16px 0 0', fontSize: 24, lineHeight: '32px', fontWeight: 700, letterSpacing: '-0.02em', color: 'var(--dbx-text-primary)' }}>
        {hello}
        {name ? `, ${name}` : ''}
      </h2>
      <p className="dbx-b-desc">
        {projectName ? `Ask about ${projectName}. ` : ''}Each answer links to the findings it uses.
      </p>
      <QuestionPills label="Suggested questions" questions={suggestions} onPick={onPick} style={{ marginTop: 24 }} />
      {recent.length > 0 && (
        // The portal's section: an eyebrow over a panel of rows.
        <div data-testid="b-chat-recent" style={{ marginTop: 32 }}>
          <SectionLabel>Recent</SectionLabel>
          <Panel rows>
            {recent.map((t) => {
              const count = t.message_count ?? 0;
              return (
                <Link
                  key={t.id}
                  href={businessRoutes.thread(t.id, projectId)}
                  data-testid="b-chat-recent-row"
                  className="dbx-b-prow"
                >
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 15, lineHeight: '22px', fontWeight: 600 }}>
                    {(t.title || t.messages?.[0]?.question || 'New conversation').trim()}
                  </span>
                  <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)', whiteSpace: 'nowrap' }}>
                    {count} {count === 1 ? 'message' : 'messages'} · {relativeDate(t.updated_at || t.created_at)}
                  </span>
                  <IconChevronRight size={16} style={{ color: 'var(--dbx-text-tertiary)', flexShrink: 0 }} />
                </Link>
              );
            })}
          </Panel>
        </div>
      )}
    </div>
  );
}

/** What this conversation is anchored to. */
/**
 * The finding a reopened conversation is about, from the seed the server
 * stored with it: its headline as the Findings screens show it when the
 * finding is in the set already loaded, else the name stored with the seed.
 */
function aboutFromSession(
  stored: AskSession['seed_context'] | null,
  insights: FindingSet,
  recommendations: FindingSet,
): { type: FindingKind; id: string; title: string } | undefined {
  if (!stored || (stored.type !== 'insight' && stored.type !== 'recommendation')) return undefined;
  const type: FindingKind = stored.type;
  const found = (type === 'insight' ? insights : recommendations).findings.find((f) => f.id === stored.id);
  return { type, id: stored.id, title: found ? displayHeadline(found) : stored.label || kindSingular(type) };
}

function SeedChip({
  title,
  kind,
  id,
  projectId,
}: {
  title: string;
  kind: FindingKind;
  id: string;
  /** On the link, like every other address that names one finding. */
  projectId: string;
}) {
  const href = kind === 'insight'
    ? businessRoutes.insight(id, projectId)
    : businessRoutes.recommendation(id, projectId);
  return (
    <Link
      href={href}
      data-testid="b-chat-seed"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 9,
        padding: '10px 14px',
        marginBottom: 16,
        borderRadius: 'var(--dbx-radius-lg)',
        border: '1px solid var(--dbx-border-default)',
        background: 'var(--dbx-surface-muted)',
        color: 'var(--dbx-text-primary)',
        fontSize: 13.5,
        textDecoration: 'none',
      }}
    >
      <IconLink size={15} style={{ color: 'var(--dbx-accent)', flexShrink: 0 }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Asking about: <strong style={{ fontWeight: 600 }}>{title}</strong>
      </span>
    </Link>
  );
}

/**
 * What prompted a bot's note, for the line above it: the server stores
 * "(A discovery run finished — 8 December 2026)" as the exchange's question,
 * so the history sent to the model reads naturally; here it loses its
 * brackets.
 */
export function botNoteLabel(question: string): string {
  const q = question.trim();
  return q.startsWith('(') && q.endsWith(')') ? q.slice(1, -1) : q;
}

/** One question and the answer to it. */
function Turn({
  message,
  projectId,
  sessionId,
  onProposalResolved,
  onReconnect,
  sentFiles,
  filesLine,
}: {
  message: DisplayMessage;
  projectId: string;
  /** The conversation, once it has one. */
  sessionId?: string | null;
  /** The files this question was sent with, shown under it. */
  sentFiles?: React.ReactNode;
  /** Which attached files the answer read — this view shows no steps, so
   *  it says in one line what was checked. Empty when none was used. */
  filesLine?: string;
  /** A proposal card refreshing itself — it is read-only here, but it still
   *  reports what the server says about it. */
  onProposalResolved: (proposal: Proposal) => void;
  /** Pick a turn back up after this screen stopped hearing about it, or
   *  nothing while a newer turn is being watched. */
  onReconnect?: () => void;
}) {
  // A web page's rhythm below, not a phone's: the gaps between turns and
  // between a question and its answer were set for a hand-held screen,
  // where everything is one column and nothing else is on view.
  const charts = chartEventsOf(message.toolEvents);
  // Anchored, so the resources strip above can jump to the one a reader
  // picked rather than leaving them to scroll for it.
  const chartCards = charts.map((spec, index) => (
    <div
      key={index}
      id={chartAnchor(message.turnId, index)}
      // Focusable only on purpose: the resources pane sends the keyboard
      // here when it jumps, and Tab still walks the conversation in order.
      // `dbx-b-jump-target` shows a ring when it was the keyboard that
      // arrived, and nothing when it was a click.
      //
      // Declined with it (round 36): preserving that focus across a turn
      // FINISHING would mean keeping the chart cards in one child list
      // whatever the turn's state — and their position is deliberate, a
      // chart above the spinner while the turn works and under the answer
      // when it lands. A focus ring in that corner is not worth undoing
      // the reason the layout is the way it is.
      tabIndex={-1}
      className="dbx-b-jump-target"
      style={{ scrollMarginTop: 12 }}
    >
      <ChartCard spec={spec} />
    </div>
  ));
  const reports = reportArtifactsOf(message.toolEvents, projectId);
  const answering = message.status === 'running' && !message.answer;
  const askedAt = Date.parse(message.timestamp);
  // Polling gave up. The turn may still be running on the server, so this
  // is an offer to look again rather than an error — and never a second
  // question, which would run the model twice for one ask.
  const dropped = message.status === 'disconnected';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
      {message.origin === 'bot_note' || message.origin === 'alert' ? (
        // The bot wrote first: there is no question, only what prompted
        // the note — a run, or an alert that held — said quietly.
        <div
          data-testid={message.origin === 'alert' ? 'b-chat-bot-alert' : 'b-chat-bot-note'}
          style={{ fontSize: 12.5, color: message.origin === 'alert' ? 'var(--dbx-critical)' : 'var(--dbx-text-tertiary)' }}
        >
          {botNoteLabel(message.question)}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
          {message.origin === 'schedule' && (
            <div data-testid="b-chat-scheduled" style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
              Scheduled question
            </div>
          )}
          {message.replyTo && (
            <div
              data-testid="b-chat-replied-to"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: 560, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}
            >
              <IconArrowBackUp size={13} style={{ flex: 'none' }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Replying to: {message.replyTo.title}</span>
            </div>
          )}
          <div
            style={{
              maxWidth: 560,
              padding: '10px 14px',
              borderRadius: 'var(--dbx-radius)',
              background: 'var(--dbx-accent-soft)',
              color: 'var(--dbx-text-primary)',
              fontSize: 14.5,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
            }}
          >
            {message.question}
          </div>
        </div>
      )}
      {sentFiles}
      {filesLine && (
        <div
          data-testid="b-chat-files-used"
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}
        >
          <IconPaperclip size={13} style={{ flexShrink: 0 }} />
          <span>{filesLine}</span>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* The charts, ONCE, in the place each state wants them: above the
            spinner while the turn works (a chart it has already drawn is an
            answer in itself, and it is built from the event's own spec), and
            under the answer when it arrives — before the documents, because
            a chart answers the question on screen and a document is
            something to take away. */}
        {dropped ? (
          <>
            {chartCards}
            {message.answer && (
              <div style={{ fontSize: 14.5, lineHeight: 1.65, color: 'var(--dbx-text-primary)' }}>
                <Markdown>{message.answer}</Markdown>
              </div>
            )}
            <LostContact onRetry={onReconnect} />
          </>
        ) : answering ? (
          <>
            {chartCards}
            <Thinking
              events={message.toolEvents}
              startedAt={askedAt}
              below={
                // A question the person asked and is waiting on — not a
                // bot's own note, a schedule or an alert.
                !message.origin && message.question.trim() ? (
                  <DidYouKnow
                    projectId={projectId}
                    question={message.question}
                    sessionId={sessionId}
                    startedAt={askedAt}
                    view="business"
                  />
                ) : undefined
              }
            />
          </>
        ) : (
          <>
            <div style={{ fontSize: 14.5, lineHeight: 1.65, color: 'var(--dbx-text-primary)' }}>
              <Markdown>{message.answer}</Markdown>
            </div>
            {chartCards}
          </>
        )}
        {reports.map((artifact) => (
          <ReportCard
            key={`${artifact.reportId}-${artifact.version}`}
            projectId={projectId}
            artifact={artifact}
            libraryHref={businessReportsHref()}
          />
        ))}

        {/* What the assistant proposed changing, and where that stands —
            shown, never actionable. The phone draws the same line: applying
            one writes to project configuration, and that decision belongs
            where the whole change can be read. */}
        {(message.proposals ?? []).map((proposal) => (
          <ProposalCard
            key={proposal.id}
            projectId={projectId}
            proposal={proposal}
            canActOn={false}
            onResolved={onProposalResolved}
          />
        ))}

        {!answering && !dropped && <DataChecked events={message.toolEvents} />}
        <Sources sources={message.sources} projectId={projectId} />
      </div>
    </div>
  );
}

/**
 * How many queries an answer ran on the project's data. This view shows no
 * steps, so without it an answer checked in the warehouse read the same as
 * one taken from the findings alone (Can, 23 Dec). A count, never the SQL;
 * a query that failed checked nothing and is not counted.
 */
export function dataQueryCount(events?: ToolEvent[]): number {
  return (events ?? []).filter((e) => e.name === 'query_data' && !e.error).length;
}

function DataChecked({ events }: { events?: ToolEvent[] }) {
  const n = dataQueryCount(events);
  if (n === 0) return null;
  return (
    <div
      data-testid="b-chat-data-checked"
      style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}
    >
      <IconDatabase size={13} style={{ flexShrink: 0 }} />
      <span>
        Checked against your data ({n} {n === 1 ? 'query' : 'queries'})
      </span>
    </div>
  );
}

/**
 * This screen stopped hearing about a turn.
 *
 * Not an error and not an answer: the turn may still be running, and the
 * one thing on offer is to go and look again. Never a resend — the model
 * would run twice for one question, and the reader would pay for both.
 */
function LostContact({ onRetry }: { onRetry?: () => void }) {
  return (
    <div
      data-testid="b-chat-lost-contact"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        padding: '10px 12px',
        borderRadius: 'var(--dbx-radius)',
        border: '1px solid var(--dbx-border-default)',
        background: 'var(--dbx-surface-muted)',
      }}
    >
      <span style={{ fontSize: 13.5, color: 'var(--dbx-text-secondary)' }}>
        Lost track of this answer. It may still be on its way.
      </span>
      {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        data-testid="b-chat-reconnect"
        style={{
          padding: '5px 12px',
          borderRadius: 'var(--dbx-radius)',
          border: '1px solid var(--dbx-border-strong)',
          background: 'var(--dbx-surface)',
          color: 'var(--dbx-text-primary)',
          fontSize: 13,
          fontWeight: 600,
          fontFamily: 'inherit',
          cursor: 'pointer',
        }}
      >
        Look again
      </button>
      )}
    </div>
  );
}

/** The citations under an answer, folded away until asked for. */
function Sources({
  sources,
  projectId,
}: {
  sources: SearchResultItem[];
  /** On every citation, like every other address naming a finding. */
  projectId: string;
}) {
  const [open, setOpen] = useState(false);
  if (!sources || sources.length === 0) return null;
  return (
    <div data-testid="b-chat-sources">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        style={{
          // A control, not a line of body text. Folded away it was the
          // same grey as everything around it, and a reader looking for
          // where an answer came from could not see that there was
          // anywhere to click.
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 10px',
          borderRadius: 'var(--dbx-radius-pill)',
          border: '1px solid var(--dbx-border-default)',
          background: 'var(--dbx-accent-soft)',
          color: 'var(--dbx-accent)',
          fontSize: 12.5,
          fontWeight: 700,
          fontFamily: 'inherit',
          cursor: 'pointer',
        }}
      >
        {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        Sources ({sources.length})
      </button>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6 }}>
          {sources.map((source) => {
            // With the conversation's project: a citation copied to a
            // colleague, or opened after another tab moved the shared
            // cookie, otherwise looks the finding up in the wrong one.
            const href = businessFindingHref(source, projectId);
            const body = (
              <>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {source.name || source.title}
                </span>
                {source.severity && (
                  <span style={{ fontSize: 11, color: 'var(--dbx-text-tertiary)' }}>{source.severity}</span>
                )}
              </>
            );
            const style = {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 8px',
              borderRadius: 'var(--dbx-radius)',
              fontSize: 13,
              color: 'var(--dbx-text-primary)',
              textDecoration: 'none',
            } as const;
            // A knowledge-source citation has no screen in this view, so it
            // is named rather than linked somewhere that would explain it
            // needs the full one.
            return href ? (
              <Link key={source.id} href={href} className="dbx-b-row" style={style}>
                {body}
              </Link>
            ) : (
              <span key={source.id} style={style}>
                {body}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The line under a question while its answer is on the way: what it is doing
 * now, from the steps polled so far (see `answerStatus`), under this view's
 * own spinner — and under it, once the wait is long enough, "Did you know".
 */
function Thinking({
  events,
  startedAt,
  below,
}: {
  events?: ToolEvent[];
  startedAt?: number;
  below?: React.ReactNode;
}) {
  // The Assistant, or the bot, working while it answers; a spinner where
  // neither is known.
  const face = useContext(ThinkingFace);
  return (
    <AnswerStatusLine
      testId="b-chat-thinking"
      events={events}
      startedAt={startedAt}
      below={below}
      spinner={
        face ?? <span
          style={{
            display: 'block',
            width: 14,
            height: 14,
            borderRadius: '50%',
            border: '2px solid var(--dbx-accent)',
            borderTopColor: 'transparent',
            animation: 'dbx-b-spin 700ms linear infinite',
          }}
        />
      }
    />
  );
}

/** The card the next question replies to, above the box to type in. */
function ReplyingTo({ title, onDismiss }: { title: string; onDismiss: () => void }) {
  return (
    <div
      data-testid="b-chat-replying-to"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 8px 6px 12px',
        borderRadius: 'var(--dbx-radius)',
        border: '1px solid var(--dbx-border-default)',
        background: 'var(--dbx-accent-soft)',
        fontSize: 13,
        color: 'var(--dbx-text-secondary)',
      }}
    >
      <IconArrowBackUp size={15} style={{ flex: 'none', color: 'var(--dbx-accent)' }} />
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Replying to: <b style={{ color: 'var(--dbx-text-primary)' }}>{title}</b>
      </span>
      <button
        type="button"
        aria-label="Don't reply to this card"
        title="Don't reply to this card"
        onClick={onDismiss}
        data-testid="b-chat-replying-to-dismiss"
        style={{ flex: 'none', border: 0, background: 'transparent', color: 'var(--dbx-text-tertiary)', cursor: 'pointer', padding: 2, display: 'inline-flex' }}
      >
        <IconX size={14} />
      </button>
    </div>
  );
}

/** Starting another conversation, from inside this one. */
export function NewChatLink() {
  return (
    <NewChatAnchor
      testId="b-chat-new"
      // The page's one primary action, as the portal draws it.
      className="dbx-b-btn dbx-b-btn-primary"
    >
      <IconPlus size={15} />
      New question
    </NewChatAnchor>
  );
}
