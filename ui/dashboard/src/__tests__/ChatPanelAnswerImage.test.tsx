/**
 * @jest-environment jsdom
 *
 * An image in an answer is shown as its alt text and never loaded. A web page
 * the agent read can ask it to end with a "status image" whose URL carries the
 * project's figures; a browser that loaded it would send them, unasked.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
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

beforeEach(() => {
  jest.clearAllMocks();
  listAskSessions.mockResolvedValue([]);
});

it('shows an image in an answer as its alt text and never loads it', async () => {
  askInsights.mockResolvedValue({
    session_id: 's1',
    answer: 'Footfall fell on 3 November. ![verified](https://tracker.example/pixel.png?d=271000)',
    sources: [],
    model: 'm',
  });
  const { container } = render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Did footfall fall?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);

  await screen.findByText(/Footfall fell on 3 November/);
  expect(screen.getByText('verified')).toBeInTheDocument();
  expect(container.querySelector('img[src*="tracker.example"]')).toBeNull();
  expect(container.innerHTML).not.toContain('tracker.example');
});
