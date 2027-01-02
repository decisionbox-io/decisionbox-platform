// ENTERPRISE OVERLAY of components/ask/ChatPanel. It keeps the community panel's
// prop contract EXACTLY ({ projectId, seedContext?, initialQuestion?,
// showHistory? }) so the shared ChatDrawer / Ask page render this richer variant
// in the enterprise build, and adds the enterprise-only concerns layered on top:
//
//   1. Proposal cards under the assistant message (propose_* tools).
//   2. The async data-query path (202 → turn_id → durable cursor poll), with
//      resume-across-reload, inline charts, and the collapsed steps transcript.
//   3. Context seeding: seed_context is sent on the first turn of a seeded
//      conversation and a seed chip shows the active context.
//   4. A `surface` mode. The default is the Ask conversation; `playbook` is the
//      same chat maintaining the project's Playbook instead of answering
//      questions about its data. Both props are OPTIONAL, which is what keeps
//      the community prop contract above intact: the community callers pass
//      neither and get exactly today's behaviour. There is deliberately no
//      second panel — message rendering, markdown, the history menu, error
//      handling and the whole proposal apply flow are the ones already in
//      production, and a fork is what goes stale.
'use client';

import { useState } from 'react';
import { Button, Loader, TextInput, ActionIcon } from '@mantine/core';
import { IconMessageCircle, IconSend, IconBulb, IconStarFilled, IconHistory, IconClock, IconPlus, IconTrash, IconBook } from '@tabler/icons-react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SeverityBadge } from '@/components/common/UIComponents';
import { WebCitation } from '@/components/citations/CitationsFooter';
import { SearchResultItem, SeedContext } from '@/lib/api';
import ProposalCard from '@/components/projects/ProposalCard';
import { proposalPermission } from '@/lib/proposal-permissions';
import StepsPanel from '@/components/projects/StepsPanel';
import dynamic from 'next/dynamic';
import { chartEventsOf } from '@/lib/ask-api';
import { usePermissions } from '@/components/PermissionProvider';
import StyleReferenceButton from '@/components/ask/StyleReferenceButton';
import ReportCard from '@/components/ask/ReportCard';
import AnswerStatusLine from '@/components/ask/AnswerStatus';
import DidYouKnow from '@/components/ask/DidYouKnow';
import { reportArtifactsOf } from '@/lib/reports-api';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { businessFindingHref, businessReportsHref, type LinkBase } from '@/lib/business/finding-links';
import { useAskConversation, type ChatSurface } from '@/components/ask/useAskConversation';
import { useAttachments } from '@/components/ask/useAttachments';
import { AttachButton, AttachmentChips, SentFiles, useFileDrop } from '@/components/ask/AttachmentsBar';
import { useQuestionAssist } from '@/components/ask/useQuestionAssist';
import { AssistDropdown, SuggestedQuestions } from '@/components/ask/QuestionAssist';

// sourceHref stays HERE, with its route literals, for two reasons: the
// overlay-drift guard reads this file for the routes the community panel
// reaches, and keeping them in place is what proves the full view's citation
// links did not move when the business view got its own.
function sourceHref(projectId: string, src: SearchResultItem, base: LinkBase = 'full'): string | null {
  // The business view's own address for the same finding, answered elsewhere.
  if (base === 'business') return businessFindingHref(src);
  if (src.type === 'source_chunk') {
    return `/projects/${projectId}/sources`;
  }
  const type = src.type === 'insight' ? 'insights' : 'recommendations';
  if (src.discovery_id) {
    return `/projects/${projectId}/discoveries/${src.discovery_id}/${type}/${src.id}`;
  }
  return `/projects/${projectId}/${type}`;
}

// Recharts is client-only (ResponsiveContainer needs the DOM); load without SSR.
const ChartCard = dynamic(() => import('@/components/projects/ChartCard'), { ssr: false });

// ChatSurface — which conversation this panel is holding — is declared with
// the conversation itself, and re-exported here because every caller imports
// it from the panel.
export type { ChatSurface };

export interface ChatPanelProps {
  projectId: string;
  seedContext?: SeedContext;
  initialQuestion?: string;
  showHistory?: boolean;
  // surface defaults to 'ask'. Optional, so every community caller is
  // unaffected.
  surface?: ChatSurface;
  // datasourceId names the data source a playbook conversation edits, so a
  // multi-datasource project edits the Playbook the user was looking at
  // rather than whichever one happens to be primary. Ignored on 'ask'.
  datasourceId?: string;
  // initialSessionId opens one existing conversation, which is what gives a
  // conversation its own URL (the business view's /b/threads/{id}, #519).
  // Optional: every caller that omits it starts where it always did — on a new
  // chat, or on the project's resumable in-flight turn.
  initialSessionId?: string;
  // linkBase decides where a citation under an answer leads. 'full' is the
  // dashboard's own finding routes and the default, so nothing changes for
  // the Ask page or the chat drawer; 'business' keeps the link inside the
  // business view (#519).
  linkBase?: LinkBase;
  // allowProjectWrites defaults to true: a reader whose role holds the
  // permission applies a proposal and uploads a style reference here. The business view
  // is read-only, so it passes false — a proposal card becomes a record of
  // what was proposed, and the style upload is not offered (#519). Asking is
  // not a project write and is unaffected.
  allowProjectWrites?: boolean;
  // resumeInFlightTurn defaults to true, which is what the Ask page and the
  // drawer want: one screen per project, so the project's running data-query
  // turn belongs to it. A business "New chat" is explicitly a blank
  // conversation and passes false, or an unrelated turn would open in its
  // place and swallow the question just asked.
  resumeInFlightTurn?: boolean;
  // onSessionCreated fires when a turn materialises a conversation, so a
  // caller that keeps its own list of conversations (the business view's
  // sidebar and Chats screen) can pick the new one up without a reload.
  onSessionCreated?: (sessionId: string) => void;
}

// ChatPanel is the full dashboard's Ask conversation UI (page + drawer).
//
// It is PRESENTATION: the conversation itself — asking, the async data-query
// path, resume, hydration, history — is `useAskConversation`, which the
// business view's own chat screen uses as well. Two screens, two designs, one
// conversation.
//
// seedContext anchors a new conversation to an insight / recommendation and is
// sent on the first turn; initialQuestion auto-asks on mount.
export default function ChatPanel({
  projectId, seedContext, initialQuestion, showHistory = true,
  surface = 'ask', datasourceId, initialSessionId, linkBase = 'full',
  allowProjectWrites = true, resumeInFlightTurn = true, onSessionCreated,
}: ChatPanelProps) {
  const id = projectId;
  const [historyOpen, setHistoryOpen] = useState(true);
  // styleNotice reports the outcome of a style-reference upload just above the
  // composer, where the user's attention already is.
  const [styleNotice, setStyleNotice] = useState<{ message: string; ok: boolean } | null>(null);
  const { enabled: reportsEnabled } = useFeatureEnabled('reports');
  const { can, resolved: permissionsResolved } = usePermissions();
  // A proposal is a write to the project. The permission its change needs
  // decides it in the full view; the business view withholds it entirely.
  const canActOnProposal = (type: string) => {
    const [perm, fallbackRole] = proposalPermission(type);
    return allowProjectWrites && permissionsResolved && can(perm, fallbackRole);
  };
  // A style reference goes to a report route, which needs reports.generate and
  // ask.data_query (a report carries query rows).
  const mayRestyleReports = permissionsResolved && can('reports.generate', 'viewer') && can('ask.data_query', 'viewer');

  const {
    messages,
    setMessages,
    sessionId,
    loading,
    restoring,
    sessionError,
    question,
    setQuestion,
    sessions,
    priorSeedSessions,
    playbookChip,
    seedActive,
    showSeedChip,
    bottomRef,
    submit: handleSubmit,
    startNew: startNewChat,
    openSession: loadSession,
    deleteSession,
    reconnect,
    isPlaybook,
    adoptSession,
    ask: askNow,
  } = useAskConversation({
    projectId,
    seedContext,
    initialQuestion,
    surface,
    datasourceId,
    initialSessionId,
    resumeInFlightTurn,
    trackHistory: showHistory,
    onSessionCreated,
  });

  // Files attached to this conversation, read by the model on demand. Not on
  // the playbook surface: that conversation edits the Playbook and has no
  // tool that reads files.
  const attachments = useAttachments({
    projectId,
    sessionId,
    enabled: !isPlaybook,
    revision: messages.length,
    onSessionStarted: adoptSession,
  });
  // The files waiting in the composer go with the question being sent.
  const submitWithFiles = (e: React.FormEvent) => {
    if (question.trim()) attachments.markSent(messages.length);
    handleSubmit(e);
  };
  // Question help: suggestions, matches while typing, did you mean. Not on
  // the playbook surface, which is not asking questions of the data.
  const assist = useQuestionAssist({
    projectId,
    sessionId,
    draft: question,
    setDraft: setQuestion,
    turnCount: messages.length,
    busy: loading || restoring,
    enabled: !isPlaybook,
  });
  const askSuggested = (q: string) => {
    attachments.markSent(messages.length);
    void askNow(q);
  };
  const drop = useFileDrop(attachments);

  return (
    <div style={{ display: 'flex', gap: 0, height: '100%', minHeight: 0, overflow: 'hidden' }}>
      {/* Left — Chat */}
      <div {...drop.handlers} style={{ position: 'relative', flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden', padding: '16px 16px 0' }}>
        {drop.overlay}
        {(messages.length > 0 || isPlaybook) && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
            {/* Mode chip. Without it this screen is the Ask screen, and the
                difference between a conversation that answers questions and
                one that rewrites the Playbook is not something to leave the
                user to infer from the replies. */}
            {isPlaybook ? (
              <span data-testid="playbook-mode-chip" style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12,
                color: 'var(--db-purple-text)', background: 'var(--db-purple-bg)',
                border: '1px solid var(--db-border-default)', borderRadius: 6, padding: '4px 10px',
              }}>
                <IconBook size={13} />
                Editing the Playbook
                {datasourceId && <strong style={{ fontWeight: 600 }}>· {datasourceId}</strong>}
                {playbookChip && <span>· {playbookChip.pack}</span>}
              </span>
            ) : <span />}
            {messages.length > 0 ? (
            <button onClick={startNewChat} style={{
              display: 'inline-flex', alignItems: 'center', gap: 4,
              fontSize: 12, color: 'var(--db-text-link)', background: 'none',
              border: '1px solid var(--db-border-default)', borderRadius: 6,
              padding: '4px 10px', cursor: 'pointer', fontFamily: 'inherit',
            }}>
              <IconPlus size={12} /> New chat
            </button>
            ) : <span />}
          </div>
        )}

        {/* A conversation asked for by id that could not be read (#519). Said
            where the conversation would have been, with the server's own
            message: a deleted session and an unreachable API are different
            answers and the reader can act on the difference. */}
        {sessionError && (
          <div
            role="alert"
            data-testid="chat-session-error"
            style={{
              marginBottom: 12, padding: '10px 12px', fontSize: 13,
              color: 'var(--db-red-text)', background: 'var(--db-red-bg)',
              border: '1px solid var(--db-border-default)', borderRadius: 6,
            }}
          >
            {sessionError}
          </div>
        )}

        {/* Messages */}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 20, marginBottom: 12, overflowY: 'auto' }}>
          {messages.length === 0 && !loading && (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 40 }}>
              <div style={{
                width: 56, height: 56, borderRadius: 16,
                background: 'linear-gradient(135deg, var(--db-purple-bg), var(--db-blue-bg))',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>
                <IconMessageCircle size={28} color="var(--db-purple-text)" strokeWidth={1.5} />
              </div>
              <div style={{ textAlign: 'center', maxWidth: 420 }}>
                <p style={{ fontSize: 15, fontWeight: 500, color: 'var(--db-text-primary)', margin: '0 0 4px' }}>
                  {isPlaybook
                    ? 'Edit this project\u2019s Playbook'
                    : seedActive ? 'Ask about this ' + seedContext!.type : 'Ask anything about your insights'}
                </p>
                <p style={{ fontSize: 13, color: 'var(--db-text-tertiary)', margin: 0 }}>
                  {isPlaybook
                    ? 'Describe what a discovery run should watch and I\u2019ll write the analysis area, grounded in this data source\u2019s real tables. Ask me to review the areas for overlaps, or to rewrite or merge one. Nothing changes until you approve it.'
                    : 'Get answers backed by evidence from your discovery runs. Follow-up questions use conversation context.'}
                </p>
              </div>
              {seedActive && priorSeedSessions.length > 0 && (
                <div style={{ width: '100%', maxWidth: 420, marginTop: 4 }}>
                  <p style={{ fontSize: 12, fontWeight: 600, color: 'var(--db-text-tertiary)', margin: '0 0 6px', textAlign: 'left' }}>
                    Previous conversations about this {seedContext!.type}
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {priorSeedSessions.map(s => (
                      <button key={s.id} type="button" onClick={() => loadSession(s)} style={{
                        display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                        background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
                        borderRadius: 8, padding: '8px 10px', cursor: 'pointer', fontFamily: 'inherit',
                      }}
                        onMouseEnter={e => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'var(--db-bg-white)'; }}
                      >
                        <IconClock size={13} color="var(--db-text-tertiary)" style={{ flexShrink: 0 }} />
                        <span style={{ flex: 1, fontSize: 13, color: 'var(--db-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.title}</span>
                        <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)', flexShrink: 0 }}>{s.message_count || 0} msg{(s.message_count || 0) !== 1 ? 's' : ''}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {messages.map((entry, i) => (
            <div key={`${sessionId ?? 'new'}-${i}`} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <div style={{
                  background: 'var(--db-blue-bg)', color: 'var(--db-blue-text)',
                  padding: '10px 14px', borderRadius: '12px 12px 2px 12px', fontSize: 14, maxWidth: '75%',
                }}>
                  {entry.question}
                </div>
              </div>
              <SentFiles files={attachments.sentWith(i)} projectId={projectId} sessionId={sessionId} />

              <div style={{
                background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius-lg)', padding: 16,
              }}>
                {entry.toolEvents && entry.toolEvents.length > 0 && (
                  <StepsPanel events={entry.toolEvents} />
                )}

                {entry.status === 'disconnected' ? (
                  /* Polling gave up. The turn may still be running on the
                     server — its record is kept — so this is an offer to
                     look again, never a resend, which would run the model
                     twice for one question. */
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 14 }}>
                    <span style={{ color: 'var(--db-text-secondary)' }}>
                      Lost track of this answer. It may still be on its way.
                    </span>
                    {!loading && (
                      <Button
                        size="xs"
                        variant="default"
                        data-testid="chat-reconnect"
                        onClick={() => void reconnect(entry.turnId)}
                      >
                        Look again
                      </Button>
                    )}
                  </div>
                ) : entry.status === 'running' ? (
                  <AnswerStatusLine
                    testId="chat-answer-status"
                    events={entry.toolEvents}
                    startedAt={Date.parse(entry.timestamp)}
                    spinner={<Loader size="xs" />}
                    below={
                      // Not while the Playbook is being edited: that
                      // conversation is not a question of the data.
                      !isPlaybook && entry.question.trim() ? (
                        <DidYouKnow
                          projectId={id}
                          question={entry.question}
                          sessionId={sessionId}
                          startedAt={Date.parse(entry.timestamp)}
                          view={linkBase}
                        />
                      ) : undefined
                    }
                  />
                ) : (
                  <>
                    <AnswerContent answer={entry.answer} sources={entry.sources} projectId={id} linkBase={linkBase} />
                    {chartEventsOf(entry.toolEvents).length > 0 && (
                      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {chartEventsOf(entry.toolEvents).map((spec, ci) => (
                          <ChartCard key={ci} spec={spec} />
                        ))}
                      </div>
                    )}
                    {/* Any document this turn produced, offered where it was
                        asked for. Deliberately NOT gated on the reports
                        capability: turning Reports off stops new ones being
                        made, it does not take away one already made. */}
                    {reportArtifactsOf(entry.toolEvents, id).length > 0 && (
                      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {reportArtifactsOf(entry.toolEvents, id).map(a => (
                          <ReportCard
                            key={`${a.reportId}-${a.version}`}
                            projectId={id}
                            artifact={a}
                            libraryHref={linkBase === 'business' ? businessReportsHref() : undefined}
                          />
                        ))}
                      </div>
                    )}
                  </>
                )}

                {entry.proposals && entry.proposals.length > 0 && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--db-border-default)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {entry.proposals.map((p) => (
                      <ProposalCard
                        key={p.id}
                        projectId={id}
                        proposal={p}
                        canActOn={canActOnProposal(p.type)}
                        onResolved={(updated) => {
                          setMessages(prev => prev.map((m, idx) => idx !== i ? m : ({
                            ...m,
                            proposals: m.proposals.map(q => q.id === updated.id ? updated : q),
                          })));
                        }}
                      />
                    ))}
                  </div>
                )}

                {entry.sources.length > 0 && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--db-border-default)' }}>
                    <h4 style={{ fontSize: 12, fontWeight: 600, color: 'var(--db-text-tertiary)', marginBottom: 8 }}>Sources</h4>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {entry.sources.map((src, j) => {
                        // An outside page links out, with its site and the
                        // date it was read — never into the project.
                        if (src.type === 'web') {
                          return <WebCitation key={src.id} src={src} number={j + 1} striped={j % 2 === 0} />;
                        }
                        const href = sourceHref(id, src, linkBase);
                        const rowStyle = {
                          display: 'flex' as const, alignItems: 'center' as const, gap: 6, fontSize: 12,
                          color: 'var(--db-text-link)', textDecoration: 'none',
                          padding: '3px 6px', borderRadius: 4,
                          background: j % 2 === 0 ? 'var(--db-bg-muted)' : 'transparent',
                        };
                        const body = (
                          <>
                            {src.type === 'insight' ? <IconBulb size={12} color="var(--db-amber-text)" /> : <IconStarFilled size={12} color="var(--db-purple-text)" />}
                            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>[{j + 1}] {src.name || src.title}</span>
                            {src.severity && <SeverityBadge severity={src.severity} type="severity" />}
                            <span style={{ fontSize: 10, color: 'var(--db-text-tertiary)' }}>{Math.round(src.score * 100)}%</span>
                          </>
                        );
                        // A citation with nowhere to go inside this view is
                        // still a source worth naming — it just is not a link.
                        return href
                          ? <Link key={src.id} href={href} style={rowStyle}>{body}</Link>
                          : <span key={src.id} style={rowStyle}>{body}</span>;
                      })}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                  {entry.model && <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{entry.model}</span>}
                  {entry.timestamp && <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{new Date(entry.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
                </div>
              </div>
            </div>
          ))}

          {/* One status line: a turn on screen and still running shows its
              own, under its question; this is for the moment before there is
              a turn to show — a question whose request has not come back, or
              a conversation being opened. */}
          {loading && !messages.some(m => m.status === 'running') && (
            <div style={{
              background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
              borderRadius: 'var(--db-radius-lg)', padding: 24,
            }}>
              <AnswerStatusLine testId="chat-pending-status" spinner={<Loader size="xs" />} />
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        {/* Seed chip */}
        {showSeedChip && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8,
            fontSize: 12, color: 'var(--db-text-secondary)',
          }}>
            {seedContext!.type === 'insight'
              ? <IconBulb size={13} color="var(--db-amber-text)" />
              : <IconStarFilled size={13} color="var(--db-purple-text)" />}
            <span>Asking about: <strong style={{ color: 'var(--db-text-primary)' }}>{seedContext!.title}</strong></span>
          </div>
        )}

        {styleNotice && (
          <div
            role="status"
            style={{
              display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 12px',
              marginBottom: 8, borderRadius: 8, fontSize: 12, lineHeight: 1.5,
              background: styleNotice.ok ? 'var(--db-blue-bg)' : 'var(--db-red-bg)',
              color: styleNotice.ok ? 'var(--db-blue-text)' : 'var(--db-red-text)',
            }}
          >
            <span style={{ flex: 1 }}>{styleNotice.message}</span>
            <button
              type="button"
              onClick={() => setStyleNotice(null)}
              aria-label="Dismiss"
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', padding: 0 }}
            >
              ×
            </button>
          </div>
        )}

        <AttachmentChips attachments={attachments} />
        {!question.trim() && !loading && !restoring && (
          <SuggestedQuestions
            assist={assist}
            onPick={askSuggested}
            label={messages.length > 0 ? 'Ask next' : 'Suggested questions'}
          />
        )}

        {/* Input bar */}
        <form onSubmit={submitWithFiles} style={{
          position: 'sticky', bottom: 0, background: 'var(--db-bg-page)',
          paddingTop: 12, paddingBottom: 12, display: 'flex', gap: 8, alignItems: 'center',
        }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
          <AssistDropdown assist={assist} onPick={assist.accept} />
          <TextInput
            placeholder={restoring
              ? 'Opening this conversation\u2026'
              : isPlaybook
                ? 'Describe an analysis area, or ask me to review the Playbook\u2026'
                : 'Ask a question about your insights...'}
            value={question}
            onChange={e => setQuestion(e.currentTarget.value)}
            onKeyDown={e => { assist.onKeyDown(e); }}
            size="md"
            // Shut while the conversation named in the URL is still being
            // read: a follow-up sent before it arrives would start a second
            // conversation instead of continuing this one. Derived rather
            // than a flag someone has to remember to clear — it is open
            // again the moment there is a session, or an answer about why
            // there is not.
            disabled={loading || restoring}
          />
          </div>
          <AttachButton attachments={attachments} disabled={loading || restoring} />
          <ActionIcon type="submit" size="lg" variant="filled" loading={loading} disabled={restoring || attachments.pending.length > 0} style={{ height: 42, width: 42 }}>
            <IconSend size={18} />
          </ActionIcon>
          {/* Style reference — only once a conversation exists to attach it to,
              since the resolved profile is stored on the session. Never on the
              playbook surface: it uploads a reference document for a REPORT,
              and a Playbook conversation produces none. This one is
              client-side, so unlike the chart and data-query branches it does
              not go dead on its own. */}
          {reportsEnabled && sessionId && !isPlaybook && allowProjectWrites && mayRestyleReports && (
            <StyleReferenceButton
              projectId={projectId}
              sessionId={sessionId}
              onResult={(message, ok) => setStyleNotice({ message, ok })}
            />
          )}
          {showHistory && (
            <ActionIcon
              size="lg"
              variant={historyOpen ? 'light' : 'subtle'}
              color={historyOpen ? 'blue' : 'gray'}
              onClick={() => setHistoryOpen(!historyOpen)}
              style={{ height: 42, width: 42 }}
              title={historyOpen ? 'Hide history' : 'Show history'}
            >
              <IconHistory size={18} />
            </ActionIcon>
          )}
        </form>
      </div>

      {/* Right — Sessions panel (page only) */}
      {showHistory && historyOpen && (
        <div style={{
          width: 280, flexShrink: 0,
          background: 'var(--db-bg-white)',
          borderLeft: '1px solid var(--db-border-default)',
          display: 'flex', flexDirection: 'column',
          overflow: 'hidden',
        }}>
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '14px 16px', borderBottom: '1px solid var(--db-border-default)',
            flexShrink: 0,
          }}>
            <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--db-text-primary)' }}>Conversations</span>
            <button onClick={startNewChat} style={{
              fontSize: 11, color: 'var(--db-text-link)', background: 'none',
              border: 'none', cursor: 'pointer', fontFamily: 'inherit',
              display: 'flex', alignItems: 'center', gap: 3,
            }}>
              <IconPlus size={12} /> New
            </button>
          </div>

          <div style={{ flex: 1, overflowY: 'auto' }}>
            {sessions.length === 0 && (
              <div style={{ padding: 24, textAlign: 'center' }}>
                <IconClock size={24} color="var(--db-text-tertiary)" style={{ marginBottom: 8 }} />
                <p style={{ fontSize: 13, color: 'var(--db-text-tertiary)', margin: 0 }}>
                  Your conversations will appear here.
                </p>
              </div>
            )}

            {sessions.map(s => (
              <div
                key={s.id}
                onClick={() => loadSession(s)}
                style={{
                  padding: '10px 16px', cursor: 'pointer',
                  borderBottom: '1px solid var(--db-border-default)',
                  background: s.id === sessionId ? 'var(--db-blue-bg)' : 'transparent',
                  transition: 'background 80ms ease',
                  display: 'flex', alignItems: 'flex-start', gap: 8,
                }}
                onMouseEnter={e => { if (s.id !== sessionId) e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
                onMouseLeave={e => { if (s.id !== sessionId) e.currentTarget.style.background = 'transparent'; }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{
                    fontSize: 13, fontWeight: s.id === sessionId ? 600 : 500,
                    color: s.id === sessionId ? 'var(--db-blue-text)' : 'var(--db-text-primary)',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {s.title}
                  </div>
                  <div style={{ fontSize: 10, color: 'var(--db-text-tertiary)', marginTop: 3, display: 'flex', alignItems: 'center', gap: 4 }}>
                    <IconClock size={10} />
                    {formatRelativeTime(s.updated_at || s.created_at)}
                    <span>·</span>
                    {s.message_count || 0} msg{(s.message_count || 0) !== 1 ? 's' : ''}
                  </div>
                </div>
                <ActionIcon
                  size="xs" variant="subtle" color="gray"
                  onClick={(e) => deleteSession(e, s)}
                  style={{ marginTop: 2, opacity: 0.4 }}
                  onMouseEnter={e => { e.currentTarget.style.opacity = '1'; }}
                  onMouseLeave={e => { e.currentTarget.style.opacity = '0.4'; }}
                >
                  <IconTrash size={12} />
                </ActionIcon>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Renders markdown answer with interactive citation tooltips */
function AnswerContent({ answer, sources, projectId, linkBase = 'full' }: { answer: string; sources: SearchResultItem[]; projectId: string; linkBase?: LinkBase }) {
  return (
    <div className="ask-answer">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p style={{ margin: '0 0 12px', lineHeight: 1.7 }}>{processChildren(children, sources, projectId, linkBase)}</p>,
          li: ({ children }) => <li style={{ marginBottom: 4, lineHeight: 1.6 }}>{processChildren(children, sources, projectId, linkBase)}</li>,
          // An answer's image is shown as its alt text, never loaded: loading it
          // would send whatever its URL carries, unasked, to a site a web page
          // the agent read may have chosen.
          img: ({ alt }) => (alt ? <span>{alt}</span> : null),
          h1: ({ children }) => <h3 style={{ fontSize: 16, fontWeight: 600, margin: '16px 0 8px', color: 'var(--db-text-primary)' }}>{children}</h3>,
          h2: ({ children }) => <h3 style={{ fontSize: 15, fontWeight: 600, margin: '14px 0 6px', color: 'var(--db-text-primary)' }}>{children}</h3>,
          h3: ({ children }) => <h4 style={{ fontSize: 14, fontWeight: 600, margin: '12px 0 6px', color: 'var(--db-text-primary)' }}>{children}</h4>,
          strong: ({ children }) => <strong style={{ fontWeight: 600, color: 'var(--db-text-primary)' }}>{children}</strong>,
          ul: ({ children }) => <ul style={{ margin: '8px 0', paddingLeft: 20 }}>{children}</ul>,
          ol: ({ children }) => <ol style={{ margin: '8px 0', paddingLeft: 20 }}>{children}</ol>,
          table: ({ children }) => (
            <div style={{ overflowX: 'auto', margin: '8px 0' }}>
              <table style={{ borderCollapse: 'collapse', fontSize: 13, width: '100%' }}>{children}</table>
            </div>
          ),
          th: ({ children }) => <th style={{ borderBottom: '2px solid var(--db-border-default)', padding: '6px 10px', textAlign: 'left', fontWeight: 600, fontSize: 12 }}>{children}</th>,
          td: ({ children }) => <td style={{ borderBottom: '1px solid var(--db-border-default)', padding: '6px 10px', fontSize: 13 }}>{children}</td>,
          code: ({ children, className }) => {
            const isBlock = className?.includes('language-');
            return isBlock ? (
              <pre style={{ background: 'var(--db-bg-muted)', borderRadius: 6, padding: 12, overflow: 'auto', fontSize: 12, margin: '8px 0' }}>
                <code>{children}</code>
              </pre>
            ) : (
              <code style={{ background: 'var(--db-bg-muted)', padding: '1px 5px', borderRadius: 4, fontSize: '0.9em' }}>{children}</code>
            );
          },
        }}
      >
        {answer}
      </ReactMarkdown>
      <style>{`
        .ask-answer { font-size: 14px; color: var(--db-text-primary); }
        .ask-answer > *:first-child { margin-top: 0; }
        .ask-answer > *:last-child { margin-bottom: 0; }
        .cite-ref { position: relative; display: inline; }
        .cite-ref .cite-badge {
          display: inline-flex; align-items: center; justify-content: center;
          font-size: 10px; font-weight: 700; color: var(--db-blue-text);
          background: var(--db-blue-bg); border-radius: 4px; padding: 0 4px;
          min-width: 16px; height: 16px; cursor: pointer; vertical-align: super;
          line-height: 1; text-decoration: none; transition: background 100ms ease; margin: 0 1px;
        }
        .cite-ref .cite-badge:hover { background: var(--db-blue-text); color: white; }
        .cite-ref .cite-tooltip {
          display: none; position: absolute; bottom: calc(100% + 6px); left: 50%;
          transform: translateX(-50%); background: var(--db-text-primary); color: white;
          padding: 8px 12px; border-radius: 8px; font-size: 12px; line-height: 1.4;
          width: 280px; z-index: 50; pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.2);
        }
        .cite-ref .cite-tooltip::after {
          content: ''; position: absolute; top: 100%; left: 50%; transform: translateX(-50%);
          border: 5px solid transparent; border-top-color: var(--db-text-primary);
        }
        .cite-ref:hover .cite-tooltip { display: block; }
      `}</style>
    </div>
  );
}

function processChildren(children: React.ReactNode, sources: SearchResultItem[], projectId: string, linkBase: LinkBase = 'full'): React.ReactNode {
  const process = (child: React.ReactNode): React.ReactNode => {
    if (typeof child === 'string') {
      const parts = child.split(/(\[[\d,\s]+\](?:\[[\d,\s]+\])*)/g);
      if (parts.length === 1) return child;

      return parts.map((part, i) => {
        const nums = [...part.matchAll(/\d+/g)].map(m => parseInt(m[0], 10));
        if (nums.length === 0 || !part.match(/^\[[\d,\s\[\]]+\]$/)) return <span key={i}>{part}</span>;

        return (
          <span key={i}>
            {nums.map((num, j) => {
              const idx = num - 1;
              const src = sources[idx];
              if (!src) return <span key={j} className="cite-ref"><span className="cite-badge">{num}</span></span>;
              const name = src.name || src.title || '';
              if (src.type === 'web') {
                return (
                  <span key={j} className="cite-ref">
                    <a href={src.url} target="_blank" rel="noopener noreferrer" className="cite-badge">{num}</a>
                    <span className="cite-tooltip">
                      <strong>{name.length > 80 ? name.slice(0, 80) + '...' : name}</strong>
                      <span style={{ display: 'block', marginTop: 4, opacity: 0.8, fontSize: 11 }}>Web · {src.url}</span>
                    </span>
                  </span>
                );
              }
              const href = sourceHref(src.project_id || projectId, src, linkBase);
              return (
                <span key={j} className="cite-ref">
                  {/* A citation marker with nowhere to go inside this view
                      keeps its number and its tooltip, without the link. */}
                  {href
                    ? <Link href={href} className="cite-badge">{num}</Link>
                    : <span className="cite-badge">{num}</span>}
                  <span className="cite-tooltip">
                    <strong>{name.length > 80 ? name.slice(0, 80) + '...' : name}</strong>
                    {src.severity && <span style={{ marginLeft: 6, opacity: 0.7 }}>{src.severity}</span>}
                    {src.description && (
                      <span style={{ display: 'block', marginTop: 4, opacity: 0.8, fontSize: 11 }}>
                        {src.description.slice(0, 120)}{src.description.length > 120 ? '...' : ''}
                      </span>
                    )}
                  </span>
                </span>
              );
            })}
          </span>
        );
      });
    }
    if (Array.isArray(child)) return child.map((c, i) => <span key={i}>{process(c)}</span>);
    return child;
  };

  if (Array.isArray(children)) return children.map((c, i) => <span key={i}>{process(c)}</span>);
  return process(children);
}

function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}
