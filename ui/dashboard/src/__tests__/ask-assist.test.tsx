/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { matchBank } from '@/lib/ask-assist-api';
import { useQuestionAssist, ASSIST_PAUSE_MS } from '@/components/ask/useQuestionAssist';
import { AssistDropdown, SuggestedQuestions } from '@/components/ask/QuestionAssist';

const complete = jest.fn();
const suggest = jest.fn();
const bank = jest.fn();
jest.mock('@/lib/ask-assist-api', () => {
  const actual = jest.requireActual('@/lib/ask-assist-api');
  return {
    ...actual,
    askAssistApi: {
      bank: (...a: unknown[]) => bank(...a),
      suggest: (...a: unknown[]) => suggest(...a),
      complete: (...a: unknown[]) => complete(...a),
    },
  };
});

const BANK = {
  yours: ['Which region had the highest revenue last quarter?', 'Top 5 events by tickets sold?'],
  suggested: ['How did revenue change month over month?', 'Which venues sell out fastest?'],
  terms: ['revenue', 'venue'],
};

beforeEach(() => {
  jest.clearAllMocks();
  bank.mockResolvedValue(BANK);
  suggest.mockResolvedValue({ questions: ['Which category grows fastest?'] });
  complete.mockResolvedValue({ completions: [] });
});

describe('matchBank', () => {
  it('matches every typed word, the last one as a prefix, your own questions first', () => {
    const got = matchBank('revenue la', BANK).map((i) => [i.source, i.text]);
    expect(got).toEqual([['yours', 'Which region had the highest revenue last quarter?']]);
    expect(matchBank('reve', BANK).map((i) => i.source)).toEqual(['yours', 'suggested']);
  });
  it('puts a question that starts with the draft first', () => {
    expect(matchBank('which', BANK)[0].text).toBe('Which region had the highest revenue last quarter?');
    expect(matchBank('which v', BANK).map((i) => i.text)).toEqual(['Which venues sell out fastest?']);
  });
  it('offers nothing for a single letter, or the question already typed', () => {
    expect(matchBank('w', BANK)).toEqual([]);
    expect(matchBank('Top 5 events by tickets sold?', BANK)).toEqual([]);
  });
});

function useHarness(initial = '') {
  const [draft, setDraft] = useState(initial);
  const assist = useQuestionAssist({ projectId: 'p1', sessionId: 's1', draft, setDraft, turnCount: 1, busy: false });
  return { draft, setDraft, assist };
}

describe('useQuestionAssist', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('asks the model only after a pause, and only for the latest draft', async () => {
    const { result } = renderHook(() => useHarness());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.setDraft('which events s'));
    act(() => { jest.advanceTimersByTime(ASSIST_PAUSE_MS - 100); });
    act(() => result.current.setDraft('which events sold'));
    expect(complete).not.toHaveBeenCalled();
    complete.mockResolvedValueOnce({ completions: ['Which events sold the most tickets?'], did_you_mean: 'Which events sold best?' });
    await act(async () => { jest.advanceTimersByTime(ASSIST_PAUSE_MS); await Promise.resolve(); });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][1]).toBe('which events sold');
    await waitFor(() => expect(result.current.assist.items.some((i) => i.source === 'completion')).toBe(true));
    // The correction is the dropdown's first row.
    expect(result.current.assist.items[0]).toEqual({ text: 'Which events sold best?', source: 'correction' });

    // A newer draft makes the old answer stale at once.
    act(() => result.current.setDraft('which events sold most'));
    expect(result.current.assist.items.some((i) => i.source === 'completion' || i.source === 'correction')).toBe(false);
  });

  it('matches the bank instantly, with no model call for a short draft', async () => {
    const { result } = renderHook(() => useHarness());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.setDraft('top 5'));
    expect(result.current.assist.items.map((i) => i.text)).toEqual(['Top 5 events by tickets sold?']);
    act(() => { jest.advanceTimersByTime(ASSIST_PAUSE_MS * 2); });
    expect(complete).not.toHaveBeenCalled();
  });

  it('arrows pick a row, Enter takes it into the box, Escape hides the list', async () => {
    const { result } = renderHook(() => useHarness());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.setDraft('reve'));
    const key = (k: string) => ({ key: k, shiftKey: false, preventDefault: jest.fn() }) as unknown as React.KeyboardEvent;
    act(() => { result.current.assist.onKeyDown(key('ArrowDown')); });
    act(() => { result.current.assist.onKeyDown(key('ArrowDown')); });
    expect(result.current.assist.highlight).toBe(1);
    let handled = false;
    act(() => { handled = result.current.assist.onKeyDown(key('Enter')); });
    expect(handled).toBe(true);
    expect(result.current.draft).toBe('How did revenue change month over month?');
    expect(result.current.assist.items).toEqual([]);

    act(() => result.current.setDraft('reve'));
    act(() => { result.current.assist.onKeyDown(key('Escape')); });
    expect(result.current.assist.items).toEqual([]);
    // Enter with nothing picked is the box's: it sends.
    act(() => result.current.setDraft('reven'));
    expect(result.current.assist.onKeyDown(key('Enter'))).toBe(false);
  });

  it('fetches suggestions to follow the conversation', async () => {
    const { result } = renderHook(() => useHarness());
    await waitFor(() => expect(result.current.assist.suggestions).toEqual(['Which category grows fastest?']));
    expect(suggest.mock.calls[0][1]).toBe('s1');
  });
});

describe('question help components', () => {
  const assist = {
    suggestions: ['A question?'],
    action: null,
    items: [
      { text: 'The corrected question?', source: 'correction' as const },
      { text: 'Your old question?', source: 'yours' as const },
      { text: 'A completion?', source: 'completion' as const },
    ],
    highlight: 2, thinking: false,
    onKeyDown: () => false, dismiss: jest.fn(), accept: jest.fn(),
  };
  it('picks a suggestion, a dropdown row and the corrected question', () => {
    const pick = jest.fn();
    render(<><SuggestedQuestions assist={assist} onPick={pick} /><AssistDropdown assist={assist} onPick={pick} /></>);
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Did you mean: The corrected question?');
    fireEvent.click(screen.getByText('A question?'));
    fireEvent.mouseDown(screen.getByText('A completion?'));
    fireEvent.mouseDown(screen.getByText('The corrected question?'));
    expect(pick.mock.calls.map((c) => c[0])).toEqual(['A question?', 'A completion?', 'The corrected question?']);
    expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true');
  });
});
