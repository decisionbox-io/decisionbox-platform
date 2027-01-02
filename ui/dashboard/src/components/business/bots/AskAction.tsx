'use client';

// Under an answer from the data in Ask: one of the person's bots — or a new
// one — offering to keep answering it ("Rio Watch can send you this every
// Monday at 09:00", "Tell me when the late rate goes above 15%"). The chip
// opens the dialog to set it up, with everything editable; "Not now" means
// it is not offered again. Once set up it says where it went.

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { IconAlertTriangle, IconCheck, IconClock, IconPlus } from '@tabler/icons-react';
import { OfferDialog, type OfferTarget } from '@/components/business/bots/OfferDialog';
import { announceBotsChanged } from '@/components/business/bots/useBots';
import { askAssistApi, type AssistAction } from '@/lib/ask-assist-api';
import { botsApi, type ScheduleRequest } from '@/lib/bots-api';
import { businessRoutes } from '@/lib/business/routes';

/** The timing as it reads inside a sentence: "every Monday at 09:00", "on Fri 11 Dec at 18:00". */
export function whenPhrase(when: string): string {
  return when
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/^Once · (.*), (\d{1,2}:\d{2})$/, 'on $1 at $2')
    .replace(/^Once · /, 'on ');
}

/** What the chip says: its line, and the smaller one under it. */
export function offerLines(a: AssistAction): { main: string; sub: string } {
  const when = whenPhrase(a.when);
  const why = a.why?.trim() ?? '';
  if (a.new_bot) {
    const main = a.only_if
      ? `A new bot, ${a.new_bot.name}, could tell you when ${a.only_if}`
      : `A new bot, ${a.new_bot.name}, could watch this`;
    const timing = a.only_if ? `It would check ${when}.` : `It would send you this ${when}.`;
    return { main, sub: [timing, why].filter(Boolean).join(' ') };
  }
  const who = a.bot_name || 'Your bot';
  if (a.only_if) return { main: `Tell me when ${a.only_if}`, sub: [`${who} checks ${when}.`, why].filter(Boolean).join(' ') };
  return { main: `${who} can send you this ${when}`, sub: why };
}

export function AskAction({
  projectId,
  sessionId,
  action,
}: {
  projectId: string;
  /** The Ask conversation the answer is in. */
  sessionId: string | null;
  action: AssistAction;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [bots, setBots] = useState<{ id: string; name: string }[] | null>(null);
  const [added, setAdded] = useState<{ id: string; name: string } | null>(null);
  const [gone, setGone] = useState(false);

  if (gone) return null;

  if (added) {
    return (
      <div data-testid="b-ask-action-added" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 8, fontSize: 13, color: 'var(--dbx-text-secondary)' }}>
        <IconCheck size={15} style={{ color: 'var(--dbx-positive)' }} />
        <span>
          Added to{' '}
          <Link href={businessRoutes.bot(added.id, projectId)} data-testid="b-ask-action-bot" style={{ color: 'var(--dbx-accent)', fontWeight: 600 }}>
            {added.name}
          </Link>
        </span>
      </div>
    );
  }

  const { main, sub } = offerLines(action);
  const Icon = action.new_bot ? IconPlus : action.only_if ? IconAlertTriangle : IconClock;

  const openDialog = () => {
    setOpen(true);
    // The bots to choose from: the person's started ones, read when asked.
    botsApi.list(projectId).then(
      (l) => setBots(l.bots.filter((b) => b.status === 'active').map((b) => ({ id: b.id, name: b.name }))),
      () => undefined,
    );
  };

  // The offered bot is a choice even before the list arrives (or if it fails).
  const choices = (() => {
    const list = bots ?? [];
    if (action.bot_id && !list.some((b) => b.id === action.bot_id)) {
      return [{ id: action.bot_id, name: action.bot_name || 'Your bot' }, ...list];
    }
    return list;
  })();

  const confirm = async (target: OfferTarget, req: ScheduleRequest) => {
    if ('newBot' in target) {
      const bot = await botsApi.createSeeded(projectId, { ...req, name: target.newBot, session_id: sessionId ?? undefined });
      announceBotsChanged();
      // Its interview opens, starting from this.
      router.push(businessRoutes.bot(bot.id, projectId));
      return;
    }
    await botsApi.addSchedule(projectId, target.botId, req);
    announceBotsChanged();
    setOpen(false);
    setAdded({ id: target.botId, name: target.botName });
  };

  return (
    <div data-testid="b-ask-action" data-kind={action.kind} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingTop: 8 }}>
      <button
        type="button"
        data-testid="b-ask-action-open"
        onClick={openDialog}
        title={action.why || undefined}
        style={{
          display: 'inline-flex',
          alignItems: 'flex-start',
          gap: 8,
          maxWidth: '100%',
          // The portal's panel look: white, the input border, 10px corners.
          padding: '10px 14px',
          borderRadius: 'var(--dbx-radius)',
          border: '1px solid var(--dbx-border-strong)',
          background: 'var(--dbx-surface)',
          boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
          color: 'var(--dbx-text-primary)',
          fontFamily: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <Icon size={15} style={{ flex: 'none', marginTop: 2, color: action.only_if && !action.new_bot ? 'var(--dbx-critical)' : 'var(--dbx-accent)' }} />
        <span style={{ minWidth: 0 }}>
          <span data-testid="b-ask-action-text" style={{ display: 'block', fontSize: 14, lineHeight: '20px', fontWeight: 600 }}>{main}</span>
          {sub && (
            <span data-testid="b-ask-action-why" style={{ display: 'block', marginTop: 2, fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' }}>
              {sub}
            </span>
          )}
        </span>
      </button>
      <button
        type="button"
        data-testid="b-ask-action-dismiss"
        className="dbx-b-btn dbx-b-btn-link"
        style={{ marginLeft: 8, color: 'var(--dbx-text-tertiary)' }}
        onClick={() => {
          setGone(true);
          void askAssistApi.dismissAction(projectId, action.question, sessionId);
        }}
      >
        Not now
      </button>
      {open && (
        <OfferDialog
          offer={action}
          bots={choices}
          newBot={action.new_bot?.name}
          initialBotId={action.bot_id}
          onConfirm={confirm}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}
