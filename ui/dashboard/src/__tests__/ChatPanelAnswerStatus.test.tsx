/**
 * @jest-environment jsdom
 *
 * The full view's panel says what a pending answer is doing, from the steps
 * it polls — and says it once: a turn on screen shows its own status line,
 * and the panel's "before there is a turn" line gives way to it.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';
import type { ToolEvent } from '@/lib/ask-api';

const askInsights = jest.fn();
const listAskSessions = jest.fn();
const pollTurn = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: (...a: unknown[]) => listAskSessions(...a),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
  },
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: (...a: unknown[]) => pollTurn(...a),
  isDataQueryStart: () => true,
  chartEventsOf: () => [],
}));
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/projects/ChartCard', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));

function send() {
  render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Which region grew?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  listAskSessions.mockResolvedValue([]);
});

describe('a pending answer in the full view', () => {
  it('shows one line before the turn exists', async () => {
    askInsights.mockImplementation(() => new Promise(() => {}));
    send();
    const pending = await screen.findByTestId('chat-pending-status');
    expect(pending).toHaveTextContent('Thinking…');
    expect(screen.queryByText('Thinking...')).not.toBeInTheDocument();
  });

  it('says what the running turn is doing, under its question, and only there', async () => {
    const events: ToolEvent[] = [
      { round: 1, name: 'query_data', args: { purpose: 'Revenue by region, this quarter against last' } },
    ];
    askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 10 });
    pollTurn.mockImplementation((_p: string, _t: string, handlers: { onEvents?: (e: ToolEvent[]) => void }) => {
      handlers.onEvents?.(events);
      return new Promise(() => {});
    });
    send();
    const status = await screen.findByTestId('chat-answer-status');
    expect(status).toHaveTextContent('Reviewing the results…');
    expect(status).toHaveTextContent('Last step: Revenue by region, this quarter against last');
    expect(screen.queryByTestId('chat-pending-status')).not.toBeInTheDocument();
    expect(screen.queryByText('Working through the data…')).not.toBeInTheDocument();
  });
});
