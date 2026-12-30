'use client';

// One of the person's bots (#555). While it is being set up — or asked
// again — the interview; then two tabs: Updates (the cards it wrote) and
// Chat (its conversation: Ask, with its brief and memory), with its
// schedules, memory and switches beside them. Its name or avatar opens
// About (its brief, name, colour, delete).

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import BusinessChat from '@/components/business/chat/BusinessChat';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, NoProjectSelected } from '@/components/business/kit';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { BotInterview } from '@/components/business/bots/BotInterview';
import { BotSidePanel } from '@/components/business/bots/BotSidePanel';
import { BotAbout } from '@/components/business/bots/BotAbout';
import { UpdateCard } from '@/components/business/bots/UpdateCard';
import { EarlierPages } from '@/components/business/bots/EarlierPages';
import { announceBotsChanged, useTeamBots } from '@/components/business/bots/useBots';
import { businessRoutes } from '@/lib/business/routes';
import { useChatDock } from '@/components/business/chat/ChatDock';
import { botsApi, type Bot, type BotUpdate } from '@/lib/bots-api';

type Tab = 'updates' | 'chat' | 'about' | 'settings';
const TABS: { key: Tab; label: string }[] = [
  { key: 'about', label: 'About' },
  { key: 'updates', label: 'Updates' },
  { key: 'chat', label: 'Chat' },
  { key: 'settings', label: 'Bot settings' },
];

const plainButton: React.CSSProperties = {
  border: 0,
  padding: 0,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
};

export default function BotPage() {
  return (
    <Suspense fallback={<LoadingBlocks rows={2} height={140} />}>
      <Body />
    </Suspense>
  );
}

function Body() {
  const { botId } = useParams<{ botId: string }>();
  const { projectId } = useBusiness();
  // Keyed: another bot, or another project, starts the screen afresh.
  return <BotView key={`${projectId ?? 'none'}:${botId}`} botId={botId} />;
}

function BotView({ botId }: { botId: string }) {
  const { projectId, project } = useBusiness();
  const { enabled, loading: capsLoading } = useFeatureEnabled('bots');
  // Whether the reader may rename a Team Bot and change its look.
  const team = useTeamBots(projectId, enabled);
  const params = useSearchParams();
  const router = useRouter();
  const asked = params.get('tab');
  // Reply on a card: the card the next question in Chat replies to.
  const replyId = params.get('reply');
  // A Feed card's message: shown whole on Updates, scrolled to.
  const focusId = params.get('update');
  const tab: Tab = asked === 'chat' || asked === 'about' || asked === 'settings' ? asked : 'updates';
  const [bot, setBot] = useState<Bot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // Bumped when a schedule finishes running: its message and card are new.
  const [ranKey, setRanKey] = useState(0);
  // The name is a link to About: underlined on hover, and while About is open.
  const [nameHover, setNameHover] = useState(false);
  // Chat stays mounted once opened: an answer still being worked out keeps
  // being followed while the person looks at Updates or About.
  const [chatOpened, setChatOpened] = useState(tab === 'chat');
  if (tab === 'chat' && !chatOpened) setChatOpened(true);

  const load = useCallback(() => {
    if (!projectId) return;
    botsApi.open(projectId, botId).then(
      (b) => {
        setError(null);
        setBot(b);
      },
      (e: Error) => {
        if (/no such bot/i.test(e.message)) setMissing(true);
        else setError(e.message);
      },
    );
  }, [projectId, botId]);

  useEffect(() => {
    if (enabled) load();
  }, [enabled, load]);

  const goTab = (t: Tab) => {
    if (!projectId) return;
    router.replace(businessRoutes.bot(botId, projectId, t === 'updates' ? undefined : t));
  };

  const changed = (b: Bot) => {
    setBot(b);
    announceBotsChanged();
  };

  // The chat bar under the bot asks it, in its Chat; on Chat the bot's own
  // box is the bar.
  const botName = bot?.name;
  const ready = Boolean(bot && projectId && !(bot.interview?.length ?? 0));
  useChatDock(
    !ready || tab === 'chat'
      ? 'hidden'
      : {
          placeholder: `Ask ${botName} a question`,
          onAsk: (q) => {
            if (projectId) router.push(`${businessRoutes.bot(botId, projectId, 'chat')}&q=${encodeURIComponent(q)}`);
          },
          openChat: () => {
            if (projectId) router.push(businessRoutes.bot(botId, projectId, 'chat'));
          },
        },
  );

  if (!projectId) return <NoProjectSelected>Pick a project from the sidebar to see your bots in it.</NoProjectSelected>;
  if (capsLoading) return <LoadingBlocks rows={2} height={120} />;
  if (!enabled) {
    return (
      <ContentWidth>
        <EmptyState title="Bots are not available here" description="This deployment does not offer bots." testId="b-bots-unavailable" />
      </ContentWidth>
    );
  }
  if (missing) {
    return (
      <ContentWidth>
        <EmptyState
          title="No such bot here"
          description="It was deleted, or it belongs to another project."
          action={<Link href={businessRoutes.bots}>Your bots</Link>}
          testId="b-bot-missing"
        />
      </ContentWidth>
    );
  }
  if (error) return <InlineError message={error} onRetry={load} testId="b-bot-error" />;
  if (!bot) return <LoadingBlocks rows={2} height={140} />;

  const interviewing = (bot.interview?.length ?? 0) > 0;
  const isTeam = bot.kind === 'team';
  const aboutLabel = isTeam ? `About ${bot.name}: its topic` : `About ${bot.name}: its brief, name and look`;
  const heading = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      {interviewing ? (
        <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} size={48} team={bot.kind === 'team'} />
      ) : (
        <button type="button" style={{ ...plainButton, borderRadius: 'var(--dbx-radius)' }} onClick={() => goTab('about')} aria-label={aboutLabel} title={aboutLabel} data-testid="b-bot-avatar-about">
          <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} working={bot.working} size={48} team={bot.kind === 'team'} />
        </button>
      )}
      <div style={{ minWidth: 0 }}>
        <h1 data-testid="b-bot-name-title" className="dbx-b-title" style={{ margin: 0, fontSize: 32, fontWeight: 700, letterSpacing: '-0.025em', lineHeight: '40px' }}>
          {interviewing ? (
            bot.name || 'New bot'
          ) : (
            <button
              type="button"
              style={{ ...plainButton, textDecoration: tab === 'about' || nameHover ? 'underline' : undefined, textUnderlineOffset: 4 }}
              onMouseEnter={() => setNameHover(true)}
              onMouseLeave={() => setNameHover(false)}
              onClick={() => goTab('about')}
              title={aboutLabel}
              data-testid="b-bot-name-about"
            >
              {bot.name}
            </button>
          )}
        </h1>
        <div data-testid="b-bot-purpose" style={{ marginTop: 8, fontSize: 15, lineHeight: '24.375px', color: 'var(--dbx-text-secondary)' }}>
          {interviewing
            ? bot.status === 'draft'
              ? `Answer a few questions. It shapes itself from your answers and ${project?.name ? `${project.name}'s` : 'this project’s'} data.`
              : `${bot.name} is asking you again. Its brief changes only when you keep the new one.`
            : bot.brief.purpose}
        </div>
      </div>
    </div>
  );

  if (interviewing) {
    return (
      <div data-testid="b-bot" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 'var(--dbx-content-max-width)', margin: '0 auto', width: '100%' }}>
        {heading}
        <BotInterview
          projectId={projectId}
          bot={bot}
          onChange={changed}
          onStarted={(b) => {
            changed(b);
            router.replace(businessRoutes.bot(b.id, projectId, 'chat'));
          }}
          onCancel={
            bot.status === 'active'
              ? () => botsApi.cancelInterview(projectId, bot.id).then(changed, (e: Error) => setError(e.message))
              : undefined
          }
          onDelete={
            bot.status === 'draft'
              ? () =>
                  botsApi.remove(projectId, bot.id).then(() => {
                    announceBotsChanged();
                    router.push(businessRoutes.bots);
                  })
              : undefined
          }
        />
      </div>
    );
  }

  return (
    <div
      data-testid="b-bot"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        maxWidth: 'var(--dbx-content-max-width)',
        margin: '0 auto',
        width: '100%',
        ...(tab === 'chat' ? { height: 'calc(100vh - 84px - var(--dbx-b-topbar-h, 0px) - var(--dbx-b-banner-h, 0px))', minHeight: 520 } : {}),
      }}
    >
      {heading}
      <div role="tablist" className="dbx-b-tabs" style={{ marginTop: 12 }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            data-testid={`b-bot-tab-${t.key}`}
            onClick={() => goTab(t.key)}
            // The portal's tabs: 14/20, secondary, the current one ink 600
            // over a purple underline.
            style={{
              padding: '12px 0',
              border: 0,
              borderBottom: tab === t.key ? '2px solid var(--dbx-tab-active)' : '2px solid transparent',
              background: 'transparent',
              color: tab === t.key ? 'var(--dbx-text-primary)' : 'var(--dbx-text-secondary)',
              fontSize: 14,
              lineHeight: '20px',
              fontWeight: tab === t.key ? 600 : 500,
              fontFamily: 'inherit',
              cursor: 'pointer',
            }}
          >
            {t.label}
            {t.key === 'updates' && bot.unread > 0 && (
              <span data-testid="b-bot-unread" style={{ marginLeft: 6, fontSize: 12, fontWeight: 600, color: 'var(--dbx-accent)' }}>
                {bot.unread}
              </span>
            )}
          </button>
        ))}
      </div>

      {tab === 'about' && (
        <BotAbout
          projectId={projectId}
          bot={bot}
          onBot={changed}
          canManageTeam={Boolean(team?.can_manage)}
          onReshape={() => botsApi.reshape(projectId, bot.id).then(changed, (e: Error) => setError(e.message))}
          onDeleted={() => {
            announceBotsChanged();
            router.push(businessRoutes.bots);
          }}
        />
      )}
      <div
        style={{
          display: tab === 'about' ? 'none' : 'flex',
          flexDirection: 'column',
          gap: 18,
          flex: 1,
          minHeight: 0,
        }}
      >
        <div style={{ display: tab === 'settings' ? 'none' : 'flex', flex: 1, minWidth: 0, flexDirection: 'column', gap: 10, minHeight: tab === 'chat' ? 0 : undefined }}>
          {tab === 'updates' && (
            <Updates
              key={ranKey}
              projectId={projectId}
              bot={bot}
              focusId={focusId}
              onRead={() => setBot({ ...bot, unread: 0 })}
              // A suggestion set up is a new schedule beside the cards.
              onScheduled={() => setRefreshKey((k) => k + 1)}
            />
          )}
          {chatOpened && (
            <div style={{ display: tab === 'chat' ? 'flex' : 'none', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
              <Chat
                projectId={projectId}
                bot={bot}
                version={ranKey}
                replyId={tab === 'chat' ? replyId : null}
                onReplyDone={() => router.replace(businessRoutes.bot(bot.id, projectId, 'chat'))}
                onTurn={() => setRefreshKey((k) => k + 1)}
              />
            </div>
          )}
        </div>
        {tab === 'settings' && (
        <BotSidePanel
          projectId={projectId}
          bot={bot}
          onBot={changed}
          refreshKey={refreshKey}
          onRan={() => {
            load();
            setRanKey((k) => k + 1);
            announceBotsChanged();
          }}
        />
        )}
      </div>
    </div>
  );
}

function Updates({ projectId, bot, focusId, onRead, onScheduled }: { projectId: string; bot: Bot; focusId: string | null; onRead: () => void; onScheduled: () => void }) {
  const [updates, setUpdates] = useState<BotUpdate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The message a Feed card led to, scrolled to once, when it is on screen:
  // not again when the reader rates another card.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!updates || !focusId || scrolledTo.current === focusId) return;
    const el = document.querySelector('[data-testid^="b-bot-update-"][data-current]');
    if (!el) return;
    scrolledTo.current = focusId;
    el.scrollIntoView?.({ block: 'center' });
  }, [updates, focusId]);
  useEffect(() => {
    botsApi.updates(projectId, bot.id).then(
      async (u) => {
        // An older message than the latest the list serves is fetched on its
        // own, so a Feed card always lands on its message.
        if (focusId && !u.some((x) => x.id === focusId)) {
          const older = await botsApi.card(projectId, bot.id, focusId).catch(() => null);
          if (older) u = [...u, older];
        }
        setUpdates(u);
        // What is on screen is read.
        if (u.some((x) => !x.read_at)) {
          botsApi.markRead(projectId, bot.id).then(() => {
            onRead();
            announceBotsChanged();
          }, () => undefined);
        }
      },
      (e: Error) => setError(e.message),
    );
    // Once per bot: marking read must not reload the cards it just marked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, bot.id]);

  if (error) return <div role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>{error}</div>;
  if (!updates) return <LoadingBlocks rows={2} height={110} />;
  if (updates.length === 0) {
    return (
      <EmptyState
        title="Nothing yet"
        description={
          bot.kind === 'team'
            ? `${bot.name} writes here after each learning session, when something in its topic matters to you. Ask it about its topic in Chat meanwhile.`
            : `${bot.name} writes here after a learning session finds something about its job, with your scheduled answers, and when an alert holds. Talk to it in Chat meanwhile.`
        }
        testId="b-bot-updates-empty"
      />
    );
  }
  return (
    <div data-testid="b-bot-updates" style={{ display: 'flex', flexDirection: 'column' }}>
      {updates.map((u) => (
        <UpdateCard
          key={u.id}
          update={u}
          current={u.id === focusId}
          replyHref={businessRoutes.botReply(bot.id, projectId, u.id)}
          seeAllHref={bot.kind === 'team' && bot.area_id && u.discovery_id ? businessRoutes.insightsForSession(bot.area_id, u.discovery_id, projectId) : undefined}
          suggestion={{ projectId, botName: bot.name, onAnswered: (outcome) => outcome === 'accepted' && onScheduled() }}
          onNotUseful={(v) =>
            botsApi.feedback(projectId, bot.id, u.id, v).then(
              () => setUpdates((all) => all?.map((x) => (x.id === u.id ? { ...x, not_useful: v } : x)) ?? null),
              () => undefined,
            )
          }
        />
      ))}
    </div>
  );
}

function Chat({
  projectId,
  bot,
  version,
  replyId,
  onReplyDone,
  onTurn,
}: {
  projectId: string;
  bot: Bot;
  version: number;
  /** A card of this bot's the next question replies to (Reply on a card). */
  replyId: string | null;
  onReplyDone: () => void;
  onTurn: () => void;
}) {
  const { project } = useBusiness();
  const [earlier, setEarlier] = useState(false);
  // A question from the chat bar on the bot's other tabs (?q=): asked once,
  // then taken out of the address so a reload does not ask it again.
  const params = useSearchParams();
  const router = useRouter();
  const askedNow = params.get('q');
  const [asked, setAsked] = useState<{ q: string; n: number; version: number } | null>(null);
  if (askedNow && asked?.q !== askedNow) setAsked({ q: askedNow, n: Date.now(), version });
  useEffect(() => {
    if (askedNow) router.replace(businessRoutes.bot(bot.id, projectId, 'chat'));
  }, [askedNow, router, bot.id, projectId]);
  const question = asked && asked.version === version ? asked : null;
  // The card a Reply named, read for its title; a card that is not there
  // any more is no reply at all.
  const [replyCard, setReplyCard] = useState<{ id: string; title: string } | null>(null);
  useEffect(() => {
    if (!replyId) return;
    let cancelled = false;
    botsApi.card(projectId, bot.id, replyId).then(
      (c) => !cancelled && setReplyCard({ id: c.id, title: c.title }),
      () => !cancelled && onReplyDone(),
    );
    return () => {
      cancelled = true;
    };
    // Once per card named.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, bot.id, replyId]);
  const reply = replyId && replyCard?.id === replyId ? replyCard : null;
  // Keyed by the ids, not the array: a new array every render would read
  // every earlier page again after each turn.
  const pagesKey = bot.pages.join(',');
  const earlierPages = useMemo(() => (pagesKey ? pagesKey.split(',').slice(0, -1) : []), [pagesKey]);
  if (!bot.current_page) return null;
  // Earlier pages sit at the top of the chat's own transcript, so the
  // conversation reads as one, scrolling in one place.
  const before =
    earlierPages.length > 0 ? (
      <div style={{ marginBottom: 18 }}>
        {!earlier ? (
          <div style={{ display: 'flex', justifyContent: 'center' }}>
            <button type="button" data-testid="b-bot-show-earlier" className="dbx-b-btn dbx-b-btn-outline" onClick={() => setEarlier(true)}>
              Show earlier messages
            </button>
          </div>
        ) : (
          <EarlierPages projectId={projectId} pages={earlierPages} />
        )}
      </div>
    ) : null;
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <BusinessChat
        key={`${projectId}:${bot.current_page}:${version}:${question?.n ?? ''}`}
        projectId={projectId}
        projectName={project?.name}
        title={bot.name}
        sessionId={bot.current_page}
        fresh={false}
        askOnOpen={question?.q}
        surface="bot"
        // The bot itself works while it answers.
        thinkingFace={<BotAvatar name={bot.name} color={bot.color} shape={bot.shape} size={24} working team={bot.kind === 'team'} />}
        composerPlaceholder={`Message ${bot.name}…`}
        onTurnComplete={onTurn}
        replyTo={reply}
        onReplyDone={onReplyDone}
        before={before}
      />
    </div>
  );
}
