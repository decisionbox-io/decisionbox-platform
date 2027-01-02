import { askApi, AskToolingNotAvailableError, pollTurn, isDataQueryStart } from '@/lib/ask-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess<T>(data: T, status = 200) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status,
    json: async () => ({ data }),
  });
}

function mockRawSuccess(body: Record<string, unknown>) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => body,
  });
}

function mockError(status: number, body: Record<string, unknown>) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    json: async () => body,
  });
}

describe('askApi.ask', () => {
  it('POSTs the question + session_id and returns the parsed answer', async () => {
    mockSuccess({
      answer: 'Hello world.',
      session_id: 'sess-1',
      model: 'claude-3-5-sonnet',
      tool_events: [],
      proposal_ids: [],
    });

    const got = await askApi.ask('proj-1', { question: 'hi', session_id: 'sess-1' });
    expect(got.answer).toBe('Hello world.');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/proj-1/ask',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ question: 'hi', session_id: 'sess-1' }),
      }),
    );
  });

  it('throws AskToolingNotAvailableError on 409 with provider', async () => {
    mockError(409, {
      error: 'tooling_not_available',
      message: 'Switch to Claude.',
      provider: 'vertex-ai',
    });

    await expect(askApi.ask('proj-1', { question: 'hi' })).rejects.toMatchObject({
      name: 'AskToolingNotAvailableError',
      provider: 'vertex-ai',
    });
  });

  it('AskToolingNotAvailableError carries provider name for the UI banner', async () => {
    mockError(409, {
      error: 'tooling_not_available',
      message: 'Switch to Claude.',
      provider: 'ollama',
    });
    try {
      await askApi.ask('p', { question: 'q' });
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(AskToolingNotAvailableError);
      expect((e as AskToolingNotAvailableError).provider).toBe('ollama');
    }
  });

  it('raises a normal error on other 4xx with the server message', async () => {
    mockError(400, { error: 'question is required' });
    await expect(askApi.ask('p', { question: '' })).rejects.toThrow('question is required');
  });

  it('raises a normal error on 500', async () => {
    mockError(500, {});
    await expect(askApi.ask('p', { question: 'hi' })).rejects.toThrow('API error: 500');
  });

  it('round-trips proposal_ids and tool_events', async () => {
    mockSuccess({
      answer: 'I added a proposal.',
      session_id: 's',
      model: 'm',
      tool_events: [
        { round: 1, name: 'propose_note', proposal_id: 'prop-1', latency_ms: 250 },
      ],
      proposal_ids: ['prop-1'],
    });

    const got = await askApi.ask('p', { question: 'q' });
    expect(got.proposal_ids).toEqual(['prop-1']);
    expect(got.tool_events?.[0].proposal_id).toBe('prop-1');
  });
});

describe('askApi.applyProposal', () => {
  it('POSTs to apply and returns the updated proposal', async () => {
    mockSuccess({
      id: 'prop-1', project_id: 'p', session_id: 's', created_by: 'u',
      type: 'note', title: 'x', payload: {}, status: 'applied',
      applied_result_id: 'src-1', applied_by: 'u',
      expires_at: '', created_at: '', updated_at: '',
    });

    const got = await askApi.applyProposal('p', 'prop-1');
    expect(got.status).toBe('applied');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p/proposals/prop-1/apply',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('surfaces 410 Gone with the server message', async () => {
    mockError(410, { error: 'proposal is no longer pending' });
    await expect(askApi.applyProposal('p', 'prop-1')).rejects.toThrow('proposal is no longer pending');
  });
});

describe('askApi.rejectProposal', () => {
  it('POSTs to reject and returns the updated proposal', async () => {
    mockSuccess({
      id: 'prop-1', project_id: 'p', session_id: 's', created_by: 'u',
      type: 'note', title: 'x', payload: {}, status: 'rejected',
      expires_at: '', created_at: '', updated_at: '',
    });
    const got = await askApi.rejectProposal('p', 'prop-1');
    expect(got.status).toBe('rejected');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p/proposals/prop-1/reject',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('askApi.ask — handles raw envelope variants', () => {
  it('falls back to the raw body when the response is not wrapped in { data }', async () => {
    mockRawSuccess({
      answer: 'raw',
      session_id: 's',
      model: 'm',
    });
    const got = await askApi.ask('p', { question: 'q' });
    expect(got.answer).toBe('raw');
  });
});

describe('isDataQueryStart', () => {
  it('detects the 202 data-query start shape', () => {
    expect(isDataQueryStart({ turn_id: 't1', status: 'running', session_id: 's', poll_interval_ms: 2000 })).toBe(true);
  });
  it('rejects a classic RAG answer', () => {
    expect(isDataQueryStart({ answer: 'hi', session_id: 's', model: 'm' })).toBe(false);
  });
  it('rejects null / empty', () => {
    expect(isDataQueryStart(null)).toBe(false);
    expect(isDataQueryStart({ turn_id: '', status: 'running' })).toBe(false);
  });
});

describe('askApi.getTurn', () => {
  it('GETs the turn log without a cursor on the first read', async () => {
    mockRawSuccess({ status: 'running', terminal: false, next_cursor: '', events: [] });
    await askApi.getTurn('p', 't1');
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/projects/p/ask/turns/t1');
  });
  it('passes the since cursor when resuming', async () => {
    mockRawSuccess({ status: 'running', terminal: false, next_cursor: 'c2', events: [] });
    await askApi.getTurn('p', 't1', 'c1');
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/projects/p/ask/turns/t1?since=c1');
  });
});

describe('pollTurn', () => {
  it('streams event batches and resolves with the terminal answer', async () => {
    mockRawSuccess({ status: 'running', terminal: false, next_cursor: 'c1', events: [{ round: 1, name: 'query_data' }] });
    mockRawSuccess({ status: 'done', terminal: true, next_cursor: 'c1', events: [], answer: '42 users' });

    const batches: unknown[][] = [];
    const final = await pollTurn('p', 't1', { intervalMs: 1, onEvents: (e) => batches.push(e) });

    expect(final.answer).toBe('42 users');
    expect(final.terminal).toBe(true);
    expect(batches).toHaveLength(1);
    // second poll advanced the cursor to c1
    expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/projects/p/ask/turns/t1');
    expect(mockFetch.mock.calls[1][0]).toBe('/api/v1/projects/p/ask/turns/t1?since=c1');
  });

  it('surfaces proposals referenced by a poll page (save_note)', async () => {
    mockRawSuccess({
      status: 'running', terminal: false, next_cursor: 'c1',
      events: [{ round: 1, name: 'save_note', proposal_id: 'prop-1' }],
      proposals: [{ id: 'prop-1', type: 'note', title: 'My note', status: 'pending' }],
    });
    mockRawSuccess({ status: 'done', terminal: true, next_cursor: 'c1', events: [], answer: 'Saved.' });

    const props: unknown[] = [];
    const final = await pollTurn('p', 't1', {
      intervalMs: 1,
      onProposals: (p) => props.push(...p),
    });

    expect(final.answer).toBe('Saved.');
    expect(props).toHaveLength(1);
    expect((props[0] as { id: string }).id).toBe('prop-1');
  });

  it('rejects with AbortError when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(pollTurn('p', 't1', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
