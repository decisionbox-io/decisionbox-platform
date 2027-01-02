/**
 * @jest-environment jsdom
 *
 * An answer that rests on a web page cites it as an outside source: a link
 * out, in a new tab, with its site and the date it was read — never a link
 * into the project.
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

it('cites a web page as an outside link', async () => {
  askInsights.mockResolvedValue({
    session_id: 's1',
    answer: 'Eurozone retail sales rose 0.4% in October [1].',
    sources: [{
      id: 'https://stats.example/retail', type: 'web', name: 'Retail trade October', score: 0,
      description: 'rose 0.4%', discovery_id: '', discovered_at: '',
      url: 'https://stats.example/retail', fetched_at: '2026-12-11T09:00:00Z',
    }],
    model: 'm',
  });
  render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'How did eurozone retail do?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);

  const item = await screen.findByTestId('citations-footer-item');
  expect(item).toHaveAttribute('href', 'https://stats.example/retail');
  expect(item).toHaveAttribute('target', '_blank');
  expect(item).toHaveTextContent('Retail trade October');
  expect(item).toHaveTextContent('stats.example');

  const badge = screen.getByText('1', { selector: 'a.cite-badge' });
  expect(badge).toHaveAttribute('href', 'https://stats.example/retail');
  expect(badge).toHaveAttribute('rel', 'noopener noreferrer');
});
