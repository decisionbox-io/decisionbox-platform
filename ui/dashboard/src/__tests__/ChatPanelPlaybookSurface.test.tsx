/**
 * @jest-environment jsdom
 */
// The playbook surface is a MODE on the Ask panel, not a second panel. Two
// things have to hold at once: a conversation on it sends and lists the right
// things, and a caller that passes no surface — which is every community
// caller — is completely unaffected.
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

const askInsights = jest.fn();
const listAskSessions = jest.fn();
const getAskSession = jest.fn();
const getTurn = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: (...a: unknown[]) => listAskSessions(...a),
    getAskSession: (...a: unknown[]) => getAskSession(...a),
    deleteAskSession: jest.fn(),
  },
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: (...a: unknown[]) => getTurn(...a) },
  pollTurn: jest.fn(),
  isDataQueryStart: () => false,
  chartEventsOf: () => [],
}));
jest.mock('@/lib/reports-api', () => ({ reportArtifactsOf: () => [] }));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
// What the reader's role grants. Defaults to everything; a test narrows it.
let mockPerms: string[] | null = null;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    resolved: true,
    can: (perm: string) => mockPerms === null || mockPerms.includes(perm),
  }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));
jest.mock('@/components/projects/ProposalCard', () => ({
  __esModule: true,
  default: ({ proposal, canActOn }: { proposal: { id: string; title: string }; canActOn: boolean }) => (
    <div data-testid={`proposal-${proposal.id}`} data-can-act={String(canActOn)}>{proposal.title}</div>
  ),
}));
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/projects/ChartCard', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/ask/StyleReferenceButton', () => ({
  __esModule: true,
  default: () => <button data-testid="style-reference">style</button>,
}));
jest.mock('@/components/ask/ReportCard', () => () => null);

function wrap(ui: React.ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPerms = null;
  listAskSessions.mockResolvedValue([]);
  getAskSession.mockResolvedValue({ id: 'ask-session', messages: [] });
  getTurn.mockResolvedValue({ terminal: true, status: 'done', proposals: [] });
  window.localStorage.clear();
});

const answer = { answer: 'Proposed.', sources: [], model: 'm', session_id: 's1', proposals: [] };

function ask(placeholder: RegExp, text: string) {
  const input = screen.getByPlaceholderText(placeholder);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest('form')!);
}

describe('ChatPanel — the community caller contract', () => {
  // The whole reason both props are optional. A regression here would be
  // discovered in the chat drawer, not in a test.
  it('behaves exactly as before when no surface is passed', async () => {
    askInsights.mockResolvedValue(answer);
    wrap(<ChatPanel projectId="p1" showHistory />);

    expect(screen.getByPlaceholderText(/Ask a question about your insights/i)).toBeInTheDocument();
    expect(screen.getByText(/Ask anything about your insights/i)).toBeInTheDocument();
    expect(screen.queryByTestId('playbook-mode-chip')).not.toBeInTheDocument();

    // The Ask history is listed with no surface argument.
    await waitFor(() => expect(listAskSessions).toHaveBeenCalled());
    expect(listAskSessions.mock.calls[0]).toEqual(['p1', 30, undefined, undefined]);

    ask(/Ask a question/i, 'why churn?');
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    const [, body] = askInsights.mock.calls[0];
    expect(body.surface).toBeUndefined();
    expect(body.datasource_id).toBeUndefined();
  });

  it('still offers the report style reference on the Ask surface', async () => {
    askInsights.mockResolvedValue(answer);
    wrap(<ChatPanel projectId="p1" showHistory={false} />);
    ask(/Ask a question/i, 'why churn?');
    await waitFor(() => expect(screen.getByTestId('style-reference')).toBeInTheDocument());
  });

  it('does not offer the style reference without the report permissions', async () => {
    // The style-reference route is a report route: reports.generate AND
    // ask.data_query, since a report carries query rows.
    mockPerms = ['ask.data_query'];
    askInsights.mockResolvedValue(answer);
    wrap(<ChatPanel projectId="p1" showHistory={false} />);
    ask(/Ask a question/i, 'why churn?');
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    expect(screen.queryByTestId('style-reference')).not.toBeInTheDocument();
  });
});

describe('ChatPanel — playbook mode', () => {
  it('announces the mode and names the data source', () => {
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);
    const chip = screen.getByTestId('playbook-mode-chip');
    expect(chip).toHaveTextContent('Editing the Playbook');
    expect(chip).toHaveTextContent('wh_sales');
    expect(screen.getByText(/Edit this project’s Playbook/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Describe an analysis area/i)).toBeInTheDocument();
  });

  it('sends the surface and the selected data source on every turn', async () => {
    askInsights.mockResolvedValue(answer);
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);

    ask(/Describe an analysis area/i, 'watch stock cover');
    await waitFor(() => expect(askInsights).toHaveBeenCalledTimes(1));
    expect(askInsights.mock.calls[0][1]).toMatchObject({
      question: 'watch stock cover', surface: 'playbook', datasource_id: 'wh_sales',
    });

    ask(/Describe an analysis area/i, 'make it per warehouse');
    await waitFor(() => expect(askInsights).toHaveBeenCalledTimes(2));
    expect(askInsights.mock.calls[1][1]).toMatchObject({ surface: 'playbook', session_id: 's1' });
  });

  // The two histories must never mix.
  it('lists history scoped to the playbook surface', async () => {
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory />);
    await waitFor(() => expect(listAskSessions).toHaveBeenCalled());
    expect(listAskSessions.mock.calls[0]).toEqual(['p1', 30, undefined, 'playbook']);
  });

  it('does not offer the report style reference', async () => {
    askInsights.mockResolvedValue(answer);
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);
    ask(/Describe an analysis area/i, 'watch stock cover');
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    expect(screen.queryByTestId('style-reference')).not.toBeInTheDocument();
  });

  // The active-turn key is per PROJECT and only a data-query turn writes one,
  // so resuming here would pull an Ask conversation's in-flight turn — its
  // session, its messages, its poll — into the Playbook screen.
  it('never resumes the project\u2019s in-flight Ask turn', async () => {
    window.localStorage.setItem('db-ask-active-turn:p1', JSON.stringify({
      sessionId: 'ask-session', turnId: 'turn-1', question: 'why churn?',
    }));
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);
    await waitFor(() => expect(screen.getByTestId('playbook-mode-chip')).toBeInTheDocument());
    expect(getAskSession).not.toHaveBeenCalled();
    expect(getTurn).not.toHaveBeenCalled();
    expect(screen.queryByText('why churn?')).not.toBeInTheDocument();

    // And the Ask surface still does resume it, so the skip is about the mode
    // and not about having broken the resume.
    wrap(<ChatPanel projectId="p1" showHistory={false} />);
    await waitFor(() => expect(getAskSession).toHaveBeenCalledWith('p1', 'ask-session'));
    window.localStorage.clear();
  });

  it('renders the proposal the turn produced and names the Playbook in the chip', async () => {
    askInsights.mockResolvedValue({
      ...answer,
      proposals: [{
        id: 'prop-1', type: 'analysis_area', title: 'Add analysis area "Days of cover"',
        status: 'pending', payload: { pack_slug: 'acme-retail', area: { id: 'stock-cover' } },
      }],
    });
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);
    ask(/Describe an analysis area/i, 'watch stock cover');

    await waitFor(() => expect(screen.getByTestId('proposal-prop-1')).toBeInTheDocument());
    expect(screen.getByTestId('proposal-prop-1')).toHaveTextContent('Days of cover');
    expect(screen.getByTestId('playbook-mode-chip')).toHaveTextContent('acme-retail');
    expect(screen.getByTestId('proposal-prop-1')).toHaveAttribute('data-can-act', 'true');
  });

  it('withholds Apply on a playbook proposal from a reader without playbook.edit', async () => {
    // Applying an analysis-area proposal changes the Playbook: the API takes
    // playbook.edit for it, whatever else the role may write.
    mockPerms = ['project.edit', 'knowledge.upload'];
    askInsights.mockResolvedValue({
      ...answer,
      proposals: [{
        id: 'prop-2', type: 'analysis_area', title: 'Add analysis area "Days of cover"',
        status: 'pending', payload: { pack_slug: 'acme-retail', area: { id: 'stock-cover' } },
      }],
    });
    wrap(<ChatPanel projectId="p1" surface="playbook" datasourceId="wh_sales" showHistory={false} />);
    ask(/Describe an analysis area/i, 'watch stock cover');
    await waitFor(() => expect(screen.getByTestId('proposal-prop-2')).toBeInTheDocument());
    expect(screen.getByTestId('proposal-prop-2')).toHaveAttribute('data-can-act', 'false');
  });
});
