/**
 * @jest-environment jsdom
 *
 * Opening a saved conversation is a read. When it fails it must stay a failed
 * read: the panel used to fall through to asking the model the session's title
 * as a brand-new question, which is a billable call nobody requested from a
 * click that meant "show me what I already asked".
 *
 * It is also the duplicate the proxy's unknown-outcome message
 * (proxy_upstream_unreachable) sends people to Ask history to avoid — on a
 * connection still dropping requests, following that advice would have asked
 * the question again.
 *
 * The enterprise overlay replaces ChatPanel and carries its own copy of this
 * behaviour, so each build tests the panel it ships.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

const askInsights = jest.fn();
const getAskSession = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: jest.fn().mockResolvedValue([
      { id: 's1', title: 'Why did retention fall in November?', created_at: '2026-12-01T00:00:00Z', message_count: 2 },
    ]),
    getAskSession: (...a: unknown[]) => getAskSession(...a),
    deleteAskSession: jest.fn(),
  },
  askErrorMessage: () => 'This conversation could not be loaded.',
}));

beforeEach(() => {
  askInsights.mockReset();
  getAskSession.mockReset();
});

it('reports a conversation that will not load instead of asking it again', async () => {
  getAskSession.mockRejectedValue(new Error('no answer from the API'));

  render(
    <MantineProvider>
      <ChatPanel projectId="p1" showHistory />
    </MantineProvider>,
  );

  const saved = await screen.findByText('Why did retention fall in November?');
  fireEvent.click(saved);

  await waitFor(() => {
    expect(screen.getByText('This conversation could not be loaded.')).toBeInTheDocument();
  });
  // The whole point: no new question was submitted on the user's behalf.
  expect(askInsights).not.toHaveBeenCalled();
});
