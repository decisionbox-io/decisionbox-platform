/**
 * @jest-environment jsdom
 */

/**
 * "Did you know" under a pending answer, on a fake clock: the client reads
 * the route's envelope and drops what it cannot show; the block asks once,
 * only after five seconds, turns over every eight (twelve with reduced
 * motion), offers dots, links each line to its finding in the view it is
 * shown in, shows nothing when there is nothing, and ignores a response that
 * comes back after it has gone.
 */

import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { DidYouKnowItem } from '@/lib/ask-assist-api';
import DidYouKnow from '@/components/ask/DidYouKnow';
import AnswerStatusLine from '@/components/ask/AnswerStatus';
import { didYouKnowHref } from '@/lib/did-you-know';

const didYouKnow = jest.fn();
jest.mock('@/lib/ask-assist-api', () => {
  const actual = jest.requireActual('@/lib/ask-assist-api');
  return { ...actual, askAssistApi: { ...actual.askAssistApi, didYouKnow: (...a: unknown[]) => didYouKnow(...a) } };
});
const { askAssistApi: realApi } = jest.requireActual('@/lib/ask-assist-api');

const T0 = new Date('2026-12-10T10:00:00Z').getTime();

const ITEMS: DidYouKnowItem[] = [
  { text: 'Did you know voucher orders cancel at 2.43% vs 0.57% for credit card?', finding_id: 'ins-1', finding_kind: 'insight', discovery_id: 'run-7' },
  { text: 'Did you know orders into Rio arrive late 13.5% of the time?', finding_id: 'ins-2', finding_kind: 'insight', discovery_id: 'run-7' },
  { text: 'Did you know freight is 26.3% of the price on Northeast lanes?', finding_id: 'rec-1', finding_kind: 'recommendation', discovery_id: 'run-7' },
];

// Every pending answer is its own: the block asks once per project,
// question and moment asked, across remounts and so across tests too.
let n = 0;
function nextQuestion() {
  n += 1;
  return `Which payment types cancel most? (${n})`;
}

function advance(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}
async function settle() {
  await act(async () => {});
}
function link() {
  return screen.getByTestId('did-you-know-link');
}

let matchMediaBefore: typeof window.matchMedia;
beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  didYouKnow.mockReset();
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

/** Rendered, waited out, and the lines in. */
async function shown(items: DidYouKnowItem[], props: Partial<React.ComponentProps<typeof DidYouKnow>> = {}) {
  didYouKnow.mockResolvedValue(items);
  const question = props.question ?? nextQuestion();
  const view = render(<DidYouKnow projectId="p1" question={question} startedAt={T0} view="business" {...props} />);
  advance(5000);
  await settle();
  return view;
}

describe('the client', () => {
  const fetchBefore = global.fetch;
  afterEach(() => {
    global.fetch = fetchBefore;
  });
  function respond(status: number, body: unknown) {
    const fetchMock = jest.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('posts the question and the session, and reads the items out of the envelope', async () => {
    const fetchMock = respond(200, {
      data: {
        items: [
          ITEMS[0],
          { text: 'Did you know a line with no finding?' },
          { text: '  ', finding_id: 'x', finding_kind: 'insight' },
          { text: 'Did you know a kind nobody can open?', finding_id: 'x', finding_kind: 'source_chunk' },
          ITEMS[2],
        ],
      },
    });
    const got = await realApi.didYouKnow('p1', 'Which payment types cancel most?', 's1');
    expect(got).toEqual([ITEMS[0], ITEMS[2]]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/projects/p1/ask/assist/didyouknow');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ question: 'Which payment types cancel most?', session_id: 's1' });
  });

  it('answers an empty list for no items, no data, a failure or no network', async () => {
    respond(200, { data: { items: [] } });
    expect(await realApi.didYouKnow('p1', 'q', null)).toEqual([]);
    respond(200, { data: { items: null } });
    expect(await realApi.didYouKnow('p1', 'q', null)).toEqual([]);
    respond(200, { data: null });
    expect(await realApi.didYouKnow('p1', 'q', null)).toEqual([]);
    respond(500, { error: 'boom' });
    expect(await realApi.didYouKnow('p1', 'q', null)).toEqual([]);
    global.fetch = jest.fn().mockRejectedValue(new TypeError('offline')) as unknown as typeof fetch;
    expect(await realApi.didYouKnow('p1', 'q', null)).toEqual([]);
  });

  it('sends no session for a conversation that has none yet', async () => {
    const fetchMock = respond(200, { data: { items: [] } });
    await realApi.didYouKnow('p1', 'q', null);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ question: 'q' });
  });
});

describe('when it asks', () => {
  it('not before the answer has been pending for five seconds, then once, with the question and session', async () => {
    didYouKnow.mockResolvedValue(ITEMS);
    const question = nextQuestion();
    render(<DidYouKnow projectId="p1" question={question} sessionId="s1" startedAt={T0} view="business" />);
    advance(4999);
    expect(didYouKnow).not.toHaveBeenCalled();
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
    advance(1);
    await settle();
    expect(didYouKnow).toHaveBeenCalledTimes(1);
    expect(didYouKnow).toHaveBeenCalledWith('p1', question, 's1');
    expect(link()).toHaveTextContent(ITEMS[0].text);
    advance(60_000);
    expect(didYouKnow).toHaveBeenCalledTimes(1);
  });

  it('counts the five seconds from when the question was asked', async () => {
    didYouKnow.mockResolvedValue(ITEMS);
    render(<DidYouKnow projectId="p1" question={nextQuestion()} startedAt={T0 - 3000} view="business" />);
    advance(1999);
    expect(didYouKnow).not.toHaveBeenCalled();
    advance(1);
    await settle();
    expect(didYouKnow).toHaveBeenCalledTimes(1);
  });

  it('never asks for an answer that came quickly', () => {
    didYouKnow.mockResolvedValue(ITEMS);
    const view = render(<DidYouKnow projectId="p1" question={nextQuestion()} startedAt={T0} view="business" />);
    advance(4000);
    view.unmount();
    advance(10_000);
    expect(didYouKnow).not.toHaveBeenCalled();
  });

  it('asks once for one pending answer, even when the screen remounts it', async () => {
    didYouKnow.mockResolvedValue(ITEMS);
    const question = nextQuestion();
    const first = render(<DidYouKnow projectId="p1" question={question} startedAt={T0} view="business" />);
    advance(5000);
    await settle();
    first.unmount();
    // The running turn replaces the question's echo, under a new key.
    render(<DidYouKnow projectId="p1" question={question} sessionId="s1" startedAt={T0} view="business" />);
    advance(5000);
    await settle();
    expect(didYouKnow).toHaveBeenCalledTimes(1);
    expect(link()).toHaveTextContent(ITEMS[0].text);
  });

  it('uses the session the conversation has when the call goes out', async () => {
    didYouKnow.mockResolvedValue(ITEMS);
    const question = nextQuestion();
    const view = render(<DidYouKnow projectId="p1" question={question} sessionId={null} startedAt={T0} view="business" />);
    advance(1000);
    view.rerender(<DidYouKnow projectId="p1" question={question} sessionId="s-new" startedAt={T0} view="business" />);
    advance(4000);
    await settle();
    expect(didYouKnow).toHaveBeenCalledWith('p1', question, 's-new');
  });
});

describe('what it shows', () => {
  it('turns over every eight seconds, with a crossfade', async () => {
    await shown(ITEMS);
    expect(link()).toHaveTextContent(ITEMS[0].text);
    expect(screen.queryByTestId('did-you-know-out')).not.toBeInTheDocument();
    advance(7999);
    expect(link()).toHaveTextContent(ITEMS[0].text);
    advance(1);
    expect(link()).toHaveTextContent(ITEMS[1].text);
    // The line going out fades under the new one, hidden from screen readers.
    const out = screen.getByTestId('did-you-know-out');
    expect(out).toHaveTextContent(ITEMS[0].text);
    expect(out).toHaveAttribute('aria-hidden');
    fireEvent.animationEnd(out);
    expect(screen.queryByTestId('did-you-know-out')).not.toBeInTheDocument();
    advance(8000);
    expect(link()).toHaveTextContent(ITEMS[2].text);
    advance(8000);
    expect(link()).toHaveTextContent(ITEMS[0].text);
  });

  it('with reduced motion, turns over every twelve seconds and does not crossfade', async () => {
    preferReducedMotion();
    await shown(ITEMS);
    advance(8000);
    expect(link()).toHaveTextContent(ITEMS[0].text);
    advance(4000);
    expect(link()).toHaveTextContent(ITEMS[1].text);
    expect(screen.queryByTestId('did-you-know-out')).not.toBeInTheDocument();
  });

  it('shows a dot per line, and a dot shows its line', async () => {
    await shown(ITEMS);
    const dots = screen.getAllByTestId('did-you-know-dot');
    expect(dots).toHaveLength(3);
    expect(dots[0]).toHaveAttribute('aria-current', 'true');
    expect(dots[2]).toHaveAccessibleName('Show line 3 of 3');
    fireEvent.click(dots[2]);
    expect(link()).toHaveTextContent(ITEMS[2].text);
    expect(screen.getAllByTestId('did-you-know-dot')[2]).toHaveAttribute('aria-current', 'true');
    expect(screen.getAllByTestId('did-you-know-dot')[0]).not.toHaveAttribute('aria-current');
    // The clock starts again from the pick.
    advance(7999);
    expect(link()).toHaveTextContent(ITEMS[2].text);
    advance(1);
    expect(link()).toHaveTextContent(ITEMS[0].text);
  });

  it('one line: no dots, and nothing to turn over', async () => {
    await shown([ITEMS[1]]);
    expect(screen.queryByTestId('did-you-know-dot')).not.toBeInTheDocument();
    advance(30_000);
    expect(link()).toHaveTextContent(ITEMS[1].text);
  });

  it('holds still while the pointer is on it, or its link has the keyboard', async () => {
    await shown(ITEMS);
    fireEvent.mouseEnter(screen.getByTestId('did-you-know'));
    advance(20_000);
    expect(link()).toHaveTextContent(ITEMS[0].text);
    fireEvent.mouseLeave(screen.getByTestId('did-you-know'));
    advance(8000);
    expect(link()).toHaveTextContent(ITEMS[1].text);
    fireEvent.focus(link());
    advance(20_000);
    expect(link()).toHaveTextContent(ITEMS[1].text);
    fireEvent.blur(link());
    advance(8000);
    expect(link()).toHaveTextContent(ITEMS[2].text);
  });

  it('is not a live region, and its link is named for where it goes', async () => {
    await shown(ITEMS);
    const block = screen.getByTestId('did-you-know');
    expect(block.closest('[role="status"],[aria-live]')).toBeNull();
    expect(block.querySelector('[role="status"],[aria-live]')).toBeNull();
    expect(screen.getByRole('link')).toHaveAccessibleName(`${ITEMS[0].text} (opens the insight in a new tab)`);
  });

  it('shows nothing when there are no lines', async () => {
    await shown([]);
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
  });

  it('shows nothing when the call fails', async () => {
    didYouKnow.mockRejectedValue(new Error('boom'));
    render(<DidYouKnow projectId="p1" question={nextQuestion()} startedAt={T0} view="business" />);
    advance(5000);
    await settle();
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
  });

  it('ignores a response that comes back after it has gone', async () => {
    let resolve: (items: DidYouKnowItem[]) => void = () => {};
    didYouKnow.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const question = nextQuestion();
    const view = render(
      <AnswerStatusLine
        spinner={<span />}
        startedAt={T0}
        below={<DidYouKnow projectId="p1" question={question} startedAt={T0} view="business" />}
      />,
    );
    advance(5000);
    expect(didYouKnow).toHaveBeenCalledTimes(1);
    // The answer lands: the screen stops rendering the block.
    view.rerender(<p>The answer.</p>);
    await act(async () => {
      resolve(ITEMS);
    });
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("never shows one pending answer's lines under another's", async () => {
    const pending: ((items: DidYouKnowItem[]) => void)[] = [];
    didYouKnow.mockImplementation(() => new Promise((r) => { pending.push(r); }));
    const view = render(<DidYouKnow projectId="p1" question={nextQuestion()} startedAt={T0} view="business" />);
    advance(5000);
    // The same place on screen now waits on another question.
    view.rerender(<DidYouKnow projectId="p1" question={nextQuestion()} startedAt={T0 + 5000} view="business" />);
    await act(async () => {
      pending[0](ITEMS);
    });
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
    advance(5000);
    await act(async () => {
      pending[1]([ITEMS[1]]);
    });
    expect(link()).toHaveTextContent(ITEMS[1].text);
  });
});

describe('where a line leads', () => {
  it('opens in a new tab, in the business view by id', async () => {
    await shown(ITEMS);
    expect(link()).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
    expect(link()).toHaveAttribute('target', '_blank');
    expect(link()).toHaveAttribute('rel', 'noopener');
    fireEvent.click(screen.getAllByTestId('did-you-know-dot')[2]);
    expect(link()).toHaveAttribute('href', '/b/recommendations/rec-1?p=p1');
  });

  it('in the full view, at its discovery', async () => {
    await shown(ITEMS, { view: 'full' });
    expect(link()).toHaveAttribute('href', '/projects/p1/discoveries/run-7/insights/ins-1');
    expect(link()).toHaveAttribute('target', '_blank');
    fireEvent.click(screen.getAllByTestId('did-you-know-dot')[2]);
    expect(link()).toHaveAttribute('href', '/projects/p1/discoveries/run-7/recommendations/rec-1');
  });

  it('in the full view without a discovery, at the list of its kind', () => {
    const bare = (kind: DidYouKnowItem['finding_kind']): DidYouKnowItem => ({ text: 't', finding_id: 'f1', finding_kind: kind });
    expect(didYouKnowHref(bare('insight'), 'full', 'p1')).toBe('/projects/p1/insights');
    expect(didYouKnowHref(bare('recommendation'), 'full', 'p1')).toBe('/projects/p1/recommendations');
    expect(didYouKnowHref(bare('recommendation'), 'business', 'p1')).toBe('/b/recommendations/f1?p=p1');
  });
});
