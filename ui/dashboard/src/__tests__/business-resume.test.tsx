/**
 * @jest-environment jsdom
 */

/**
 * Picking a conversation back up (#519).
 *
 * A data-query turn can outlive the screen that asked it — a reload, a
 * reader who went to read an insight and came back — so the conversation
 * remembers the turn in flight and resumes it. The cases here are the ones
 * that go wrong silently: a turn that finished while nobody was looking, a
 * turn whose answer the stored conversation already has, and a conversation
 * this reader is not allowed to open.
 */

import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';
import { useAskConversation } from '@/components/ask/useAskConversation';

const getAskSession = jest.fn();
const getTurn = jest.fn();
const askInsights = jest.fn();
const pollTurn = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: (...a: unknown[]) => getAskSession(...a),
    deleteAskSession: jest.fn(),
  },
  askErrorMessage: (e: unknown) => (e as Error)?.message ?? 'failed',
}));
let dataQueryStarts = false;
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: (...a: unknown[]) => getTurn(...a) },
  pollTurn: (...a: unknown[]) => pollTurn(...a),
  isDataQueryStart: () => dataQueryStarts,
  chartEventsOf: () => [],
}));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/projects/ChartCard', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));

const PROJECT = 'p1';
const QUESTION = 'why did churn rise';

function rememberTurn() {
  window.localStorage.setItem(
    `db-ask-active-turn:${PROJECT}`,
    JSON.stringify({ sessionId: 's1', turnId: 't1', question: QUESTION }),
  );
}

/** The hook on its own, for the two behaviours no panel exposes. */
function Harness({ resume = false }: { resume?: boolean }) {
  const chat = useAskConversation({ projectId: PROJECT, resumeInFlightTurn: resume });
  const turn = chat.messages[0];
  return (
    <div>
      <button type="button" data-testid="ask" onClick={() => void chat.ask(QUESTION)} />
      <button
        type="button"
        data-testid="again"
        onClick={() => void chat.reconnect(turn?.turnId)}
      />
      <span data-testid="events">{turn?.toolEvents?.length ?? 0}</span>
      <span data-testid="status">{turn?.status ?? 'none'}</span>
      <span data-testid="answer">{turn?.answer ?? ''}</span>
      <span data-testid="question">{turn?.question ?? ''}</span>
    </div>
  );
}

function wrap() {
  return render(
    <MantineProvider>
      <ChatPanel projectId={PROJECT} showHistory={false} />
    </MantineProvider>,
  );
}

function refused(status: number) {
  return Object.assign(new Error('no'), { status });
}

beforeEach(() => {
  jest.clearAllMocks();
  pollTurn.mockResolvedValue({ answer: '', status: 'completed' });
  dataQueryStarts = false;
  window.localStorage.clear();
  rememberTurn();
});

describe('a turn that finished while nobody was looking', () => {
  it('shows the answer the turn is holding when the conversation has not saved it yet', async () => {
    // The turn reaches terminal a moment before the server appends its
    // message to the conversation. Hydrating alone produced a screen with
    // neither question nor answer, and the answer appeared only after a
    // later reload.
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    getTurn.mockResolvedValue({ terminal: true, status: 'completed', answer: 'Churn rose in the south.', events: [] });
    wrap();
    expect(await screen.findByText('Churn rose in the south.')).toBeInTheDocument();
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
  });

  it('does not show it twice when the conversation already has it', async () => {
    // The stored message carries no turn id — it is a question and an
    // answer — so matching on the turn alone duplicated the pair.
    getAskSession.mockResolvedValue({
      id: 's1',
      messages: [
        { role: 'user', content: QUESTION },
        { role: 'assistant', content: 'Churn rose in the south.' },
      ],
    });
    getTurn.mockResolvedValue({ terminal: true, status: 'completed', answer: 'Churn rose in the south.', events: [] });
    wrap();
    await waitFor(() => expect(screen.getAllByText(QUESTION)).toHaveLength(1));
    expect(screen.getAllByText('Churn rose in the south.')).toHaveLength(1);
  });
});

describe('while a turn is being picked back up', () => {
  it('keeps the composer shut until it knows whether one is running', async () => {
    // The session read lands first and gives the conversation its id, which
    // is enough to make the composer look ready. A follow-up sent then goes
    // out ahead of the answer it is supposed to follow.
    let settleTurn: (value: unknown) => void = () => {};
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    getTurn.mockReturnValue(new Promise((resolve) => { settleTurn = resolve; }));
    wrap();
    const box = await screen.findByPlaceholderText(/Ask a question/i);
    await waitFor(() => expect(getAskSession).toHaveBeenCalled());
    expect(box).toBeDisabled();
    settleTurn({ terminal: true, status: 'completed', answer: 'Done.', events: [] });
    await waitFor(() => expect(box).not.toBeDisabled());
  });
});

describe('a conversation the server refuses', () => {
  it('drops the remembered turn rather than rendering its cached question', async () => {
    // On a shared browser that cached question is the previous reader's
    // prose, and the turn endpoint refusing it too is not a reason to show
    // it as something still being answered.
    getAskSession.mockRejectedValue(refused(404));
    getTurn.mockRejectedValue(refused(404));
    wrap();
    await waitFor(() => expect(getAskSession).toHaveBeenCalled());
    await waitFor(() =>
      expect(window.localStorage.getItem(`db-ask-active-turn:${PROJECT}`)).toBeNull(),
    );
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('keeps the conversation it belongs to when the read merely failed', async () => {
    // A gateway, not a refusal. The remembered turn names the conversation,
    // so the answer shows AND the next question continues it — without that
    // the follow-up went out with no session and quietly started another.
    getAskSession.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    getTurn.mockResolvedValue({ terminal: true, status: 'completed', answer: 'Still here.', events: [] });
    askInsights.mockResolvedValue({ answer: 'And again.', sources: [], model: 'm', session_id: 's1', proposals: [] });
    wrap();
    expect(await screen.findByText('Still here.')).toBeInTheDocument();
    const box = screen.getByPlaceholderText(/Ask a question/i);
    fireEvent.change(box, { target: { value: 'and since then?' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    const [, body] = askInsights.mock.calls[0] as [string, { session_id?: string }];
    expect(body.session_id).toBe('s1');
  });
});

describe('looking again after a poll gave up', () => {
  it('rebuilds the turn\u2019s events instead of appending the replay', async () => {
    // Without a cursor the server replays the turn's whole event log, and
    // appending that to what is on screen drew every chart it had already
    // drawn a second time. Driven through the hook itself: the button that
    // calls this lives in the business chat, and what is being tested is
    // what the hook does when it is called.
    window.localStorage.clear();
    dataQueryStarts = true;
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', poll_interval_ms: 1 });
    const chart = { round: 1, name: 'render_chart' };
    type Handlers = { onEvents?: (e: unknown[]) => void };
    pollTurn.mockImplementationOnce(async (_p: unknown, _t: unknown, handlers: Handlers) => {
      handlers.onEvents?.([chart]);
      throw new Error('gateway');
    });
    pollTurn.mockImplementation(async (_p: unknown, _t: unknown, handlers: Handlers) => {
      // The replay: the same event again, from the start of the log.
      handlers.onEvents?.([chart]);
      return { answer: 'Here it is.', status: 'completed', events: [] };
    });

    render(<Harness />);
    fireEvent.click(screen.getByTestId('ask'));
    await waitFor(() => expect(screen.getByTestId('events')).toHaveTextContent('1'));
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('disconnected'));

    fireEvent.click(screen.getByTestId('again'));
    await waitFor(() => expect(screen.getByTestId('answer')).toHaveTextContent('Here it is.'));
    // One chart, not the one on screen plus the one replayed.
    expect(screen.getByTestId('events')).toHaveTextContent('1');
  });
});

describe('a poll that gives up', () => {
  it('stops saying the answer is on its way, and keeps the turn to come back to', async () => {
    // `pollTurn` exhausting its retries used to clear `loading` and leave
    // the turn marked running: a spinner waiting for nothing, for ever.
    window.localStorage.clear();
    dataQueryStarts = true;
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', poll_interval_ms: 1 });
    pollTurn.mockRejectedValue(new Error('gateway'));
    wrap();
    const box = screen.getByPlaceholderText(/Ask a question/i);
    fireEvent.change(box, { target: { value: 'how many orders?' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(pollTurn).toHaveBeenCalled());
    // The record stays: the turn may still be running, and that is what
    // "look again" — and a reload — picks up.
    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem(`db-ask-active-turn:${PROJECT}`)!)).toEqual({
        sessionId: 's1',
        turnId: 't1',
        question: 'how many orders?',
      }),
    );
  });
});

describe('a turn the server will not hand over', () => {
  it('does not put its cached question on this reader\u2019s screen', async () => {
    // The question is text THIS BROWSER cached; the turn is the server's
    // to hand over. On a shared browser — or a legacy `anonymous`
    // conversation two readers can both open — rendering it on trust
    // shows one reader's question to another.
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    getTurn.mockRejectedValue(Object.assign(new Error('nope'), { status: 404 }));
    wrap();
    await waitFor(() => expect(getTurn).toHaveBeenCalled());
    await waitFor(() =>
      expect(window.localStorage.getItem(`db-ask-active-turn:${PROJECT}`)).toBeNull(),
    );
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('holds it back while the read merely failed, and shows it once the poll answers', async () => {
    // A blip is not permission. The question is what this browser
    // remembered; until the server has handed the turn over, it stays
    // off the screen — and the poll's own read is that handover.
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    getTurn.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    let answer: (value: unknown) => void = () => {};
    pollTurn.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    wrap();
    await waitFor(() => expect(pollTurn).toHaveBeenCalled());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    answer({ answer: 'Here it is.', status: 'completed', events: [] });
    expect(await screen.findByText(QUESTION)).toBeInTheDocument();
    expect(screen.getByText('Here it is.')).toBeInTheDocument();
  });
});

describe('a question withheld until the server proves the turn', () => {
  it('appears when a reconnect is what proves it', async () => {
    // The first read failed and the poll then gave up, so the question
    // stayed off the screen. "Look again" is the next read: when it
    // succeeds it is the handover, and the answer must not arrive under
    // an empty bubble.
    // A remembered turn is what there is to resume (the beforeEach wrote
    // one); its question is in this browser and nowhere else yet.
    dataQueryStarts = true;
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    getTurn.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    pollTurn.mockRejectedValueOnce(new Error('gateway'));
    render(<Harness resume />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('disconnected'));
    expect(screen.getByTestId('question')).toHaveTextContent('');

    pollTurn.mockResolvedValue({ answer: 'Here it is.', status: 'completed', events: [] });
    fireEvent.click(screen.getByTestId('again'));
    await waitFor(() => expect(screen.getByTestId('answer')).toHaveTextContent('Here it is.'));
    expect(screen.getByTestId('question')).toHaveTextContent(QUESTION);
  });
});

describe('a session nothing confirmed', () => {
  it('is not left on the composer when the turn is refused', async () => {
    // The session read failed transiently, so the id came from the
    // remembered record alone; the turn read then said this reader may
    // not have it. Left attached, every later question was posted to a
    // conversation that may have been deleted — and each one failed.
    getAskSession.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    getTurn.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    askInsights.mockResolvedValue({ answer: 'A new one.', sources: [], model: 'm', session_id: 's9', proposals: [] });
    wrap();
    await waitFor(() => expect(getTurn).toHaveBeenCalled());
    const box = await screen.findByPlaceholderText(/Ask a question/i);
    fireEvent.change(box, { target: { value: 'and now?' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    const [, body] = askInsights.mock.calls[0] as [string, { session_id?: string }];
    expect(body.session_id).toBeUndefined();
  });
});

describe('a resume the reader walks away from', () => {
  it('does not start polling from a screen that is gone', async () => {
    // The cleanup can only abort a poll that has STARTED. A resume whose
    // session and status reads were still in flight reached `runPoll`
    // afterwards and went on asking the server about a turn nobody was
    // watching.
    let answerSession: (value: unknown) => void = () => {};
    getAskSession.mockReturnValue(
      new Promise((resolve) => {
        answerSession = resolve;
      }),
    );
    const { unmount } = render(<Harness resume />);
    await waitFor(() => expect(getAskSession).toHaveBeenCalled());
    unmount();
    answerSession({ id: 's1', messages: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pollTurn).not.toHaveBeenCalled();
  });
});

describe('a conversation the reader has closed', () => {
  it('still remembers the turn when nothing newer has claimed the slot', async () => {
    // Leaving Ask before the server accepts the turn must not lose it: a
    // turn the server is still working on is exactly what resume is for.
    window.localStorage.clear();
    dataQueryStarts = true;
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    let answer: (value: unknown) => void = () => {};
    askInsights.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { unmount } = wrap();
    const box = screen.getByPlaceholderText(/Ask a question/i);
    fireEvent.change(box, { target: { value: 'how many orders?' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    unmount();
    answer({ session_id: 's1', turn_id: 't1', poll_interval_ms: 10 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.parse(window.localStorage.getItem(`db-ask-active-turn:${PROJECT}`)!)).toEqual({
      sessionId: 's1',
      turnId: 't1',
      question: 'how many orders?',
    });
  });

  it('does not take the resume slot from the one they are in now', async () => {
    // One slot per project, and the newest turn owns it. A question asked
    // in a chat the reader then left was still writing its own, older turn
    // over the slot when the server answered — so reloading the chat they
    // had moved to showed nothing running at all.
    window.localStorage.clear();
    dataQueryStarts = true;
    getAskSession.mockResolvedValue({ id: 's1', messages: [] });
    let answer: (value: unknown) => void = () => {};
    askInsights.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { unmount } = wrap();
    const box = screen.getByPlaceholderText(/Ask a question/i);
    fireEvent.change(box, { target: { value: 'how many orders?' } });
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(askInsights).toHaveBeenCalled());

    // The reader opens another chat. Only now does the first one answer.
    unmount();
    window.localStorage.setItem(
      `db-ask-active-turn:${PROJECT}`,
      JSON.stringify({ sessionId: 's2', turnId: 't2', question: 'the newer one' }),
    );
    answer({ session_id: 's1', turn_id: 't1', poll_interval_ms: 10 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(JSON.parse(window.localStorage.getItem(`db-ask-active-turn:${PROJECT}`)!)).toEqual({
      sessionId: 's2',
      turnId: 't2',
      question: 'the newer one',
    });
  });
});
