// What a pending answer says it is doing.
//
// A grounded answer can take a minute or two, and one word that never changes
// for all of it reads as a screen that has stopped. Like the chat products
// people already know, the line under the question says what the assistant is
// doing now — from the steps the conversation is already polling, and a
// clock. Nothing here asks the server for more: an event is written when a
// tool FINISHES, so the latest event says what has just been done, and the
// line says what comes of it.
//
// The mobile app says the same words at the same moments; keep the two in
// step.
//
// Pure, so the choice of words is tested apart from the component that
// animates them (`components/ask/AnswerStatus.tsx`).

import type { ToolEvent } from '@/lib/ask-api';

/** How often a phase's text rotates, and how often with reduced motion. */
export const ROTATE_MS = 3000;
export const ROTATE_MS_REDUCED = 6000;
/** When the elapsed time starts to show. */
export const SHOW_ELAPSED_AFTER_MS = 10_000;
/** How long without a new step before the line says it is still working. */
export const LONG_GAP_MS = 45_000;
/** How much of the last query's purpose is shown. */
export const LAST_STEP_MAX = 80;

/** Before the first step: rotated, and cycled for as long as it lasts. */
export const STARTING_TEXTS = [
  'Thinking…',
  'Reading your question…',
  'Looking at what your data holds…',
  'Planning how to answer…',
] as const;

/** After a query came back: rotated until the next step. */
export const REVIEWING_TEXTS = [
  'Reviewing the results…',
  'Checking the numbers…',
  'Deciding what to look at next…',
  'Putting it together…',
] as const;

/** Alternated with the phase's text after a long gap. */
export const STILL_WORKING = 'Still working — some questions take a minute or two…';

export interface AnswerStatus {
  /**
   * What is on screen now. Rotates within a phase, and alternates with
   * STILL_WORKING after a long gap.
   */
  text: string;
  /**
   * What a screen reader is told: the phase's own text, unchanged while the
   * visible text rotates, so it is announced when the phase changes and not
   * every few seconds.
   */
  announce: string;
  /** "12s", "1m 05s" — once the answer has taken long enough to say so. */
  elapsed?: string;
  /** The purpose of the latest query, clipped, when there is one. */
  lastStep?: string;
}

/** "12s", "1m 05s", "12m 00s". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m === 0 ? `${s}s` : `${m}m ${String(s).padStart(2, '0')}s`;
}

/** One line of plain text, at most [max] characters with the ellipsis. */
export function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function argString(ev: ToolEvent, key: string): string {
  const v = ev.args?.[key];
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * The phase's texts — one, or several to rotate through — from the latest
 * step's tool name.
 */
function phaseTexts(latest: ToolEvent | undefined): readonly string[] {
  if (!latest) return STARTING_TEXTS;
  switch (latest.name) {
    case 'list_tables':
    case 'lookup_schema':
    case 'search_tables':
    case 'glossary':
      return ['Looking at the tables…'];
    case 'describe_table': {
      const table = clipLine(argString(latest, 'table'), 48);
      return [table ? `Reading the columns of ${table}…` : 'Looking at the tables…'];
    }
    case 'query_data':
      return latest.error ? ['Fixing a query…'] : REVIEWING_TEXTS;
    case 'search_insights':
      return ['Searching past findings…'];
    // The Q&A loop's knowledge search is search_knowledge; the read-only
    // tools' is search_sources. Both search the project's documents.
    case 'search_sources':
    case 'search_knowledge':
      return ['Searching your documents…'];
    // Attached files are read by running code over them, and pictures are
    // looked at (askfiles).
    case 'run_python':
    case 'view_image':
      return ['Reading your files…'];
    case 'render_chart':
      return ['Drawing the chart…'];
    case 'generate_report':
    case 'edit_report':
    case 'report_style_profile':
      return ['Writing the report…'];
    case 'remember':
    case 'forget':
    case 'get_notes':
    case 'update_brief':
      return ['Updating its notes…'];
    case 'schedule_question':
    case 'cancel_schedule':
    case 'pause_schedule':
      return ['Setting up the schedule…'];
    case 'search_conversation':
      return ['Looking back through your conversation…'];
    default:
      return ['Working on it…'];
  }
}

/**
 * What a pending answer says, from the steps polled so far and the time.
 *
 * [msSinceStart] runs from when the question was asked; [msSinceLastEvent]
 * from the latest step (from the start when there is none); [tick] counts
 * rotations within the current phase, so a new phase opens on its first
 * text.
 */
export function answerStatus(
  events: ToolEvent[] | undefined,
  msSinceStart: number,
  msSinceLastEvent: number,
  tick: number,
): AnswerStatus {
  const list = events ?? [];
  const latest = list.length > 0 ? list[list.length - 1] : undefined;
  const texts = phaseTexts(latest);
  const step = Math.max(0, Math.floor(tick));
  const longGap = msSinceLastEvent >= LONG_GAP_MS;

  let text: string;
  if (longGap) {
    // Every other rotation says it is still working; the phase's own text
    // keeps its turn in between.
    text = step % 2 === 1 ? STILL_WORKING : texts[Math.floor(step / 2) % texts.length];
  } else {
    text = texts[step % texts.length];
  }

  const status: AnswerStatus = {
    text,
    announce: longGap ? STILL_WORKING : texts[0],
  };
  if (msSinceStart >= SHOW_ELAPSED_AFTER_MS) status.elapsed = formatElapsed(msSinceStart);

  // The LATEST query's purpose, or nothing: an older one under "Last step"
  // would say something that is no longer true.
  const lastQuery = [...list].reverse().find((ev) => ev.name === 'query_data');
  const purpose = lastQuery ? argString(lastQuery, 'purpose') : '';
  if (purpose) status.lastStep = clipLine(purpose, LAST_STEP_MAX);
  return status;
}
