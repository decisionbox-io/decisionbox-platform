/**
 * @jest-environment jsdom
 *
 * A report produced during a turn is handed over in the conversation itself,
 * not just named. These cover the path from the tool event ask-serve emits to
 * the link the person clicks.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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

// The turn takes the data-query path: the answer arrives by polling the turn
// log, and the tool events arrive with it.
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

function wrap(ui: React.ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

// answerWith runs one turn whose log carries these tool events.
function answerWith(events: ToolEvent[]) {
  askInsights.mockResolvedValue({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 10 });
  pollTurn.mockImplementation(async (_p: string, _t: string, handlers: { onEvents?: (e: ToolEvent[]) => void }) => {
    handlers.onEvents?.(events);
    return { status: 'complete', terminal: true, next_cursor: '', events: [], answer: '“Q3 Revenue” is ready.' };
  });
  wrap(<ChatPanel projectId="p1" showHistory={false} />);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Make me a PDF of this.' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);
}

beforeEach(() => {
  jest.clearAllMocks();
  listAskSessions.mockResolvedValue([]);
});

describe('a report produced in a conversation', () => {
  it('can be downloaded from the message that produced it', async () => {
    answerWith([{
      round: 1,
      name: 'generate_report',
      output: {
        report_id: 'rep-1',
        version: 1,
        title: 'Q3 Revenue',
        format: 'pdf',
        download_path: '/api/v1/projects/p1/reports/rep-1/download/1',
      },
    }]);

    const link = await screen.findByRole('link', { name: /download/i });
    expect(link).toHaveAttribute('href', '/api/v1/projects/p1/reports/rep-1/download/1');
    expect(screen.getByText('Q3 Revenue')).toBeInTheDocument();
    expect(screen.getByText(/PDF · version 1/)).toBeInTheDocument();
  });

  it('offers nothing when the turn only looked at what a report could contain', async () => {
    answerWith([{ round: 1, name: 'generate_report', output: { steps: [], message: 'inventory only' } }]);

    await waitFor(() => expect(screen.getByText(/is ready/)).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: /download/i })).not.toBeInTheDocument();
  });
});
