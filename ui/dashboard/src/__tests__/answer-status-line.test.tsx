/**
 * @jest-environment jsdom
 */

/**
 * The line under a question while its answer is on the way, on a fake clock:
 * it rotates, it shows the time taken after ten seconds, it moves on when a
 * step arrives, it says it is still working after a long gap, a screen reader
 * hears only the phase, and its clock stops with it.
 */

import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import AnswerStatusLine from '@/components/ask/AnswerStatus';
import { STILL_WORKING } from '@/lib/answer-status';
import type { ToolEvent } from '@/lib/ask-api';

const T0 = new Date('2026-12-10T10:00:00Z').getTime();

function text() {
  return screen.getByTestId('answer-status-text').textContent;
}
function announced() {
  return screen.getByTestId('answer-status-announce').textContent;
}
function advance(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}
function line(events?: ToolEvent[], startedAt: number | undefined = T0) {
  return <AnswerStatusLine events={events} startedAt={startedAt} spinner={<span data-testid="spin" />} testId="line" />;
}

const query = (purpose: string, extra: Partial<ToolEvent> = {}): ToolEvent => ({
  round: 1,
  name: 'query_data',
  args: { purpose },
  ...extra,
});

let matchMediaBefore: typeof window.matchMedia;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  matchMediaBefore = window.matchMedia;
});

afterEach(() => {
  jest.useRealTimers();
  window.matchMedia = matchMediaBefore;
});

function preferReducedMotion() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

describe('before any step', () => {
  it('rotates every three seconds', () => {
    render(line());
    expect(text()).toBe('Thinking…');
    advance(3000);
    expect(text()).toBe('Reading your question…');
    advance(3000);
    expect(text()).toBe('Looking at what your data holds…');
    advance(3000);
    expect(text()).toBe('Planning how to answer…');
    advance(3000);
    expect(text()).toBe('Thinking…');
  });

  it('is a status, announced once rather than on every rotation', () => {
    render(line());
    expect(screen.getByRole('status')).toContainElement(screen.getByTestId('answer-status-announce'));
    expect(announced()).toBe('Thinking…');
    advance(6000);
    expect(text()).toBe('Looking at what your data holds…');
    expect(announced()).toBe('Thinking…');
  });

  it('counts from its own first render when it is not told when the question was asked', () => {
    jest.setSystemTime(T0 + 30_000);
    render(<AnswerStatusLine spinner={<span />} />);
    expect(screen.queryByTestId('answer-status-elapsed')).not.toBeInTheDocument();
    advance(10_000);
    expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 10s');
  });
});

describe('the time taken', () => {
  it('appears after ten seconds and keeps counting', () => {
    render(line());
    advance(9000);
    expect(screen.queryByTestId('answer-status-elapsed')).not.toBeInTheDocument();
    advance(1000);
    expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 10s');
    advance(55_000);
    expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 1m 05s');
  });

  it('counts from when the question was asked, not from when the line appeared', () => {
    jest.setSystemTime(T0 + 70_000);
    render(line());
    expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 1m 10s');
  });
});

describe('a new step', () => {
  it('changes the phase, starts it on its first text, and is announced', () => {
    const { rerender } = render(line());
    advance(4000);
    expect(text()).toBe('Reading your question…');
    rerender(line([query('Monthly revenue by region')]));
    expect(text()).toBe('Reviewing the results…');
    expect(announced()).toBe('Reviewing the results…');
    expect(screen.getByTestId('answer-status-last-step')).toHaveTextContent('Last step: Monthly revenue by region');
    advance(3000);
    expect(text()).toBe('Checking the numbers…');
    // The rotation inside a phase is not announced.
    expect(announced()).toBe('Reviewing the results…');
  });

  it('says a failed query is being fixed, then what the next step is', () => {
    const failed = query('Monthly GMV', { error: 'column "gmv" does not exist' });
    const { rerender } = render(line([failed]));
    expect(text()).toBe('Fixing a query…');
    rerender(line([failed, { round: 2, name: 'describe_table', args: { table: 'sales' } }]));
    expect(text()).toBe('Reading the columns of sales…');
    expect(announced()).toBe('Reading the columns of sales…');
  });

  it('crossfades: the old text fades out under the new one until its animation ends', () => {
    const { rerender, container } = render(line());
    rerender(line([{ round: 1, name: 'search_insights' }]));
    const outgoing = container.querySelector('.dbx-as-out');
    expect(outgoing).toHaveTextContent('Thinking…');
    // Out of the accessibility tree: what is read out is the phase.
    expect(outgoing!.closest('[aria-hidden="true"]')).not.toBeNull();
    fireEvent.animationEnd(outgoing!);
    expect(container.querySelector('.dbx-as-out')).not.toBeInTheDocument();
    expect(text()).toBe('Searching past findings…');
  });
});

describe('a long gap', () => {
  it('alternates the phase with "still working" when no step has come for 45 seconds', () => {
    const { rerender } = render(line());
    advance(2000);
    rerender(line([{ round: 1, name: 'search_insights' }]));
    advance(44_000);
    expect(text()).toBe('Searching past findings…');
    expect(screen.queryByText(STILL_WORKING)).not.toBeInTheDocument();
    advance(1000);
    expect(text()).toBe(STILL_WORKING);
    expect(announced()).toBe(STILL_WORKING);
    advance(3000);
    expect(text()).toBe('Searching past findings…');
    advance(3000);
    expect(text()).toBe(STILL_WORKING);
  });

  it('ends when the next step arrives', () => {
    const first = { round: 1, name: 'search_insights' };
    const { rerender } = render(line([first]));
    advance(45_000);
    expect(text()).toBe(STILL_WORKING);
    rerender(line([first, { round: 2, name: 'render_chart' }]));
    expect(text()).toBe('Drawing the chart…');
    expect(announced()).toBe('Drawing the chart…');
  });
});

describe('with reduced motion', () => {
  beforeEach(preferReducedMotion);

  it('rotates every six seconds instead', () => {
    render(line());
    advance(3000);
    expect(text()).toBe('Thinking…');
    advance(3000);
    expect(text()).toBe('Reading your question…');
  });

  it('replaces the text without a crossfade', () => {
    const { rerender, container } = render(line());
    rerender(line([{ round: 1, name: 'render_chart' }]));
    expect(text()).toBe('Drawing the chart…');
    expect(container.querySelector('.dbx-as-out')).not.toBeInTheDocument();
  });
});

describe('its clock', () => {
  it('stops when the line goes', () => {
    const { unmount } = render(line());
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });
});
