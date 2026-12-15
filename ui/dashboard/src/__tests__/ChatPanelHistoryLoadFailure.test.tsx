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
import { ApiError } from '@/lib/api';

const askInsights = jest.fn();
const getAskSession = jest.fn();

// Only `api` is replaced. The error formatters stay real: mocking them is how
// an earlier version of this test asserted copy the implementation never
// produces, which hid the fact that the panel was describing a failed READ with
// the wording for a failed question.
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: jest.fn().mockResolvedValue([
      { id: 's1', title: 'Why did retention fall in November?', created_at: '2026-12-01T00:00:00Z', message_count: 2 },
    ]),
    getAskSession: (...a: unknown[]) => getAskSession(...a),
    deleteAskSession: jest.fn(),
  },
}));

beforeEach(() => {
  askInsights.mockReset();
  getAskSession.mockReset();
});

async function clickTheSavedConversation() {
  render(
    <MantineProvider>
      <ChatPanel projectId="p1" showHistory />
    </MantineProvider>,
  );
  fireEvent.click(await screen.findByText('Why did retention fall in November?'));
}

it('reports a conversation that will not load instead of asking it again', async () => {
  getAskSession.mockRejectedValue(new ApiError('no answer', 502, 'proxy_upstream_unreachable'));

  await clickTheSavedConversation();

  // Says the read failed and that nothing was sent — not the ask copy, which
  // for this very code says the question may already have been recorded. This
  // click submitted nothing, so that would send the reader hunting for a turn
  // that does not exist.
  await waitFor(() => {
    expect(screen.getByText(/could not be loaded, and nothing was sent/i)).toBeInTheDocument();
  });
  expect(screen.queryByText(/may still have been recorded/i)).not.toBeInTheDocument();
  // The whole point: no new question was submitted on the user's behalf.
  expect(askInsights).not.toHaveBeenCalled();
});

it('says a conversation is gone when the API says it is gone', async () => {
  getAskSession.mockRejectedValue(new ApiError('not found', 404));

  await clickTheSavedConversation();

  // A 404 is an answer: asking again would not bring it back, so the copy does
  // not offer to.
  await waitFor(() => {
    expect(screen.getByText('This conversation is no longer saved.')).toBeInTheDocument();
  });
  expect(askInsights).not.toHaveBeenCalled();
});
