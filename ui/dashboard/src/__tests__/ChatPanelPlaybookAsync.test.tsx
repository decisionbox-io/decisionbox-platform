/**
 * @jest-environment jsdom
 */
// Editing the Playbook by chat, end to end on the client.
//
// A playbook turn takes minutes. Held on the request, a proxy's 60-second
// timeout cut it off: the reader saw "Failed to fetch", the answer only on a
// reload, and never the cards it proposed — a stored conversation came back
// with none. The turn now answers 202 and is polled like a data-query turn,
// and a reopened conversation fetches its cards.
//
// The real ask-api client runs here — the 202 detection, the cursor poll and
// the session-proposals read — against a stubbed fetch, so these tests cover
// the wire the server speaks, not a mock of the hook's helpers.
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

const askInsights = jest.fn();
const listAskSessions = jest.fn();
const getAskSession = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: (...a: unknown[]) => listAskSessions(...a),
    getAskSession: (...a: unknown[]) => getAskSession(...a),
    deleteAskSession: jest.fn(),
  },
  askErrorMessage: (e: Error) => e.message,
}));
jest.mock('@/lib/reports-api', () => ({ reportArtifactsOf: () => [] }));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ resolved: true, can: () => true }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));
jest.mock('@/components/projects/ProposalCard', () => ({
  __esModule: true,
  default: ({ proposal }: { proposal: { id: string; title: string } }) => (
    <div data-testid={`proposal-${proposal.id}`}>{proposal.title}</div>
  ),
}));
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/projects/ChartCard', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/ask/StyleReferenceButton', () => () => null);
jest.mock('@/components/ask/ReportCard', () => () => null);
jest.mock('@/components/ask/DidYouKnow', () => () => null);

const areaProposal = (id: string, title: string) => ({
  id, project_id: 'p1', session_id: 's1', created_by: 'u1', type: 'analysis_area', title,
  payload: { pack_slug: 'acme-retail', area: { id: 'stock-cover' } },
  status: 'pending', expires_at: '', created_at: '', updated_at: '',
});

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) });

let fetchMock: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  listAskSessions.mockResolvedValue([]);
  fetchMock = jest.fn();
  (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
});

function ask(placeholder: RegExp, text: string) {
  const input = screen.getByPlaceholderText(placeholder);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest('form')!);
}

describe('a Playbook turn', () => {
  it('follows the 202 and the poll, and shows the cards the poll brings', async () => {
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 1 });
    const turnPages = [
      {
        status: 'running', terminal: false, next_cursor: 'c1',
        events: [{ round: 1, name: 'propose_analysis_area', proposal_id: 'prop-1' }],
        proposals: [areaProposal('prop-1', 'Add analysis area "Days of cover"')],
      },
      { status: 'done', terminal: true, next_cursor: 'c1', events: [], answer: 'Proposed an area for days of cover.' },
    ];
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/ask/turns/t1')) return ok(turnPages.shift() ?? turnPages[turnPages.length - 1]);
      throw new Error(`unexpected fetch ${url}`);
    });

    render(<MantineProvider><ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} /></MantineProvider>);
    ask(/Describe an analysis area/i, 'watch stock cover');

    expect(await screen.findByText('Proposed an area for days of cover.')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-prop-1')).toHaveTextContent('Days of cover');
    expect(screen.getByTestId('playbook-mode-chip')).toHaveTextContent('acme-retail');
    expect(askInsights.mock.calls[0][1]).toMatchObject({ surface: 'playbook', datasource_id: 'wh_sales' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/projects/p1/ask/turns/t1');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/projects/p1/ask/turns/t1?since=c1');
    // The project's one resumable-turn slot is Ask's: a Playbook turn left
    // there would open inside the next Ask chat.
    expect(window.localStorage.getItem('db-ask-active-turn:p1')).toBeNull();

    // The conversation id arrived at once, so a follow-up continues it rather
    // than starting another conversation.
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't2', status: 'running', poll_interval_ms: 1 });
    fetchMock.mockImplementation(async () => ok({ status: 'done', terminal: true, next_cursor: '', events: [], answer: 'Merged.' }));
    ask(/Describe an analysis area/i, 'merge the first two');
    expect(await screen.findByText('Merged.')).toBeInTheDocument();
    expect(askInsights.mock.calls[1][1]).toMatchObject({ session_id: 's1', surface: 'playbook' });
  });

  it('says why a turn that hit its limit has no answer', async () => {
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 1 });
    fetchMock.mockImplementation(async () => ok({
      status: 'failed', terminal: true, next_cursor: '', events: [],
      answer: 'This took more than 10 steps without reaching an answer.', error: 'reached the limit of 10 steps',
    }));
    render(<MantineProvider><ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} /></MantineProvider>);
    ask(/Describe an analysis area/i, 'watch stock cover');
    expect(await screen.findByText(/more than 10 steps/)).toBeInTheDocument();
  });
});

describe('a stored conversation', () => {
  it('comes back with its cards when reopened from history', async () => {
    listAskSessions.mockResolvedValue([{ id: 's1', title: 'watch stock cover', message_count: 2, created_at: '', updated_at: '' }]);
    getAskSession.mockResolvedValue({
      id: 's1',
      messages: [
        {
          question: 'watch stock cover', answer: 'Proposed an area.', sources: [], model: 'm', created_at: '',
          tool_events: [{ round: 1, name: 'describe_table' }, { round: 2, name: 'propose_analysis_area', proposal_id: 'prop-1' }],
        },
        {
          question: 'and one for returns', answer: 'Proposed another.', sources: [], model: 'm', created_at: '',
          tool_events: [{ round: 1, name: 'propose_analysis_area', proposal_id: 'prop-2' }],
        },
      ],
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/ask/sessions/s1/proposals') {
        return ok([areaProposal('prop-1', 'Days of cover'), { ...areaProposal('prop-2', 'Returns rate'), status: 'applied' }]);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    render(<MantineProvider><ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory /></MantineProvider>);
    fireEvent.click(await screen.findByText('watch stock cover'));

    const first = await screen.findByTestId('proposal-prop-1');
    const second = await screen.findByTestId('proposal-prop-2');
    // Each card under the answer that made it.
    const answers = screen.getAllByText(/Proposed (an area|another)\./);
    expect(answers[0].compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(first.compareDocumentPosition(answers[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(answers[1].compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('playbook-mode-chip')).toHaveTextContent('acme-retail');
  });

  it('comes back with its cards when opened by id, on Ask too', async () => {
    getAskSession.mockResolvedValue({
      id: 's9',
      messages: [{
        question: 'save that as a note', answer: 'Saved as a proposal.', sources: [], model: 'm', created_at: '',
        tool_events: [{ round: 1, name: 'propose_note', proposal_id: 'note-1' }],
      }],
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/projects/p1/ask/sessions/s9/proposals') {
        return ok([{ ...areaProposal('note-1', 'Deprecated tables'), type: 'note', session_id: 's9' }]);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    render(<MantineProvider><ChatPanel projectId="p1" initialSessionId="s9" showHistory={false} /></MantineProvider>);
    expect(await screen.findByTestId('proposal-note-1')).toHaveTextContent('Deprecated tables');
  });

  it('still opens when its cards cannot be read', async () => {
    getAskSession.mockResolvedValue({
      id: 's9',
      messages: [{
        question: 'save that as a note', answer: 'Saved as a proposal.', sources: [], model: 'm', created_at: '',
        tool_events: [{ round: 1, name: 'propose_note', proposal_id: 'note-1' }],
      }],
    });
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, json: async () => ({ error: 'not found' }) }));
    render(<MantineProvider><ChatPanel projectId="p1" initialSessionId="s9" showHistory={false} /></MantineProvider>);
    expect(await screen.findByText('Saved as a proposal.')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId('proposal-note-1')).not.toBeInTheDocument();
  });
});
