'use client';

// One card: something a bot wrote to its person unprompted — after a run, a
// scheduled answer, an alert. Its full text is also a message in the bot's
// conversation. Reply (the icon at its top right) opens that conversation
// with the card attached to the next question, so the bot answers about it
// however long ago it wrote it.
//
// On the Feed the whole card is one link to the message on its bot's page
// (Eren, 25 Dec: "entire feed box should be clickable ... remove the Ask bot
// button and More button"), where it is shown whole, with Reply and Not
// useful. Only its own buttons sit above that link.
//
// A suggestion card is the bot offering a schedule or alert for something
// its person keeps asking in Ask: "Set it up" (the offer, editable first)
// or "Not now", and once answered, what they chose. It has no Reply and no
// Not useful.

import { useState } from 'react';
import Link from 'next/link';
import { IconAlertTriangle, IconBulb, IconCheck, IconClock } from '@tabler/icons-react';
import Markdown from '@/components/common/Markdown';
import { BotAvatar, type BotState } from '@/components/business/bots/BotAvatar';
import { FeedHead, FeedTitle } from '@/components/business/home/FeedParts';
import { OfferDialog } from '@/components/business/bots/OfferDialog';
import { When } from '@/components/business/kit';
import { shortDate, time } from '@/lib/business/format';
import { botsApi, type Bot, type BotUpdate } from '@/lib/bots-api';

/**
 * The kind's pill on the Feed. A scheduled answer has none (Eren, 25 Dec):
 * the line under it already says "Your schedule · every day at 08:00".
 */
const KIND_PILL: Partial<Record<BotUpdate['kind'], string>> = {
  run: 'Bot update',
  alert: 'Alert',
  suggestion: 'Suggestion',
};

const KIND_LABEL: Record<BotUpdate['kind'], string> = {
  run: 'After a learning session',
  schedule: 'Your schedule',
  alert: 'Your alert',
  suggestion: 'Suggestion',
};

function KindIcon({ kind }: { kind: BotUpdate['kind'] }) {
  const style = { flex: 'none' as const };
  if (kind === 'alert') return <IconAlertTriangle size={14} style={style} />;
  if (kind === 'schedule') return <IconClock size={14} style={style} />;
  if (kind === 'suggestion') return <IconBulb size={14} style={style} />;
  return null;
}

/** The timing without its timezone: "every Monday at 09:00". */
const shortWhen = (every?: string) => (every ?? '').replace(/\s*\([^)]*\)\s*$/, '');

/** Where a suggestion card can be answered: its project and its bot's name. */
export interface SuggestionContext {
  projectId: string;
  botName: string;
  /** It was set up or put off: what else is on screen may change. */
  onAnswered?: (outcome: 'accepted' | 'dismissed') => void;
}

/** "Set it up" and "Not now" on a suggestion card, and what was chosen once it was answered. */
function SuggestionAnswer({ update, context }: { update: BotUpdate; context: SuggestionContext }) {
  // What the person chose here, before the list is read again.
  const [answered, setAnswered] = useState<{ outcome: 'accepted' | 'dismissed'; every?: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const outcome = answered?.outcome ?? (update.used_at ? update.outcome : undefined);

  if (outcome) {
    const every = shortWhen(answered?.every ?? update.every ?? update.offer?.when);
    return (
      <div data-testid="b-bot-suggestion-outcome" data-outcome={outcome} style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 13, color: 'var(--dbx-text-tertiary)' }}>
        {outcome === 'accepted' ? (
          <>
            <IconCheck size={14} style={{ color: 'var(--dbx-positive)' }} />
            <span>Set up{every ? ` · ${every}` : ''}</span>
          </>
        ) : (
          <span>Not now</span>
        )}
      </div>
    );
  }
  if (!update.offer) return null;

  const notNow = async () => {
    setBusy(true);
    setError(null);
    try {
      await botsApi.dismissSuggestion(context.projectId, update.bot_id, update.id);
      setAnswered({ outcome: 'dismissed' });
      context.onAnswered?.('dismissed');
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <button
          type="button"
          data-testid="b-bot-suggestion-accept"
          disabled={busy}
          onClick={() => setOpen(true)}
          className="dbx-b-btn dbx-b-btn-primary"
        >
          Set it up
        </button>
        <button
          type="button"
          data-testid="b-bot-suggestion-dismiss"
          disabled={busy}
          onClick={() => void notNow()}
          className="dbx-b-btn dbx-b-btn-outline"
        >
          Not now
        </button>
        {error && (
          <span role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>
            {error}
          </span>
        )}
      </div>
      {open && (
        <OfferDialog
          offer={update.offer}
          fixedBot={{ id: update.bot_id, name: context.botName }}
          onCancel={() => setOpen(false)}
          onConfirm={async (_target, req) => {
            const { schedule } = await botsApi.acceptSuggestion(context.projectId, update.bot_id, update.id, req);
            setOpen(false);
            setAnswered({ outcome: 'accepted', every: schedule?.every });
            context.onAnswered?.('accepted');
          }}
        />
      )}
    </>
  );
}

export function UpdateCard({
  update,
  bot,
  replyHref,
  openHref,
  current = false,
  onNotUseful,
  suggestion,
  seeAllHref,
  faceSize = 32,
  feed = false,
}: {
  update: BotUpdate;
  /** Shown on the feed, where cards of several bots are mixed. */
  bot?: Pick<Bot, 'name' | 'color'> & { shape?: string; working?: boolean; team?: boolean };
  /** Reply: the bot's Chat about this card. Not on the Feed. */
  replyHref?: string;
  /** The bot's name as a link; on the Feed, where the whole card goes. */
  openHref?: string;
  /** Shown whole, and marked: the card the reader came to see (?update=). */
  current?: boolean;
  /** A Team Bot's card: that topic's findings from that learning session. */
  seeAllHref?: string;
  /** Feedback on a card written after a run; absent where it is not offered. */
  onNotUseful?: (notUseful: boolean) => void;
  /** Where a suggestion card can be set up or put off. */
  suggestion?: SuggestionContext;
  /** The size of the bot's face: 26 on the feed, where the author leads. */
  faceSize?: number;
  /**
   * The Feed's compact card (Can, 24 Dec; Eren, 25 Dec): a header with the
   * bot's face, the kind's pill and its name, a 14px bold title, the message
   * cut to three lines, and the whole card a link to it on its bot's page.
   */
  feed?: boolean;
}) {
  const unread = !update.read_at;
  const suggesting = update.kind === 'suggestion';
  // The face says what the message is (the avatar spec): an alert leans in
  // with a ring, an unanswered suggestion asks, a message not read yet hops
  // and hands a finding out. Read messages hold still — the feed is a list.
  const faceState: BotState | undefined =
    update.kind === 'alert' && unread ? 'alert'
      : suggesting && !update.used_at ? 'ask'
        : unread ? 'found'
          : undefined;
  const [more, setMore] = useState(current);
  // The first paragraph is the message's lead; "More" shows the rest.
  const text = update.body.trim();
  const cut = text.indexOf('\n\n');
  const lead = cut > 0 ? text.slice(0, cut) : text;
  const rest = cut > 0 ? text.slice(cut + 2).trim() : '';
  const feedback = Boolean(onNotUseful && update.kind === 'run');
  // On the Feed there is no More: the card leads to the whole message.
  const hasMore = !feed && (Boolean(rest) || Boolean(seeAllHref) || feedback);
  const when = new Date(update.created_at);
  const today = !Number.isNaN(when.getTime()) && when.toDateString() === new Date().toDateString();
  return (
    <article
      data-testid={`b-bot-update-${update.id}`}
      data-kind={update.kind}
      data-current={current || undefined}
      // One panel per message, the portal's card.
      className={feed ? `dbx-b-panel dbx-b-update dbx-b-feedcard${openHref ? ' dbx-b-feedlink' : ''}` : 'dbx-b-panel dbx-b-update'}
      style={{ opacity: update.not_useful ? 0.6 : 1 }}
    >
      {feed ? (
        <>
          <FeedHead
            icon={bot ? <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} working={bot.working} team={bot.team} size={24} state={faceState} still /> : <KindIcon kind={update.kind} />}
            kind={update.kind === 'alert' ? 'alert' : 'bot'}
            label={KIND_PILL[update.kind]}
            source={bot?.name}
            when={<When at={update.created_at} />}
          />
          <FeedTitle href={openHref} read={!unread} testId="b-bot-update-title" dotTestId="b-bot-update-unread">
            {update.title}
          </FeedTitle>
        </>
      ) : (
        <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
          {bot && <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} working={bot.working} team={bot.team} size={faceSize} state={faceState} still />}
          {bot && (openHref ? (
            <Link href={openHref} data-testid="b-bot-update-open" className="dbx-b-quiet"
              style={{ fontSize: 14, fontWeight: 600, color: 'var(--dbx-text-primary)', textDecoration: 'none' }}>
              {bot.name}
            </Link>
          ) : (
            <b style={{ fontSize: 14, fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{bot.name}</b>
          ))}
          {unread && (
            <span data-testid="b-bot-update-unread" aria-label="Unread"
              style={{ width: 7, height: 7, borderRadius: '50%', flex: 'none', background: 'var(--dbx-accent)' }} />
          )}
          <time dateTime={update.created_at} style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>
            {today ? time(update.created_at) : shortDate(update.created_at)}
          </time>
        </div>
        <h2 data-testid="b-bot-update-title" style={{ margin: '12px 0 0', fontSize: 20, lineHeight: '26px', fontWeight: 700, letterSpacing: '-0.02em', color: 'var(--dbx-text-primary)' }}>
          {update.title}
        </h2>
        </>
      )}
      <div
        className={feed ? 'dbx-b-feedbody dbx-b-message dbx-b-clamp dbx-b-clamp-3' : 'dbx-b-message'}
        style={feed ? undefined : { marginTop: 8, fontSize: 15, lineHeight: '24.375px', color: 'var(--dbx-text-secondary)' }}
      >
        {update.withheld ? (
          <span data-testid="b-bot-update-withheld" style={{ fontStyle: 'italic', color: 'var(--dbx-text-tertiary)' }}>
            This answer came from the data, which your role can no longer see.
          </span>
        ) : (
          // `dbx-b-embed` maps the full view's `--db-*` text colours onto
          // this view's, so the message reads in dark mode too.
          <Markdown className="dbx-b-embed">{lead}</Markdown>
        )}
      </div>
      {suggesting && suggestion && <SuggestionAnswer update={update} context={suggestion} />}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 0', marginTop: 10, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
        <KindIcon kind={update.kind} />
        <span style={{ marginLeft: update.kind === 'run' ? 0 : 6 }}>
          {KIND_LABEL[update.kind]}
          {update.every ? ` · ${update.every}` : ''}
        </span>
        {(update.sources ?? 0) > 0 && (
          <span>
            <span aria-hidden style={{ padding: '0 8px' }}>·</span>
            {update.sources} {update.sources === 1 ? 'finding' : 'findings'} cited
          </span>
        )}
        {hasMore && !update.withheld && (
          <button type="button" data-testid="b-bot-update-more" aria-expanded={more} onClick={() => setMore((v) => !v)}
            className="dbx-b-btn dbx-b-btn-link" style={{ marginLeft: 'auto', fontSize: 14 }}>
            {more ? 'Less' : 'More'}
          </button>
        )}
      </div>
      {more && (
        <div data-testid="b-bot-update-rest" style={{ marginTop: 10 }}>
          {rest && (
            <div className="dbx-b-message" style={{ fontSize: 15, lineHeight: '24.375px', color: 'var(--dbx-text-secondary)' }}>
              <Markdown className="dbx-b-embed">{rest}</Markdown>
            </div>
          )}
          <div style={{ display: 'flex', gap: 20, marginTop: 8 }}>
            {seeAllHref && (
              <Link href={seeAllHref} data-testid="b-bot-update-see-all" className="dbx-b-btn dbx-b-btn-link">
                See all
              </Link>
            )}
            {/* Only a card the bot chose to write takes feedback: it reads
                the ones marked not useful before it writes after the next
                run. A scheduled answer or an alert comes because the person
                asked. */}
            {feedback && (
              <button type="button" data-testid="b-bot-update-not-useful" onClick={() => onNotUseful?.(!update.not_useful)}
                className="dbx-b-btn dbx-b-btn-link" style={{ color: 'var(--dbx-text-tertiary)' }}>
                {update.not_useful ? 'Marked not useful. Undo' : 'Not useful'}
              </button>
            )}
          </div>
        </div>
      )}
      {!suggesting && ((!feed && replyHref) || seeAllHref) && (
        // The portal's action row: an outline button, then a link. On the
        // Feed only the topic's findings, a place the message does not lead.
        <div className={feed ? 'dbx-b-feedactions' : undefined} style={feed ? undefined : { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16, marginTop: 16 }}>
          {/* Wraps rather than run past the card: a bot's name can be 40
              characters, too long for one line on a phone. */}
          {!feed && replyHref && (
            <Link href={replyHref} data-testid="b-bot-update-reply" className="dbx-b-btn dbx-b-btn-outline"
              style={{ whiteSpace: 'normal', height: 'auto', minHeight: 36, maxWidth: '100%', padding: '7px 14px', textAlign: 'left' }}>
              {bot ? `Ask ${bot.name}` : 'Reply'}
            </Link>
          )}
          {seeAllHref && (
            <Link href={seeAllHref} className="dbx-b-btn dbx-b-btn-link" data-testid="b-bot-update-findings">
              View findings →
            </Link>
          )}
        </div>
      )}
    </article>
  );
}
