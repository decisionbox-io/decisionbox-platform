'use client';

// Beside a bot's cards and its chat: its schedules and alerts — labelled,
// with Run now, an on/off switch and delete, and when they run on hover; a
// one-time one that ran shows as done, with no switch —
// what it keeps in mind, and the switches: write after runs, on the phone
// too, and by email too — that one only where the deployment can send email
// (capability `email`). Deleting a schedule, an alert or a note asks first.
// Everything here is the person's own; the server resolves every route to
// the signed-in person.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IconAlertCircle, IconAlertTriangle, IconCheck, IconClock, IconLoader2, IconPlayerPlayFilled, IconX } from '@tabler/icons-react';
import { ConfirmDialog } from '@/components/business/bots/ConfirmDialog';
import { TagPill } from '@/components/business/kit';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { botsApi, type Bot, type BotNote, type BotSchedule } from '@/lib/bots-api';

// The portal's panel (white, hairline, 14px corners) under an eyebrow head.
const box: React.CSSProperties = {
  background: 'var(--dbx-surface)',
  border: '1px solid var(--dbx-border-default)',
  borderRadius: 'var(--dbx-radius-lg)',
  boxShadow: '0 1px 2px rgba(11, 19, 36, 0.04)',
  padding: '16px 20px',
};

const head: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  gap: 16,
  marginBottom: 8,
  fontSize: 12,
  lineHeight: '18px',
  fontWeight: 700,
  letterSpacing: '0.12em',
  textTransform: 'uppercase',
  color: 'var(--dbx-accent)',
};
const headNote: React.CSSProperties = { fontWeight: 400, letterSpacing: 0, textTransform: 'none', fontSize: 12, color: 'var(--dbx-text-tertiary)' };
const item: React.CSSProperties = { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '10px 0', borderTop: '1px solid var(--dbx-border-default)', fontSize: 14, lineHeight: '20px' };
const muted: React.CSSProperties = { display: 'block', fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' };

function when(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** How often a schedule that is running is read again. */
const POLL_MS = 3000;
/** A run that has not finished by then is not waited for any more. */
const STALE_MS = 15 * 60 * 1000;

const ago = (iso: string | undefined, now: number) => (iso ? now - new Date(iso).getTime() : Infinity);

/** Whether a schedule is waiting to run now, or running. */
export function isBusy(s: BotSchedule, now: number = Date.now()): boolean {
  if (s.run_requested_at) return ago(s.run_requested_at, now) < STALE_MS;
  return (s.last_status === 'running' || s.last_status === 'started') && ago(s.last_run_at, now) < STALE_MS;
}

/** What its last run did, in words; '' when it has not run yet. */
export function lastRunWords(s: BotSchedule, now: number = Date.now()): string {
  if (isBusy(s, now)) return s.run_requested_at ? 'Starting…' : 'Running…';
  const status = s.last_status ?? '';
  if (!status || !s.last_run_at) return '';
  const lead = `${s.only_if ? 'Last checked' : 'Last run'} ${when(s.last_run_at)}`;
  if (status === 'running' || status === 'started') return `${lead}: it did not finish`;
  if (status === 'answered') return `${lead}: sent`;
  if (status === 'alerted') return `${lead}: it held, so it was sent`;
  if (status === 'checked: not met') return `${lead}: it did not hold, so nothing was sent`;
  return `${lead}: ${status}`;
}

/** What a schedule's tooltip says: when it runs next, and how it went last. */
export function scheduleHint(s: BotSchedule, now: number = Date.now()): string[] {
  const lines = [
    s.done
      ? 'Done: it ran once and does not run again. Run now still runs it.'
      : s.enabled
        ? s.next_run_at
          ? `${s.once_at ? 'Runs once' : 'Next run'}: ${when(s.next_run_at)}`
          : 'Next run: not set'
        : 'Paused: it runs only when you press Run now.',
  ];
  lines.push(lastRunWords(s, now) || (s.only_if ? 'Not checked yet.' : 'Not run yet.'));
  return lines;
}

function failedLast(s: BotSchedule): boolean {
  return /^(failed|skipped|stopped)/.test(s.last_status ?? '') && !isBusy(s);
}

/** Shows a few lines on hover or focus, under what it wraps. */
function HoverNote({ lines, testId, children }: { lines: string[]; testId: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div
      style={{ position: 'relative', minWidth: 0, flex: 1, cursor: 'default' }}
      tabIndex={0}
      aria-describedby={id}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      <div
        id={id}
        role="tooltip"
        data-testid={testId}
        hidden={!open}
        style={{
          position: 'absolute',
          left: 0,
          top: 'calc(100% + 4px)',
          zIndex: 30,
          minWidth: 220,
          maxWidth: 300,
          padding: '8px 10px',
          borderRadius: 'var(--dbx-radius)',
          background: 'var(--dbx-text-primary)',
          color: 'var(--dbx-surface)',
          fontSize: 12,
          lineHeight: 1.5,
          boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
          pointerEvents: 'none',
        }}
      >
        {lines.map((l) => (
          <div key={l}>{l}</div>
        ))}
      </div>
    </div>
  );
}

/** A small on/off switch. */
function Toggle({ on, label, onChange, testId }: { on: boolean; label: string; onChange: (on: boolean) => void; testId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={on ? 'On. Click to pause.' : 'Paused. Click to turn on.'}
      data-testid={testId}
      onClick={() => onChange(!on)}
      style={{
        position: 'relative',
        width: 32,
        height: 18,
        flex: 'none',
        borderRadius: 9,
        border: 0,
        padding: 0,
        cursor: 'pointer',
        background: on ? 'var(--dbx-accent)' : 'var(--dbx-border-strong)',
        transition: 'background 120ms',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 2,
          left: on ? 16 : 2,
          width: 14,
          height: 14,
          borderRadius: '50%',
          background: '#FFFFFF',
          transition: 'left 120ms',
        }}
      />
    </button>
  );
}

function RunNow({ busy, alert, name, onRun, testId }: { busy: boolean; alert: boolean; name: string; onRun: () => void; testId: string }) {
  const label = busy ? 'Running…' : alert ? `Run now: ${name} checks it and writes only if it holds` : `Run now: ${name} answers it and writes to you`;
  return (
    <button
      type="button"
      aria-label={busy ? 'Running…' : 'Run now'}
      title={label}
      disabled={busy}
      onClick={onRun}
      data-testid={testId}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 24,
        height: 24,
        flex: 'none',
        padding: 0,
        borderRadius: '50%',
        border: '1px solid var(--dbx-border-strong)',
        background: 'var(--dbx-surface)',
        color: busy ? 'var(--dbx-accent)' : 'var(--dbx-text-primary)',
        cursor: busy ? 'default' : 'pointer',
      }}
    >
      {busy ? (
        <IconLoader2 size={13} style={{ animation: 'dbx-b-spin 700ms linear infinite' }} />
      ) : (
        <IconPlayerPlayFilled size={11} />
      )}
    </button>
  );
}

/** "Done · ran Fri 11 Dec, 18:00" for a one-time schedule that ran. */
export function doneWords(s: BotSchedule): string {
  const ran = when(s.done_at ?? s.last_run_at);
  return ran ? `Done · ran ${ran}` : 'Done';
}

function ScheduleRow({
  schedule: s,
  name,
  onRun,
  onEnabled,
  onRemove,
}: {
  schedule: BotSchedule;
  name: string;
  onRun: () => void;
  onEnabled: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const alert = Boolean(s.only_if);
  // A one-time one that ran: nothing left to switch on or off.
  const done = Boolean(s.done);
  const dim = done || !s.enabled;
  return (
    <div
      style={{ ...item, gap: 8 }}
      data-testid="b-bot-schedule"
      data-kind={alert ? 'alert' : 'schedule'}
      data-paused={s.enabled || done ? undefined : 'true'}
      data-done={done ? 'true' : undefined}
    >
      <HoverNote lines={scheduleHint(s)} testId={`b-bot-schedule-hint-${s.id}`}>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <TagPill
            color={alert ? 'var(--dbx-critical)' : 'var(--dbx-accent)'}
            background={alert ? 'var(--dbx-critical-surface)' : 'var(--dbx-accent-soft)'}
            icon={alert ? <IconAlertTriangle size={12} /> : <IconClock size={12} />}
          >
            {alert ? 'Alert' : 'Schedule'}
          </TagPill>
          {failedLast(s) && (
            <span data-testid={`b-bot-schedule-failed-${s.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11.5, color: 'var(--dbx-critical)' }}>
              <IconAlertCircle size={12} /> Last run failed
            </span>
          )}
        </span>
        <span style={{ display: 'block', marginTop: 4, fontWeight: 600, color: dim ? 'var(--dbx-text-tertiary)' : undefined }}>{s.title}</span>
        <span style={muted}>{s.every}</span>
        {alert && <span style={muted}>Only if {s.only_if}</span>}
        {done && (
          <span data-testid={`b-bot-schedule-done-${s.id}`} style={{ ...muted, display: 'flex', alignItems: 'center', gap: 4, color: 'var(--dbx-positive)' }}>
            <IconCheck size={12} /> {doneWords(s)}
          </span>
        )}
      </HoverNote>
      <span style={{ display: 'flex', gap: 6, alignItems: 'center', flex: 'none' }}>
        <RunNow busy={isBusy(s)} alert={alert} name={name} onRun={onRun} testId={`b-bot-run-${s.id}`} />
        {!done && <Toggle on={s.enabled} label={`${s.title} on`} onChange={onEnabled} testId={`b-bot-enabled-${s.id}`} />}
        <Remove label={`Delete "${s.title}"`} testId={`b-bot-unschedule-${s.id}`} onClick={onRemove} />
      </span>
    </div>
  );
}

function Remove({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} data-testid={testId}
      style={{ marginLeft: 'auto', flex: 'none', border: 0, background: 'transparent', color: 'var(--dbx-text-tertiary)', cursor: 'pointer', padding: 2 }}>
      <IconX size={15} />
    </button>
  );
}

function Switch({ checked, onChange, label, testId }: { checked: boolean; onChange: (v: boolean) => void; label: string; testId: string }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0', fontSize: 14, lineHeight: '20px', cursor: 'pointer' }}>
      <span>{label}</span>
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
    </label>
  );
}

export function BotSidePanel({
  projectId,
  bot,
  onBot,
  refreshKey,
  onRan,
}: {
  projectId: string;
  bot: Bot;
  onBot: (bot: Bot) => void;
  /** Changes when the conversation may have changed what is listed here. */
  refreshKey?: number;
  /** A schedule finished running: there may be a new message and card. */
  onRan?: () => void;
}) {
  const [schedules, setSchedules] = useState<BotSchedule[] | null>(null);
  const [notes, setNotes] = useState<BotNote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The ones running at the last read: one that is no longer has finished.
  const running = useRef<Set<string>>(new Set());
  const ran = useRef(onRan);
  useEffect(() => {
    ran.current = onRan;
  }, [onRan]);

  const take = useCallback((list: BotSchedule[]) => {
    const now = Date.now();
    const busy = new Set(list.filter((s) => isBusy(s, now)).map((s) => s.id));
    const finished = [...running.current].some((id) => !busy.has(id));
    running.current = busy;
    setSchedules(list);
    if (finished) ran.current?.();
  }, []);

  const load = useCallback(() => {
    const failed = (e: Error) => setError(e.message);
    botsApi.schedules(projectId, bot.id).then(take, failed);
    botsApi.notes(projectId, bot.id).then(setNotes, failed);
  }, [projectId, bot.id, take]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const anyBusy = schedules?.some((s) => isBusy(s)) ?? false;
  useEffect(() => {
    if (!anyBusy) return;
    const t = setInterval(() => botsApi.schedules(projectId, bot.id).then(take, () => undefined), POLL_MS);
    return () => clearInterval(t);
  }, [anyBusy, projectId, bot.id, take]);

  const replace = (u: BotSchedule) => setSchedules((list) => list?.map((x) => (x.id === u.id ? u : x)) ?? null);
  const fail = (e: Error) => setError(e.message);
  const runNow = (s: BotSchedule) =>
    botsApi.runSchedule(projectId, bot.id, s.id).then((u) => {
      setError(null);
      running.current.add(u.id);
      replace(u);
    }, fail);
  const setEnabled = (s: BotSchedule, enabled: boolean) =>
    botsApi.setScheduleEnabled(projectId, bot.id, s.id, enabled).then((u) => {
      setError(null);
      replace(u);
    }, fail);

  // Deleting a schedule, an alert or a note asks first.
  const [confirm, setConfirm] = useState<
    { kind: 'schedule'; item: BotSchedule } | { kind: 'note'; item: BotNote } | null
  >(null);

  // Offered only where the deployment can send email: its licence, and
  // Settings → Email set up.
  const { enabled: canEmail } = useFeatureEnabled('email');
  const toggle = (change: { after_run?: boolean; push?: boolean; email?: boolean }) =>
    botsApi.change(projectId, bot.id, change).then(onBot, (e: Error) => setError(e.message));

  return (
    <aside
      data-testid="b-bot-side"
      // The Bot settings tab's whole page, at its full height: it used to sit
      // beside the chat with a 320px basis, which in this column clipped it
      // to 320px and scrolled it inside itself.
      style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
    >
      {error && <div role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>{error}</div>}
      {confirm?.kind === 'schedule' && (
        <ConfirmDialog
          title={confirm.item.only_if ? 'Delete this alert?' : 'Delete this schedule?'}
          body={
            <>
              {confirm.item.done ? (
                <>&ldquo;{confirm.item.title}&rdquo; is removed. The cards it already wrote stay.</>
              ) : (
                <>&ldquo;{confirm.item.title}&rdquo; stops for good. To stop it for now, switch it off instead. The cards it already wrote stay.</>
              )}
            </>
          }
          confirm="Delete"
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            botsApi.deleteSchedule(projectId, bot.id, confirm.item.id).then(() => {
              setConfirm(null);
              load();
            })
          }
        />
      )}
      {confirm?.kind === 'note' && (
        <ConfirmDialog
          title="Forget this?"
          body={
            <>
              {bot.name} will no longer keep in mind: &ldquo;{confirm.item.text}&rdquo;
            </>
          }
          confirm="Forget"
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            botsApi.deleteNote(projectId, bot.id, confirm.item.id).then(() => {
              setConfirm(null);
              load();
            })
          }
        />
      )}
      <div style={box} data-testid="b-bot-schedules">
        <div style={head}>
          <span>Schedules and alerts</span>
          <span style={headNote}>{schedules?.length ?? ''}</span>
        </div>
        {schedules && schedules.length === 0 && (
          <div style={{ fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
            None. Ask {bot.name} for something regularly (&ldquo;every Monday at 9, …&rdquo;) or to tell you only when something happens.
          </div>
        )}
        {schedules?.map((s) => (
          <ScheduleRow
            key={s.id}
            schedule={s}
            name={bot.name}
            onRun={() => void runNow(s)}
            onEnabled={(v) => void setEnabled(s, v)}
            onRemove={() => setConfirm({ kind: 'schedule', item: s })}
          />
        ))}
      </div>

      <div style={box} data-testid="b-bot-notes">
        <div style={head}>
          <span>What I keep in mind</span>
          <span style={headNote}>{notes?.length ?? ''}</span>
        </div>
        {notes && notes.length === 0 && (
          <div style={{ fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>Nothing yet. Tell {bot.name} &ldquo;remember that …&rdquo;.</div>
        )}
        {notes?.map((n) => (
          <div key={n.id} style={item} data-testid="b-bot-note">
            <span>• {n.text}</span>
            <Remove label="Forget this" testId={`b-bot-forget-${n.id}`} onClick={() => setConfirm({ kind: 'note', item: n })} />
          </div>
        ))}
      </div>

      <div style={box}>
        <div style={head}>Write to me</div>
        <Switch
          label={bot.kind === 'team' ? 'After each learning session, when it matters to me' : "After a learning session, when it's about my job"}
          checked={bot.after_run}
          onChange={(v) => void toggle({ after_run: v })}
          testId="b-bot-switch-after-run"
        />
        <Switch label="On my phone too" checked={bot.push} onChange={(v) => void toggle({ push: v })} testId="b-bot-switch-push" />
        {canEmail && (
          <Switch label="By email too" checked={Boolean(bot.email)} onChange={(v) => void toggle({ email: v })} testId="b-bot-switch-email" />
        )}
      </div>
    </aside>
  );
}
