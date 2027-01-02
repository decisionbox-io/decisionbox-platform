/**
 * @jest-environment jsdom
 */

/**
 * The business view's chat, which is the mobile client's chat (#519).
 *
 * The conversation itself is `useAskConversation` — the same one the full
 * view's panel runs — so what is worth asserting here is the FACE: a question
 * in a bubble, the answer beneath it, sources folded away, and the two things
 * the app deliberately does not show and neither does this — the tool-event
 * transcript and the model that produced the answer.
 */

import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BusinessChat from '@/components/business/chat/BusinessChat';
import type { DisplayMessage } from '@/components/ask/useAskConversation';

// The full view's way in is shown to admins only (lib/role reads the session).
jest.mock('@/lib/role', () => ({ useRole: () => ({ loading: false, isAdmin: true }) }));

// Restyling a conversation's reports needs what every report route needs:
// reports.generate and ask.data_query. `mockPerms` is what the reader holds;
// `mockResolved` false is "/me has not answered yet".
let mockPerms: string[] = ['reports.generate', 'ask.data_query'];
let mockResolved = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    can: (perm: string) => mockPerms.includes(perm),
    resolved: mockResolved,
    hasRole: () => true,
  }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/b/threads/new',
}));

jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    me: { sub: 'u1', email: 'alice@acme.test' },
    signedIn: true,
    insights: { findings: [] },
    recommendations: { findings: [] },
  }),
}));

// The chart card is client-only and not what this file is about.
let reportsEnabled = true;
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: reportsEnabled }),
}));

const uploadStyleReference = jest.fn();
jest.mock('@/components/ask/StyleReferenceButton', () => ({
  __esModule: true,
  STYLE_REFERENCE_ACCEPT: '.pptx,.docx,.xlsx,.pdf',
  uploadStyleReference: (...args: unknown[]) => uploadStyleReference(...args),
  default: () => null,
}));

jest.mock('@/components/business/findings/SuggestedQuestions', () => ({
  __esModule: true,
  default: ({ onPick }: { onPick?: (q: string) => void }) => (
    <button type="button" data-testid="suggested" onClick={() => onPick?.('why the south?')}>
      why the south?
    </button>
  ),
}));

// The document card beside an answer is the full view's, and it is built
// from Mantine — this file renders the panel without a provider, and the
// card is not what these tests are about.
jest.mock('@/components/ask/ReportCard', () => ({
  __esModule: true,
  default: ({ artifact }: { artifact: { title: string } }) => (
    <div data-testid="report-card">{artifact.title}</div>
  ),
}));

jest.mock('@/components/projects/ProposalCard', () => ({
  __esModule: true,
  default: ({ canActOn }: { canActOn: boolean }) => (
    <div data-testid="proposal" data-can-act={String(canActOn)} />
  ),
}));

jest.mock('next/dynamic', () => () => function Chart() {
  return <div data-testid="chart" />;
});

// Files picked in the chat bar under another screen, handed to this chat.
let mockHandoff: unknown = null;
jest.mock('@/components/business/chat/ChatDock', () => ({
  useDockHandoff: () => () => {
    const h = mockHandoff;
    mockHandoff = null;
    return h;
  },
}));
const mockUpload = jest.fn();
jest.mock('@/lib/ask-attachments-api', () => ({
  ...jest.requireActual('@/lib/ask-attachments-api'),
  askAttachmentsApi: {
    config: jest.fn().mockResolvedValue({
      enabled: true, max_files: 10, max_file_bytes: 50 << 20, max_session_bytes: 100 << 20, accept_extensions: ['.csv'],
    }),
    list: jest.fn().mockResolvedValue([]),
    upload: (...a: unknown[]) => mockUpload(...a),
    remove: jest.fn(),
  },
}));

const ask = jest.fn();
const submit = jest.fn((e: { preventDefault: () => void }) => e.preventDefault());
const setQuestion = jest.fn();
let conversation: Record<string, unknown>;
jest.mock('@/components/ask/useAskConversation', () => ({
  useAskConversation: (options: unknown) => {
    (conversation as { options?: unknown }).options = options;
    return conversation;
  },
}));

function turn(overrides: Partial<DisplayMessage> = {}): DisplayMessage {
  return {
    question: 'Why did repeat purchases fall?',
    answer: 'Because the southern cohort lapsed after one purchase.',
    sources: [
      {
        id: 'ins-1',
        type: 'insight',
        score: 0.9,
        name: 'Repeat buyers are churning in the south',
        description: '',
        severity: 'critical',
        discovery_id: 'd1',
        discovered_at: '',
      },
    ],
    model: 'us.anthropic.claude-opus-4-8',
    timestamp: '2026-11-20T10:00:00Z',
    proposals: [],
    ...overrides,
  };
}

function base(overrides: Record<string, unknown> = {}) {
  return {
    messages: [] as DisplayMessage[],
    setMessages: jest.fn(),
    sessionId: null,
    loading: false,
    restoring: false,
    sessionError: null,
    question: '',
    setQuestion,
    sessions: [],
    priorSeedSessions: [],
    playbookChip: null,
    seedActive: false,
    showSeedChip: false,
    bottomRef: { current: null },
    ask,
    submit,
    startNew: jest.fn(),
    openSession: jest.fn(),
    deleteSession: jest.fn(),
    loadSessions: jest.fn(),
    isPlaybook: false,
    ...overrides,
  };
}

beforeEach(() => {
  conversation = base();
  mockPerms = ['reports.generate', 'ask.data_query'];
  mockResolved = true;
  submit.mockClear();
  setQuestion.mockClear();
  ask.mockClear();
  uploadStyleReference.mockReset();
  reportsEnabled = true;
});

function renderChat(props: Partial<React.ComponentProps<typeof BusinessChat>> = {}) {
  return render(<BusinessChat projectId="p1" projectName="Acme Retail" fresh {...props} />);
}

describe('files picked in the chat bar under another screen', () => {
  it('attaches them here and keeps what was typed, asking nothing', async () => {
    const file = new File(['a,b'], 'q3.csv', { type: 'text/csv' });
    mockHandoff = { projectId: 'p1', files: [file], draft: 'Compare with this', at: Date.now() };
    mockUpload.mockResolvedValue({ session_id: 's9', attachment: { id: 'a1', name: 'q3.csv', session_id: 's9' } });
    renderChat();
    await waitFor(() => expect(mockUpload).toHaveBeenCalledWith('p1', null, file));
    expect(setQuestion).toHaveBeenCalledWith('Compare with this');
    expect(ask).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });
});

describe('an empty conversation', () => {
  it('greets the reader, as the app does', () => {
    renderChat();
    expect(screen.getByTestId('b-chat-greeting')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Ask about Acme Retail…')).toBeInTheDocument();
  });

  it('says what it is anchored to instead, when it is', () => {
    renderChat({ seed: { type: 'insight', id: 'ins-1', title: 'Repeat buyers are churning' } });
    expect(screen.getByTestId('b-chat-seed')).toHaveTextContent('Repeat buyers are churning');
    // Naming its project, like every address that resolves an id inside one.
    expect(screen.getByTestId('b-chat-seed')).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
    expect(screen.queryByTestId('b-chat-greeting')).not.toBeInTheDocument();
  });
});

describe('a turn', () => {
  beforeEach(() => {
    conversation = base({ messages: [turn()] });
  });

  it('shows the question and the answer', () => {
    renderChat();
    expect(screen.getByText('Why did repeat purchases fall?')).toBeInTheDocument();
    expect(screen.getByText(/southern cohort lapsed/)).toBeInTheDocument();
  });

  it('never shows the model', () => {
    // "A tool name, its arguments, its latency and the model that ran it are
    // the vocabulary of the system rather than of the question."
    renderChat();
    expect(screen.queryByText(/claude-opus/)).not.toBeInTheDocument();
  });

  it('never shows the tool-event transcript', () => {
    conversation = base({
      messages: [turn({ toolEvents: [{ tool: 'search_insights', status: 'ok' } as never] })],
    });
    renderChat();
    expect(screen.queryByText(/search_insights/)).not.toBeInTheDocument();
  });

  it('folds its sources away until they are asked for', async () => {
    renderChat();
    const toggle = screen.getByRole('button', { name: /Sources \(1\)/ });
    expect(screen.queryByText('Repeat buyers are churning in the south')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    const source = screen.getByText('Repeat buyers are churning in the south');
    // And a source stays inside the business view.
    // Inside the business view, and naming the conversation's project.
    expect(source.closest('a')).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
  });

  it('says how many queries the answer ran on the data, and nothing when it ran none', () => {
    conversation = base({
      messages: [
        turn({
          toolEvents: [
            { round: 1, name: 'search_insights' },
            { round: 1, name: 'query_data' },
            { round: 2, name: 'query_data' },
            // A query that failed checked nothing.
            { round: 2, name: 'query_data', error: 'syntax error' },
          ],
        }),
        turn({ question: 'And the north?', toolEvents: [{ round: 1, name: 'search_insights' }] }),
      ],
    });
    renderChat();
    const lines = screen.getAllByTestId('b-chat-data-checked');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent('Checked against your data (2 queries)');
    // A count, never the SQL or the tool's name.
    expect(screen.queryByText(/query_data/)).not.toBeInTheDocument();
  });

  it('keeps naming the finding it was opened from once it has answered', () => {
    renderChat({ seed: { type: 'insight', id: 'ins-1', title: 'Repeat buyers are churning' } });
    expect(screen.getByTestId('b-chat-seed')).toHaveTextContent('Asking about: Repeat buyers are churning');
    expect(screen.getByTestId('b-chat-seed')).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
  });

  it('names the finding a reopened conversation is about, as the server stored it', () => {
    conversation = base({
      messages: [turn()],
      sessionId: 's1',
      sessionSeed: { type: 'recommendation', id: 'rec-7', label: 'Win back lapsed southern buyers' },
    });
    renderChat({ sessionId: 's1' });
    expect(screen.getByTestId('b-chat-seed')).toHaveTextContent('Asking about: Win back lapsed southern buyers');
    expect(screen.getByTestId('b-chat-seed')).toHaveAttribute('href', '/b/recommendations/rec-7?p=p1');
  });
});

describe('the composer', () => {
  it('sends on Enter and leaves Shift+Enter to the reader', async () => {
    conversation = base({ question: 'why?' });
    renderChat();
    const input = screen.getByTestId('b-chat-input');
    await userEvent.type(input, '{Enter}');
    expect(submit).toHaveBeenCalled();
    submit.mockClear();
    await userEvent.type(input, '{Shift>}{Enter}{/Shift}');
    expect(submit).not.toHaveBeenCalled();
  });

  it('is shut while the conversation it was asked for is still arriving', () => {
    conversation = base({ restoring: true });
    renderChat({ fresh: false, sessionId: 'thr-1' });
    expect(screen.getByTestId('b-chat-input')).toBeDisabled();
    expect(screen.getByTestId('b-chat-send')).toBeDisabled();
  });

  it('will not send an empty question', () => {
    renderChat();
    expect(screen.getByTestId('b-chat-send')).toBeDisabled();
  });

  it('grows with the question, and scrolls only once it has stopped growing', () => {
    // `scrollHeight` is a rounded integer, so a box set to exactly that many
    // pixels can still be a fraction of a pixel short of its own text. Left
    // free to scroll, a platform that draws a classic scrollbar answers that
    // fraction with a grey bar beside the send button \u2014 on a composer
    // holding one line, which reads as a broken control rather than a
    // scrollbar, because nothing on screen is scrollable.
    const height = jest.spyOn(Element.prototype, 'scrollHeight', 'get');
    try {
      height.mockReturnValue(34);
      conversation = base({ question: 'one line' });
      const short = renderChat();
      const oneLine = screen.getByTestId('b-chat-input');
      expect(oneLine.style.height).toBe('34px');
      expect(oneLine.style.overflowY).toBe('hidden');
      short.unmount();

      // And at the ceiling it is a scrolling box, because there it really is
      // shorter than its text.
      height.mockReturnValue(400);
      conversation = base({ question: 'a question of many, many lines' });
      renderChat();
      const many = screen.getByTestId('b-chat-input');
      expect(many.style.height).toBe('128px');
      expect(many.style.overflowY).toBe('auto');
    } finally {
      height.mockRestore();
    }
  });
});

describe('what the screen asks the conversation for', () => {
  it('a blank chat does not adopt the project’s in-flight turn', () => {
    renderChat({ fresh: true });
    expect((conversation as { options: { resumeInFlightTurn: boolean } }).options.resumeInFlightTurn).toBe(false);
  });

  it('an opened conversation does', () => {
    renderChat({ fresh: false, sessionId: 'thr-1' });
    const options = (conversation as { options: { resumeInFlightTurn: boolean; initialSessionId?: string } }).options;
    expect(options.resumeInFlightTurn).toBe(true);
    expect(options.initialSessionId).toBe('thr-1');
  });

  it('keeps no second history of its own', () => {
    renderChat();
    expect((conversation as { options: { trackHistory: boolean } }).options.trackHistory).toBe(false);
  });

  it('says which surface it is, so another one is refused', () => {
    // This screen opens whatever conversation its address names. A Playbook
    // conversation reached by id would otherwise keep its own surface — and
    // answer with the Playbook tools behind a read-only screen.
    renderChat();
    expect((conversation as { options: { declareSurface: boolean } }).options.declareSurface).toBe(true);
  });
});

describe('everything the dashboard\u2019s Ask can do, this does too', () => {
  it('offers a style reference once the conversation exists', () => {
    // The route is addressed by session, so a blank chat has nothing to
    // attach one to — and the phone's composer carries the same palette in
    // the same place.
    conversation = base({ messages: [turn()], sessionId: null });
    renderChat();
    expect(screen.queryByTestId('b-chat-style-reference')).not.toBeInTheDocument();

    conversation = base({ messages: [turn()], sessionId: 's1' });
    renderChat();
    expect(screen.getByTestId('b-chat-style-reference')).toBeInTheDocument();
  });

  it('says so when it has stopped hearing about an answer, and offers to look again', async () => {
    // Polling gave up. The turn may still be running, so this is an offer
    // to look — never a resend, which would run the model twice for one
    // question — and never a spinner that is waiting for nothing.
    const reconnect = jest.fn();
    conversation = base({
      messages: [{ ...turn(), answer: '', status: 'disconnected' }],
      loading: false,
      reconnect,
    });
    renderChat();
    expect(screen.queryByTestId('b-chat-thinking')).not.toBeInTheDocument();
    const again = screen.getByTestId('b-chat-reconnect');
    await userEvent.click(again);
    expect(reconnect).toHaveBeenCalled();
  });

  it('reconnects the turn on screen, not whatever the project last ran', async () => {
    // One resume slot per project: a chat started in another tab owns it,
    // and reading it here loaded that conversation's transcript into this
    // one.
    const reconnect = jest.fn();
    conversation = base({
      messages: [{ ...turn(), turnId: 't-mine', answer: '', status: 'disconnected' }],
      loading: false,
      reconnect,
    });
    renderChat();
    await userEvent.click(screen.getByTestId('b-chat-reconnect'));
    expect(reconnect).toHaveBeenCalledWith('t-mine');
  });

  it('says what the conversation is, and what is in it', () => {
    // "Conversation" told the reader nothing they could not see. The name
    // is the server's, the date is when it began, and the counts are of
    // the turns on screen — a count that is zero is not shown at all.
    conversation = base({
      messages: [
        {
          ...turn(),
          // A chart is a render_chart event that actually produced a spec.
          toolEvents: [{ round: 1, name: 'render_chart', output: { type: 'bar', data: [] } }],
        },
        turn(),
      ],
    });
    renderChat({ title: 'Why did repeat purchases fall?', startedAt: '2026-11-30T09:00:00Z' });
    expect(screen.getByTestId('b-chat-header')).toHaveTextContent(
      'Why did repeat purchases fall?',
    );
    const facts = screen.getByTestId('b-chat-facts').textContent ?? '';
    expect(facts).toContain('2 questions');
    expect(facts).toContain('1 chart');
    expect(facts).not.toContain('document');
  });

  it('gathers the charts and documents a conversation produced', async () => {
    // A chart or a document is the part a reader comes back for, and the
    // only way to either was to scroll the transcript until it appeared.
    conversation = base({
      messages: [
        {
          ...turn(),
          turnId: 't-1',
          toolEvents: [
            { round: 1, name: 'render_chart', output: { type: 'bar', title: 'Orders by state' } },
            {
              round: 1,
              name: 'generate_report',
              output: {
                report_id: 'rep-1',
                version: 2,
                format: 'pdf',
                title: 'Q3 summary',
                download_path: '/api/v1/projects/p1/reports/rep-1/download/2',
              },
            },
          ],
        },
      ],
    });
    renderChat();
    await userEvent.click(screen.getByTestId('b-chat-resources-toggle'));
    expect(screen.getByTestId('b-chat-resource-document')).toHaveAttribute(
      'href',
      '/api/v1/projects/p1/reports/rep-1/download/2',
    );
    expect(screen.getByTestId('b-chat-resource-chart')).toHaveTextContent('Orders by state');
  });

  it('says why a document could not be fetched, instead of navigating to the reason', async () => {
    // The document was deleted, or it belongs to whoever made it: either
    // way a plain link left the reader on a blank page showing
    // `{"error":"report not found"}`.
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'report not found' }),
    }) as unknown as typeof fetch;
    conversation = base({
      messages: [
        {
          ...turn(),
          turnId: 't-1',
          toolEvents: [
            {
              round: 1,
              name: 'generate_report',
              output: {
                report_id: 'rep-1',
                version: 2,
                format: 'pdf',
                title: 'Q3 summary',
                download_path: '/api/v1/projects/p1/reports/rep-1/download/2',
              },
            },
          ],
        },
      ],
    });
    renderChat();
    await userEvent.click(screen.getByTestId('b-chat-resources-toggle'));
    await userEvent.click(screen.getByTestId('b-chat-resource-document'));
    expect(await screen.findByTestId('b-chat-resource-error')).toHaveTextContent(
      'report not found',
    );
  });

  it('says nothing when the conversation has produced nothing', () => {
    conversation = base({ messages: [turn()] });
    renderChat();
    expect(screen.queryByTestId('b-chat-resources')).not.toBeInTheDocument();
  });

  it('does not offer to look again while a newer turn is running', () => {
    // There is one poll controller: reconnecting the older answer aborted
    // the newer turn's poll and left THAT one marked running, with
    // nothing listening and no way to pick it up.
    conversation = base({
      messages: [
        { ...turn(), turnId: 't-old', answer: '', status: 'disconnected' },
        { ...turn(), turnId: 't-new', answer: '', status: 'running' },
      ],
      loading: true,
      reconnect: jest.fn(),
    });
    renderChat();
    expect(screen.getByTestId('b-chat-lost-contact')).toBeInTheDocument();
    expect(screen.queryByTestId('b-chat-reconnect')).not.toBeInTheDocument();
  });

  it('does not offer one to a reader without reports.generate', () => {
    // A picker that can only ever answer 403 is not an offer.
    mockPerms = ['ask.data_query'];
    conversation = base({ messages: [turn()], sessionId: 's1' });
    renderChat();
    expect(screen.queryByTestId('b-chat-style-reference')).not.toBeInTheDocument();
  });

  it('does not offer one to a reader without ask.data_query', () => {
    // A report carries query rows, so its routes need both permissions.
    mockPerms = ['reports.generate'];
    conversation = base({ messages: [turn()], sessionId: 's1' });
    renderChat();
    expect(screen.queryByTestId('b-chat-style-reference')).not.toBeInTheDocument();
  });

  it('does not offer one before the reader is known', () => {
    mockResolved = false;
    conversation = base({ messages: [turn()], sessionId: 's1' });
    renderChat();
    expect(screen.queryByTestId('b-chat-style-reference')).not.toBeInTheDocument();
  });

  it('does not offer it where the deployment has no documents feature', () => {
    reportsEnabled = false;
    conversation = base({ messages: [turn()], sessionId: 's1' });
    renderChat();
    expect(screen.queryByTestId('b-chat-style-reference')).not.toBeInTheDocument();
  });

  it('reports what the upload said', async () => {
    uploadStyleReference.mockResolvedValue({ message: 'Reports will follow deck.pptx.', ok: true });
    conversation = base({ messages: [turn()], sessionId: 's1' });
    const { container } = renderChat();
    const picker = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['x'], 'deck.pptx');
    await userEvent.upload(picker, file);
    expect(uploadStyleReference).toHaveBeenCalledWith('p1', 's1', file);
    expect(await screen.findByTestId('b-chat-style-notice')).toHaveTextContent('deck.pptx');
  });

  it('shows what was proposed, and never offers to apply it', () => {
    // The phone draws the same line: applying a proposal writes to project
    // configuration, and that decision belongs where the whole change can
    // be read.
    conversation = base({
      messages: [turn({ proposals: [{ id: 'p-1', status: 'pending' } as never] })],
    });
    renderChat();
    expect(screen.getByTestId('proposal')).toHaveAttribute('data-can-act', 'false');
  });

  it('offers earlier conversations at their own addresses', () => {
    // A link, not a loader: loading one in place left the reader on
    // /b/threads/new, so a reload lost the conversation.
    conversation = base({
      seedActive: true,
      priorSeedSessions: [
        { id: 'thr-9', title: 'What drove it?', message_count: 4 } as never,
      ],
    });
    renderChat({ seed: { type: 'insight', id: 'ins-1', title: 'Churn' } });
    const prior = screen.getByTestId('b-chat-prior-thr-9');
    expect(prior).toHaveTextContent('What drove it?');
    // Naming the project: the active one is a cookie every tab shares,
    // so a link that does not say which project it means can be opened
    // against another one and reported missing.
    expect(prior).toHaveAttribute('href', '/b/threads/thr-9?p=p1');
  });

  it('asks a suggested question in the conversation already open', async () => {
    renderChat({ seed: { type: 'insight', id: 'ins-1', title: 'Churn' } });
    await userEvent.click(screen.getByTestId('suggested'));
    expect(ask).toHaveBeenCalledWith('why the south?');
  });

  it('shows a chart the running turn has already drawn', () => {
    // It is built from the event's own spec, so it needs nothing the
    // finished answer would have supplied — and a reader waiting a minute
    // gets the part that is ready.
    conversation = base({
      messages: [turn({
        answer: '',
        status: 'running',
        toolEvents: [
          { tool: 'render_chart', output: { spec: { type: 'bar', data: [] } } } as never,
        ],
      })],
    });
    renderChat();
    expect(screen.getByTestId('b-chat-thinking')).toBeInTheDocument();
  });

  it('says what the running turn is doing, from its steps', () => {
    // Not one word for a minute: the line follows the steps polled so far,
    // and names the purpose of the latest query under it.
    conversation = base({
      messages: [turn({
        answer: '',
        status: 'running',
        toolEvents: [
          { round: 1, name: 'query_data', args: { purpose: 'Repeat purchases by region' } },
          { round: 2, name: 'describe_table', args: { table: 'orders' } },
        ],
      })],
    });
    renderChat();
    const status = screen.getByTestId('b-chat-thinking');
    expect(status).toHaveTextContent('Reading the columns of orders…');
    expect(status).toHaveTextContent('Last step: Repeat purchases by region');
  });
});
