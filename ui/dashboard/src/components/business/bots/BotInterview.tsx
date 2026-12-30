'use client';

// Setting up a bot: it asks about itself — its name, what it should do, why,
// which numbers matter, when to write — and writes its own brief beside the
// conversation. Start puts the brief to work with the schedules and alerts
// the person keeps ticked. The same screen asks again for a bot at work.

import { useEffect, useRef, useState } from 'react';
import { IconAlertTriangle, IconClock } from '@tabler/icons-react';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { BRIEF_FIELDS } from '@/components/business/bots/briefFields';
import { botsApi, type Bot } from '@/lib/bots-api';

// The portal's outline button (36px, 10px corners, input border, ink).
const pill: React.CSSProperties = {
  // The portal's outline button: 36px, 10px corners, input border, ink.
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  height: 36,
  padding: '0 14px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  color: 'var(--dbx-text-primary)',
  fontFamily: 'inherit',
  fontSize: 14,
  lineHeight: '20px',
  fontWeight: 600,
  letterSpacing: '-0.005em',
  cursor: 'pointer',
};

// The portal's primary button: brand blue with its glow.
const primary: React.CSSProperties = {
  ...pill,
  border: '1px solid transparent',
  background: 'var(--dbx-accent)',
  color: 'var(--dbx-accent-text)',
  boxShadow: '0 6px 18px -8px color-mix(in srgb, var(--dbx-accent) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.18)',
};


export function BotInterview({
  projectId,
  bot,
  onChange,
  onStarted,
  onCancel,
  onDelete,
}: {
  projectId: string;
  bot: Bot;
  onChange: (bot: Bot) => void;
  onStarted: (bot: Bot) => void;
  /** Stop asking again (a bot at work keeps its brief). */
  onCancel?: () => void;
  /** Throw away a bot that was never started. */
  onDelete?: () => Promise<void>;
}) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The person's ticks, by what a proposal says rather than its id: ids are
  // positions the server renumbers after every answer.
  const [accepted, setAccepted] = useState<Record<string, boolean>>({});
  const tickKey = (p: { title: string; question: string }) => `${p.title}\u0000${p.question}`;
  const end = useRef<HTMLDivElement>(null);

  const turns = bot.interview ?? [];
  const last = turns[turns.length - 1];
  const asking = last?.role === 'bot' ? last : undefined;
  const draft = bot.draft;
  const proposals = draft?.proposals ?? [];
  const name = bot.name || 'your new bot';

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' });
  }, [turns.length]);

  const send = async (done = false) => {
    if (busy) return;
    const answer = text.trim();
    if (!done && !answer && picked.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const next = await botsApi.answer(projectId, bot.id, { answer, picked, done });
      setText('');
      setPicked([]);
      onChange(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ids = proposals.filter((p) => accepted[tickKey(p)] ?? p.accepted).map((p) => p.id);
      const res = await botsApi.start(projectId, bot.id, ids);
      onStarted(res.bot);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const choose = (c: string) => {
    if (asking?.multi) {
      setPicked((p) => (p.includes(c) ? p.filter((x) => x !== c) : [...p, c]));
      return;
    }
    if (busy) return;
    setBusy(true);
    setError(null);
    botsApi.answer(projectId, bot.id, { picked: [c] }).then(
      (next) => {
        setBusy(false);
        onChange(next);
      },
      (e: Error) => {
        setBusy(false);
        setError(e.message);
      },
    );
  };

  const canStart = Boolean(bot.name && draft?.purpose?.trim());

  return (
    <div data-testid="b-bot-interview" style={{ display: 'flex', gap: 20, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <section
        style={{
          flex: '1 1 460px',
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--dbx-surface)',
          border: '1px solid var(--dbx-border-default)',
          borderRadius: 'var(--dbx-radius-lg)',
          minHeight: 420,
        }}
      >
        <div style={{ flex: 1, padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', maxHeight: '62vh' }}>
          {turns.map((t, i) =>
            t.role === 'bot' ? (
              <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                <BotAvatar name={i === 0 && bot.status === 'draft' ? '' : bot.name} color={bot.color} shape={bot.shape} size={32} still />
                <div
                  data-testid="b-bot-interview-question"
                  style={{ background: 'var(--dbx-surface-muted)', borderRadius: '4px 14px 14px 14px', padding: '9px 13px', fontSize: 14.5, lineHeight: 1.55, maxWidth: '80%', whiteSpace: 'pre-wrap' }}
                >
                  {t.text}
                </div>
              </div>
            ) : (
              <div
                key={i}
                data-testid="b-bot-interview-answer"
                style={{ alignSelf: 'flex-end', maxWidth: '75%', background: 'var(--dbx-accent)', color: '#FFFFFF', borderRadius: '14px 14px 4px 14px', padding: '9px 13px', fontSize: 14.5, whiteSpace: 'pre-wrap' }}
              >
                {t.text}
              </div>
            ),
          )}
          {asking?.choices && asking.choices.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 36 }} data-testid="b-bot-interview-choices">
              {asking.choices.map((c) => {
                const on = picked.includes(c);
                return (
                  <button
                    key={c}
                    type="button"
                    disabled={busy}
                    onClick={() => choose(c)}
                    data-testid="b-bot-interview-choice"
                    aria-pressed={asking.multi ? on : undefined}
                    style={{ ...pill, borderRadius: 'var(--dbx-radius-pill)', background: on ? 'var(--dbx-accent)' : 'var(--dbx-accent-soft)', color: on ? 'var(--dbx-accent-text)' : 'var(--dbx-accent)', borderColor: 'transparent' }}
                  >
                    {c}
                  </button>
                );
              })}
            </div>
          )}
          {busy && (
            <div style={{ fontSize: 13, color: 'var(--dbx-text-tertiary)', paddingLeft: 36 }} data-testid="b-bot-interview-thinking">
              {bot.name ? `${bot.name} is thinking…` : 'Thinking…'}
            </div>
          )}
          <div ref={end} />
        </div>
        {error && (
          <div role="alert" style={{ padding: '0 22px 8px', fontSize: 13, color: 'var(--dbx-critical)' }}>
            {error}
          </div>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          style={{ display: 'flex', gap: 8, padding: '12px 16px', borderTop: '1px solid var(--dbx-border-default)', alignItems: 'center' }}
        >
          <input
            data-testid="b-bot-interview-input"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            placeholder={turns.length <= 1 && bot.status === 'draft' ? 'Its name…' : asking?.multi ? 'Pick any that apply, or type…' : 'Your answer…'}
            maxLength={1000}
            className="dbx-b-input" style={{ flex: 1, minWidth: 0, width: 'auto' }}
          />
          <button type="submit" disabled={busy || (!text.trim() && picked.length === 0)} style={pill} data-testid="b-bot-interview-send">
            Send
          </button>
          {bot.name && !bot.ready && (
            <button type="button" disabled={busy} onClick={() => void send(true)} style={{ ...pill, border: 0, color: 'var(--dbx-text-tertiary)' }} data-testid="b-bot-interview-enough">
              That&apos;s enough
            </button>
          )}
        </form>
      </section>

      <aside style={{ flex: '0 1 340px', minWidth: 260, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div
          data-testid="b-bot-brief"
          className="dbx-b-panel" style={{ padding: '16px 20px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
            <b style={{ fontSize: 14.5 }}>{bot.name ? `${bot.name}'s brief` : 'The brief'}</b>
            <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>fills in as you answer</span>
          </div>
          {BRIEF_FIELDS.map((f) => {
            const v = draft?.[f.key]?.trim();
            if (!v && f.hideWhenEmpty) return null;
            return (
              <div key={f.key} style={{ padding: '8px 0', borderTop: '1px solid var(--dbx-border-default)', fontSize: 13.5, lineHeight: 1.45 }}>
                <div title={f.hint} style={{ fontSize: 11, fontWeight: 600, color: 'var(--dbx-text-tertiary)' }}>{f.label}</div>
                <div data-testid={`b-bot-brief-${f.key}`} style={{ color: v ? 'var(--dbx-text-primary)' : 'var(--dbx-text-tertiary)', fontStyle: v ? 'normal' : 'italic' }}>
                  {v || 'Not yet'}
                </div>
              </div>
            );
          })}
          {draft?.after_run && (
            <div style={{ paddingTop: 8, borderTop: '1px solid var(--dbx-border-default)', fontSize: 13 }} data-testid="b-bot-brief-after-run">
              Writes after each learning session when it finds something about this.
            </div>
          )}
          {proposals.length > 0 && (
            <div style={{ paddingTop: 8, borderTop: '1px solid var(--dbx-border-default)' }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--dbx-text-tertiary)', marginBottom: 4 }}>
                Schedules and alerts
              </div>
              {proposals.map((p) => (
                <label key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '5px 0', fontSize: 13.5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    data-testid={`b-bot-proposal-${p.id}`}
                    checked={accepted[tickKey(p)] ?? p.accepted}
                    onChange={(e) => setAccepted((a) => ({ ...a, [tickKey(p)]: e.target.checked }))}
                  />
                  {p.only_if ? <IconAlertTriangle size={15} style={{ flex: 'none', marginTop: 2 }} /> : <IconClock size={15} style={{ flex: 'none', marginTop: 2 }} />}
                  <span>
                    <b>{p.title}</b>
                    <span style={{ display: 'block', fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}>
                      {p.only_if ? `Checked ${p.every ?? ''} · writes only if ${p.only_if}` : p.every}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
        <button type="button" disabled={!canStart || busy} onClick={() => void start()} style={{ ...primary, opacity: canStart ? 1 : 0.5 }} data-testid="b-bot-start">
          {bot.status === 'draft' ? `Start ${bot.name || 'the bot'}` : `Keep ${name}'s new brief`}
        </button>
        {!canStart && (
          <div style={{ fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}>
            {bot.name ? 'Answer a question or two first: the brief needs a purpose.' : 'Give it a name first.'}
          </div>
        )}
        {onCancel && (
          <button type="button" onClick={onCancel} style={{ ...pill, alignSelf: 'flex-start' }} data-testid="b-bot-interview-cancel">
            Keep the brief as it was
          </button>
        )}
        <div style={{ fontSize: 12.5, color: 'var(--dbx-text-tertiary)', lineHeight: 1.5 }}>
          You can change the brief any time, or have {bot.name || 'it'} ask you again.
        </div>
        {onDelete &&
          (!confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              style={{ ...pill, alignSelf: 'flex-start', color: 'var(--dbx-critical)' }}
              data-testid="b-bot-interview-delete"
            >
              Delete {bot.name || 'this bot'}
            </button>
          ) : (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
              <span>Delete {bot.name || 'this bot'} and its answers so far?</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  onDelete().catch((e: Error) => {
                    setError(e.message);
                    setBusy(false);
                  });
                }}
                style={{ ...pill, background: 'var(--dbx-critical-surface)', borderColor: 'transparent', color: 'var(--dbx-critical)' }}
                data-testid="b-bot-interview-delete-confirm"
              >
                Delete
              </button>
              <button type="button" onClick={() => setConfirmDelete(false)} style={pill}>
                Cancel
              </button>
            </div>
          ))}
      </aside>
    </div>
  );
}
