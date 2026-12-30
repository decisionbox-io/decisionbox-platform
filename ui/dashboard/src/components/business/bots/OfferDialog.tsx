'use client';

// Setting up something a bot offered — with an answer in Ask, or on a
// suggestion card — with every part of it editable before it is made: which
// bot (or a new one, and its name), the title, the question, the condition
// for an alert, and when it runs (once at a moment, or every day, week,
// month or few hours). Escape, Cancel and the backdrop leave it; Tab stays
// inside it while it is open, and the focus goes back where it was.

import { useEffect, useId, useRef, useState } from 'react';
import type { ScheduleRequest } from '@/lib/bots-api';

/** Which bot it goes to: one of the person's, or a new one with this name. */
export type OfferTarget = { botId: string; botName: string } | { newBot: string };

type Repeat = 'once' | 'day' | 'week' | 'month' | 'hours';

/** The timing as the editor holds it. */
export interface TimingFields {
  repeat: Repeat;
  /** For once: YYYY-MM-DD. */
  date: string;
  /** HH:MM, for once, day, week and month. */
  time: string;
  /** "mon".."sun", for week. */
  weekdays: string[];
  /** 1–28, for month. */
  day: number;
  /** 1–24, for hours. */
  hours: number;
}

export const WEEKDAYS: { key: string; label: string }[] = [
  { key: 'mon', label: 'Mon' },
  { key: 'tue', label: 'Tue' },
  { key: 'wed', label: 'Wed' },
  { key: 'thu', label: 'Thu' },
  { key: 'fri', label: 'Fri' },
  { key: 'sat', label: 'Sat' },
  { key: 'sun', label: 'Sun' },
];

const pad = (n: number) => String(n).padStart(2, '0');

function tomorrow(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The editor's fields from a request, with plain defaults for the parts it leaves out. */
export function timingOf(req: ScheduleRequest, now: Date = new Date()): TimingFields {
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(req.at ?? '');
  const t: TimingFields = {
    repeat: 'week',
    date: local?.[1] ?? tomorrow(now),
    time: local?.[2] ?? req.time ?? '09:00',
    weekdays: req.weekdays?.length ? req.weekdays.map((d) => d.toLowerCase().slice(0, 3)) : ['mon'],
    day: req.day_of_month && req.day_of_month >= 1 && req.day_of_month <= 28 ? req.day_of_month : 1,
    hours: req.hours && req.hours >= 1 && req.hours <= 24 ? req.hours : 24,
  };
  if (req.at) t.repeat = 'once';
  else if (req.every === 'day' || req.every === 'week' || req.every === 'month' || req.every === 'hours') t.repeat = req.every;
  return t;
}

/** What is wrong with the timing, or ''. */
export function timingProblem(t: TimingFields): string {
  if (t.repeat === 'once' && (!t.date || !t.time)) return 'Pick a day and a time.';
  if (t.repeat !== 'hours' && !/^\d{2}:\d{2}$/.test(t.time)) return 'Pick a time.';
  if (t.repeat === 'week' && t.weekdays.length === 0) return 'Pick at least one day of the week.';
  if (t.repeat === 'month' && !(t.day >= 1 && t.day <= 28)) return 'Pick a day of the month between 1 and 28.';
  if (t.repeat === 'hours' && !(t.hours >= 1 && t.hours <= 24)) return 'Pick between 1 and 24 hours.';
  return '';
}

/** The request the server takes, from the editor's fields. */
export function requestOf(
  base: { title: string; question: string; only_if?: string; timezone?: string },
  t: TimingFields,
): ScheduleRequest {
  const req: ScheduleRequest = { title: base.title.trim(), question: base.question.trim() };
  const onlyIf = base.only_if?.trim();
  if (onlyIf) req.only_if = onlyIf;
  if (base.timezone) req.timezone = base.timezone;
  switch (t.repeat) {
    case 'once':
      return { ...req, at: `${t.date}T${t.time}` };
    case 'day':
      return { ...req, every: 'day', time: t.time };
    case 'week':
      return { ...req, every: 'week', time: t.time, weekdays: WEEKDAYS.map((d) => d.key).filter((d) => t.weekdays.includes(d)) };
    case 'month':
      return { ...req, every: 'month', time: t.time, day_of_month: t.day };
    case 'hours':
      return { ...req, every: 'hours', hours: t.hours };
  }
}

// The portal's text field: 10px corners, the input border, a faint shadow.
const field: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: 40,
  padding: '8px 12px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
  color: 'var(--dbx-text-primary)',
  fontSize: 14,
  fontFamily: 'inherit',
};

const small: React.CSSProperties = { ...field, width: 'auto' };

const label: React.CSSProperties = { display: 'block', fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--dbx-text-primary)', marginBottom: 6 };

const button: React.CSSProperties = {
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

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]';

const NEW = '__new';

export function OfferDialog({
  offer,
  bots,
  fixedBot,
  newBot,
  initialBotId,
  onConfirm,
  onCancel,
}: {
  /** What was offered: the fields it opens with. */
  offer: ScheduleRequest;
  /** The person's started bots to choose from (unless `fixedBot`). */
  bots?: { id: string; name: string }[];
  /** The bot it goes to, not to be changed: a suggestion card's own. */
  fixedBot?: { id: string; name: string };
  /** A new bot was offered, with this name: it can be chosen and renamed. */
  newBot?: string;
  /** The bot chosen first; without it, the new bot when there is one, else the first. */
  initialBotId?: string;
  /** Makes it; a rejection's message is shown in the dialog. */
  onConfirm: (target: OfferTarget, req: ScheduleRequest) => Promise<unknown>;
  onCancel: () => void;
}) {
  const ids = useId();
  const id = (part: string) => `${ids}-${part}`;
  const box = useRef<HTMLDivElement>(null);
  const [botId, setBotId] = useState<string>(
    fixedBot?.id ?? initialBotId ?? (newBot !== undefined ? NEW : bots?.[0]?.id ?? ''),
  );
  const [name, setName] = useState(newBot ?? '');
  const [title, setTitle] = useState(offer.title ?? '');
  const [question, setQuestion] = useState(offer.question ?? '');
  const [onlyIf, setOnlyIf] = useState(offer.only_if ?? '');
  const [timing, setTiming] = useState<TimingFields>(() => timingOf(offer));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alertOffered = Boolean(offer.only_if);
  const alert = onlyIf.trim() !== '';
  const set = (change: Partial<TimingFields>) => setTiming((t) => ({ ...t, ...change }));

  // The first field has the focus; the element that opened it gets it back.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => opener?.focus?.();
  }, []);

  const options = fixedBot ? [fixedBot] : bots ?? [];
  const chosen = options.find((b) => b.id === botId);

  const go = async () => {
    const problem = !question.trim()
      ? 'Write the question it should answer.'
      : botId === NEW && !name.trim()
        ? 'Give the new bot a name.'
        : botId !== NEW && !chosen
          ? 'Pick a bot.'
          : timingProblem(timing);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const req = requestOf({ title, question, only_if: onlyIf, timezone: offer.timezone }, timing);
    try {
      await onConfirm(botId === NEW ? { newBot: name.trim() } : { botId, botName: chosen!.name }, req);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="b-offer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 400,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'rgba(11, 19, 36, 0.55)',
      }}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id('title')}
        data-testid="b-offer"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
            return;
          }
          if (e.key !== 'Tab') return;
          const reachable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE));
          if (reachable.length === 0) return;
          const edge = e.shiftKey ? reachable[0] : reachable[reachable.length - 1];
          if (document.activeElement !== edge) return;
          e.preventDefault();
          (e.shiftKey ? reachable[reachable.length - 1] : reachable[0]).focus();
        }}
        style={{
          width: '100%',
          maxWidth: 480,
          maxHeight: 'calc(100vh - 32px)',
          overflowY: 'auto',
          padding: '20px 22px 18px',
          borderRadius: 'var(--dbx-radius-lg)',
          background: 'var(--dbx-surface)',
          color: 'var(--dbx-text-primary)',
          boxShadow: '0 18px 48px rgba(0,0,0,0.25)',
        }}
      >
        <h2 id={id('title')} style={{ margin: 0, fontSize: 18, lineHeight: '24px', fontWeight: 700, letterSpacing: '-0.02em' }}>
          {alert ? 'Set up an alert' : 'Schedule this question'}
        </h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void go();
          }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 14 }}
        >
          <div>
            {fixedBot ? (
              <>
                <div style={label}>Bot</div>
                <div data-testid="b-offer-bot-fixed" style={{ fontSize: 14 }}>{fixedBot.name}</div>
              </>
            ) : (
              <>
              <label style={label} htmlFor={id('bot')}>Bot</label>
              <select id={id('bot')} data-testid="b-offer-bot" value={botId} onChange={(e) => setBotId(e.target.value)} style={field} disabled={busy}>
                {options.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
                {newBot !== undefined && <option value={NEW}>New bot{name.trim() ? `: ${name.trim()}` : ''}</option>}
              </select>
              </>
            )}
          </div>
          {botId === NEW && (
            <div>
              <label style={label} htmlFor={id('name')}>New bot&rsquo;s name</label>
              <input id={id('name')} data-testid="b-offer-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} style={field} disabled={busy} />
              <div style={{ fontSize: 12, marginTop: 4, color: 'var(--dbx-text-tertiary)' }}>
                It asks you a few questions before it starts, beginning with this.
              </div>
            </div>
          )}
          <div>
            <label style={label} htmlFor={id('t')}>Title</label>
            <input id={id('t')} data-testid="b-offer-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} style={field} disabled={busy} />
          </div>
          <div>
            <label style={label} htmlFor={id('q')}>Question</label>
            <textarea id={id('q')} data-testid="b-offer-question" value={question} rows={3} onChange={(e) => setQuestion(e.target.value)} style={{ ...field, resize: 'vertical' }} disabled={busy} />
          </div>
          {alertOffered && (
            <div>
              <label style={label} htmlFor={id('if')}>Only tell me if</label>
              <input id={id('if')} data-testid="b-offer-only-if" value={onlyIf} onChange={(e) => setOnlyIf(e.target.value)} style={field} disabled={busy} />
              <div style={{ fontSize: 12, marginTop: 4, color: 'var(--dbx-text-tertiary)' }}>
                Leave it empty to get the answer every time.
              </div>
            </div>
          )}
          <fieldset style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }} disabled={busy}>
            <legend style={{ ...label, padding: 0 }}>When</legend>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select aria-label="How often" data-testid="b-offer-repeat" value={timing.repeat} onChange={(e) => set({ repeat: e.target.value as Repeat })} style={small}>
                <option value="once">Once</option>
                <option value="day">Every day</option>
                <option value="week">Every week</option>
                <option value="month">Every month</option>
                <option value="hours">Every few hours</option>
              </select>
              {timing.repeat === 'once' && (
                <input type="date" aria-label="Day" data-testid="b-offer-date" value={timing.date} onChange={(e) => set({ date: e.target.value })} style={small} />
              )}
              {timing.repeat === 'month' && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  on day
                  <input type="number" min={1} max={28} aria-label="Day of the month" data-testid="b-offer-day" value={timing.day} onChange={(e) => set({ day: Number(e.target.value) })} style={{ ...small, width: 64 }} />
                </label>
              )}
              {timing.repeat === 'hours' ? (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  every
                  <input type="number" min={1} max={24} aria-label="Hours" data-testid="b-offer-hours" value={timing.hours} onChange={(e) => set({ hours: Number(e.target.value) })} style={{ ...small, width: 64 }} />
                  hours
                </label>
              ) : (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  at
                  <input type="time" aria-label="Time" data-testid="b-offer-time" value={timing.time} onChange={(e) => set({ time: e.target.value })} style={small} />
                </label>
              )}
            </div>
            {timing.repeat === 'week' && (
              <div role="group" aria-label="Days of the week" style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
                {WEEKDAYS.map((d) => {
                  const on = timing.weekdays.includes(d.key);
                  return (
                    <button
                      key={d.key}
                      type="button"
                      aria-pressed={on}
                      data-testid={`b-offer-weekday-${d.key}`}
                      onClick={() => set({ weekdays: on ? timing.weekdays.filter((x) => x !== d.key) : [...timing.weekdays, d.key] })}
                      style={{
                        ...button,
                        padding: '5px 9px',
                        fontSize: 12.5,
                        borderColor: on ? 'var(--dbx-accent)' : 'var(--dbx-border-default)',
                        background: on ? 'var(--dbx-accent-soft)' : 'var(--dbx-surface)',
                        color: on ? 'var(--dbx-accent)' : 'var(--dbx-text-secondary)',
                      }}
                    >
                      {d.label}
                    </button>
                  );
                })}
              </div>
            )}
            {offer.timezone && timing.repeat !== 'hours' && (
              <div style={{ fontSize: 12, marginTop: 6, color: 'var(--dbx-text-tertiary)' }}>Times are in {offer.timezone}.</div>
            )}
          </fieldset>
          {error && (
            <div role="alert" data-testid="b-offer-error" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>
              {error}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button type="button" style={button} onClick={onCancel} disabled={busy} data-testid="b-offer-cancel">
              Cancel
            </button>
            <button
              type="submit"
              style={{ ...button, background: 'var(--dbx-accent)', borderColor: 'transparent', color: 'var(--dbx-accent-text)', boxShadow: '0 6px 18px -8px color-mix(in srgb, var(--dbx-accent) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.18)', opacity: busy ? 0.6 : 1 }}
              disabled={busy}
              data-testid="b-offer-ok"
            >
              {botId === NEW ? 'Make the bot' : 'Set it up'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
