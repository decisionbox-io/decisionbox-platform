/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

// A project that has not been configured for per-layer models is refused
// with an instruction naming the settings page (#407). The panel replaced
// EVERY failure with an embedding hint, so the one error in this product
// that tells you exactly what to do was the one being thrown away — and the
// user was sent to fix something unrelated.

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

function ask(panel = <ChatPanel projectId="p1" showHistory={false} />) {
  render(<MantineProvider>{panel}</MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'why?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);
}

beforeEach(() => {
  jest.clearAllMocks();
  listAskSessions.mockResolvedValue([]);
});

describe('enterprise ChatPanel — what it says when a turn fails', () => {
  it('shows the configuration gate\'s own instruction', async () => {
    askInsights.mockRejectedValue(new Error(
      "this project's LLM models have not been configured — open project settings and choose a provider and model for each layer",
    ));
    ask();
    await waitFor(() => {
      expect(screen.getByText(/open project settings and choose a provider and model/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Make sure embedding is configured/i)).not.toBeInTheDocument();
  });

  it('keeps the embedding hint when the failure says nothing useful', async () => {
    askInsights.mockRejectedValue(new Error(''));
    ask();
    await waitFor(() => {
      expect(screen.getByText(/Make sure embedding is configured/i)).toBeInTheDocument();
    });
  });
});
