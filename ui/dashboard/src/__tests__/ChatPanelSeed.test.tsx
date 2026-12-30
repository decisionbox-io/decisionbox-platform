/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

const askInsights = jest.fn();
const listAskSessions = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: (...a: unknown[]) => listAskSessions(...a),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
  },
}));

// The enterprise ChatPanel pulls in the data-query helpers + role + card
// components; stub them so the test exercises just the classic seeded turn.
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: jest.fn(),
  isDataQueryStart: () => false,
  chartEventsOf: () => [],
}));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/projects/ChartCard', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));

function wrap(ui: React.ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  listAskSessions.mockResolvedValue([]);
});

describe('enterprise ChatPanel seeding', () => {
  it('sends seed_context on the first turn and shows the seed chip', async () => {
    askInsights.mockResolvedValue({ answer: 'A', sources: [], model: 'm', session_id: 's1', proposals: [] });
    wrap(<ChatPanel projectId="p1" seedContext={{ type: 'recommendation', id: 'r1', title: 'Lower EU price' }} showHistory={false} />);

    expect(screen.getByText('Lower EU price')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Explain' } });
    fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);

    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    const [, body] = askInsights.mock.calls[0];
    expect(body.seed_context).toEqual({ type: 'recommendation', id: 'r1' });
  });

  it('does not send seed_context when unseeded', async () => {
    askInsights.mockResolvedValue({ answer: 'A', sources: [], model: 'm', session_id: 's1', proposals: [] });
    wrap(<ChatPanel projectId="p1" showHistory={false} />);
    fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Hi' } });
    fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    const [, body] = askInsights.mock.calls[0];
    expect(body.seed_context).toBeUndefined();
  });

  it('hides the seed chip after "New chat" drops the seed', async () => {
    askInsights.mockResolvedValue({ answer: 'A', sources: [], model: 'm', session_id: 's1', proposals: [] });
    wrap(<ChatPanel projectId="p1" seedContext={{ type: 'insight', id: 'i1', title: 'Churn spike' }} showHistory={false} />);
    // First turn creates a session + assistant message.
    fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Q1' } });
    fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);
    const newChat = await screen.findByText('New chat');
    fireEvent.click(newChat);
    // Back to the empty state, but the seed was dropped — chip must be gone.
    await waitFor(() => expect(screen.queryByText('Churn spike')).not.toBeInTheDocument());
  });
});
