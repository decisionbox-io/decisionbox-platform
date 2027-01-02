/**
 * What a pending answer says it is doing.
 *
 * The words are shared with the mobile app, so each branch is pinned here:
 * before any step, from the latest step's tool, after a long gap, and the
 * time and last-step lines under them.
 */

import {
  answerStatus,
  clipLine,
  formatElapsed,
  LONG_GAP_MS,
  REVIEWING_TEXTS,
  STARTING_TEXTS,
  STILL_WORKING,
} from '@/lib/answer-status';
import type { ToolEvent } from '@/lib/ask-api';

function ev(name: string, extra: Partial<ToolEvent> = {}): ToolEvent {
  return { round: 1, name, ...extra };
}

/** The text for one latest step, early on and at the first rotation. */
function textFor(events: ToolEvent[], tick = 0): string {
  return answerStatus(events, 1000, 1000, tick).text;
}

describe('before any step', () => {
  it('rotates through the four starting lines, and keeps cycling', () => {
    expect([0, 1, 2, 3, 4, 5].map((t) => textFor([], t))).toEqual([
      'Thinking…',
      'Reading your question…',
      'Looking at what your data holds…',
      'Planning how to answer…',
      'Thinking…',
      'Reading your question…',
    ]);
  });

  it('reads no events the same as an empty list', () => {
    expect(answerStatus(undefined, 0, 0, 2).text).toBe(STARTING_TEXTS[2]);
  });

  it('announces the phase, not the rotation', () => {
    expect(answerStatus([], 7000, 7000, 2).announce).toBe('Thinking…');
  });
});

describe('from the latest step', () => {
  it.each(['list_tables', 'lookup_schema', 'search_tables', 'glossary'])('%s looks at the tables', (name) => {
    expect(textFor([ev(name)])).toBe('Looking at the tables…');
  });

  it('describe_table names the table it read', () => {
    expect(textFor([ev('describe_table', { args: { table: 'orders' } })])).toBe('Reading the columns of orders…');
  });

  it('describe_table without a table name looks at the tables', () => {
    expect(textFor([ev('describe_table')])).toBe('Looking at the tables…');
    expect(textFor([ev('describe_table', { args: { table: 42 } })])).toBe('Looking at the tables…');
  });

  it('a query that came back rotates through reviewing it', () => {
    const events = [ev('query_data', { args: { purpose: 'Monthly revenue' } })];
    expect([0, 1, 2, 3, 4].map((t) => textFor(events, t))).toEqual([
      'Reviewing the results…',
      'Checking the numbers…',
      'Deciding what to look at next…',
      'Putting it together…',
      'Reviewing the results…',
    ]);
    expect(answerStatus(events, 9000, 9000, 3).announce).toBe(REVIEWING_TEXTS[0]);
  });

  it('a query that failed is being fixed', () => {
    expect(textFor([ev('query_data', { error: 'column "x" does not exist' })])).toBe('Fixing a query…');
  });

  it.each([
    ['search_insights', 'Searching past findings…'],
    ['search_sources', 'Searching your documents…'],
    ['search_knowledge', 'Searching your documents…'],
    ['run_python', 'Reading your files…'],
    ['view_image', 'Reading your files…'],
    ['render_chart', 'Drawing the chart…'],
    ['generate_report', 'Writing the report…'],
    ['edit_report', 'Writing the report…'],
    ['report_style_profile', 'Writing the report…'],
    ['remember', 'Updating its notes…'],
    ['forget', 'Updating its notes…'],
    ['get_notes', 'Updating its notes…'],
    ['update_brief', 'Updating its notes…'],
    ['schedule_question', 'Setting up the schedule…'],
    ['cancel_schedule', 'Setting up the schedule…'],
    ['pause_schedule', 'Setting up the schedule…'],
    ['search_conversation', 'Looking back through your conversation…'],
    ['propose_note', 'Working on it…'],
    ['something_new', 'Working on it…'],
  ])('%s → %s', (name, text) => {
    expect(textFor([ev(name)])).toBe(text);
    expect(answerStatus([ev(name)], 1000, 1000, 1).text).toBe(text);
  });

  it('reads only the LATEST step', () => {
    expect(textFor([ev('list_tables'), ev('query_data'), ev('render_chart')])).toBe('Drawing the chart…');
  });
});

describe('a long gap', () => {
  it('alternates the phase with "still working" once no step has come for 45s', () => {
    const events = [ev('search_insights')];
    expect(answerStatus(events, 60_000, LONG_GAP_MS, 15).text).toBe(STILL_WORKING);
    expect(answerStatus(events, 60_000, LONG_GAP_MS, 16).text).toBe('Searching past findings…');
    expect(answerStatus(events, 60_000, LONG_GAP_MS, 17).text).toBe(STILL_WORKING);
  });

  it('keeps the phase rotating between them', () => {
    const events = [ev('query_data')];
    expect(answerStatus(events, 90_000, 50_000, 16).text).toBe(REVIEWING_TEXTS[0]);
    expect(answerStatus(events, 90_000, 50_000, 18).text).toBe(REVIEWING_TEXTS[1]);
  });

  it('applies before any step too, and is announced once', () => {
    const status = answerStatus([], 46_000, 46_000, 15);
    expect(status.text).toBe(STILL_WORKING);
    expect(status.announce).toBe(STILL_WORKING);
  });

  it('is not said before 45s', () => {
    const status = answerStatus([ev('query_data')], 60_000, LONG_GAP_MS - 1, 15);
    expect(status.text).not.toBe(STILL_WORKING);
    expect(status.announce).toBe(REVIEWING_TEXTS[0]);
  });
});

describe('the time taken', () => {
  it('is not shown for the first ten seconds', () => {
    expect(answerStatus([], 9_999, 9_999, 3).elapsed).toBeUndefined();
  });

  it('is shown from ten seconds', () => {
    expect(answerStatus([], 10_000, 10_000, 3).elapsed).toBe('10s');
    expect(answerStatus([], 65_400, 2_000, 0).elapsed).toBe('1m 05s');
  });

  it('formats seconds and minutes', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(12_900)).toBe('12s');
    expect(formatElapsed(60_000)).toBe('1m 00s');
    expect(formatElapsed(65_000)).toBe('1m 05s');
    expect(formatElapsed(12 * 60_000)).toBe('12m 00s');
    expect(formatElapsed(-5)).toBe('0s');
  });
});

describe('the last step', () => {
  it('is the latest query’s purpose', () => {
    const status = answerStatus(
      [
        ev('query_data', { args: { purpose: 'Discover available tables' } }),
        ev('query_data', { args: { purpose: 'Monthly revenue by region' } }),
        ev('render_chart'),
      ],
      1000,
      1000,
      0,
    );
    expect(status.lastStep).toBe('Monthly revenue by region');
  });

  it('is plain, one line, and clipped to 80 characters', () => {
    const purpose = `Compare  repeat buyers\nacross ${'every region and every month '.repeat(4)}`;
    const status = answerStatus([ev('query_data', { args: { purpose } })], 1000, 1000, 0);
    expect(status.lastStep!.length).toBeLessThanOrEqual(80);
    expect(status.lastStep!.length).toBeGreaterThan(70);
    expect(status.lastStep!.endsWith('…')).toBe(true);
    expect(status.lastStep).toMatch(/^Compare repeat buyers across every region/);
  });

  it('is absent with no query, or when the latest query said no purpose', () => {
    expect(answerStatus([ev('list_tables')], 1000, 1000, 0).lastStep).toBeUndefined();
    expect(
      answerStatus(
        [ev('query_data', { args: { purpose: 'An older one' } }), ev('query_data', { args: { sql: 'SELECT 1' } })],
        1000,
        1000,
        0,
      ).lastStep,
    ).toBeUndefined();
  });

  it('is shown for a failed query too', () => {
    const status = answerStatus([ev('query_data', { args: { purpose: 'Retry: monthly GMV' }, error: 'boom' })], 1000, 1000, 0);
    expect(status.text).toBe('Fixing a query…');
    expect(status.lastStep).toBe('Retry: monthly GMV');
  });
});

describe('clipLine', () => {
  it('leaves a short line alone and collapses whitespace', () => {
    expect(clipLine('  a\n b  ', 80)).toBe('a b');
  });

  it('ends a long one with an ellipsis inside the limit', () => {
    expect(clipLine('abcdefghij', 5)).toBe('abcd…');
  });
});
