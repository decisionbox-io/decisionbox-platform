/**
 * @jest-environment jsdom
 *
 * A data-query answer's citations arrive with the answer on the terminal
 * poll, so a web page it rests on is cited the moment the answer lands —
 * not only after a reload.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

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

beforeEach(() => {
  jest.clearAllMocks();
  listAskSessions.mockResolvedValue([]);
});

it('shows the web citation that arrives with a data-query answer', async () => {
  askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 10 });
  pollTurn.mockResolvedValue({
    status: 'done', terminal: true, next_cursor: '', events: [],
    answer: 'There was heavy rain in Izmir on 3 November [1].',
    sources: [{
      id: 'https://weather.example/izmir', type: 'web', name: 'Izmir weather, November', score: 0,
      discovery_id: '', url: 'https://weather.example/izmir', fetched_at: '2026-12-11T09:00:00Z',
    }],
  });
  render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Was there rain in Izmir?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);

  const item = await screen.findByTestId('citations-footer-item');
  expect(item).toHaveAttribute('href', 'https://weather.example/izmir');
  expect(item).toHaveAttribute('target', '_blank');
  expect(item).toHaveTextContent('weather.example');
});
