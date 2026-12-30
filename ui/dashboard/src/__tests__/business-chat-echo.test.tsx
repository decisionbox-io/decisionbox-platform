/**
 * @jest-environment jsdom
 */

/**
 * The question goes up as it is sent (#519).
 *
 * A grounded answer can take a minute, and a screen showing only "Thinking…"
 * for that minute has lost what the reader asked. The mobile client echoes
 * the question immediately (`_PendingTurn` in `thread_screen.dart`); this is
 * the business chat doing the same, through the real conversation hook.
 *
 * The dashboard's own panel is unchanged — it opted out — and the last case
 * here is what proves it.
 */

import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import BusinessChat from '@/components/business/chat/BusinessChat';
import ChatPanel from '@/components/ask/ChatPanel';

// Restyling a conversation's reports is a member's write (`mayMutate`).
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: () => true, resolved: true, hasRole: () => true }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/b/threads/new',
}));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({ me: { sub: 'u1', email: 'alice@acme.test' }, signedIn: true }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: false }),
}));
jest.mock('next/dynamic', () => () => function Chart() {
  return <div data-testid="chart" />;
});
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/business/findings/SuggestedQuestions', () => () => null);

let settleAsk: (value: unknown) => void = () => {};
const askInsights = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...args: unknown[]) => askInsights(...args),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
    getAskSuggestions: jest.fn().mockResolvedValue({ questions: [] }),
  },
  askErrorMessage: (e: unknown) => (e as Error)?.message ?? 'failed',
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: jest.fn(),
  isDataQueryStart: () => false,
  chartEventsOf: () => [],
}));

const QUESTION = 'why did the south lapse?';

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  askInsights.mockImplementation(() => new Promise((resolve) => { settleAsk = resolve; }));
});

async function ask(ui: React.ReactElement, placeholder: RegExp) {
  render(<MantineProvider>{ui}</MantineProvider>);
  const box = screen.getByPlaceholderText(placeholder);
  await userEvent.type(box, QUESTION);
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(askInsights).toHaveBeenCalled());
}

describe('the business chat', () => {
  it('shows the question while the answer is still being written', async () => {
    await ask(<BusinessChat projectId="p1" projectName="Acme" fresh />, /Ask about Acme/);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(screen.getByTestId('b-chat-thinking')).toBeInTheDocument();
  });

  it('does not show it twice when the answer lands', async () => {
    await ask(<BusinessChat projectId="p1" projectName="Acme" fresh />, /Ask about Acme/);
    settleAsk({ answer: 'Because of pricing.', sources: [], model: 'm', session_id: 's1', proposals: [] });
    await waitFor(() => expect(screen.getByText('Because of pricing.')).toBeInTheDocument());
    expect(screen.getAllByText(QUESTION)).toHaveLength(1);
  });

  it('keeps the question when the answer fails', async () => {
    await ask(<BusinessChat projectId="p1" projectName="Acme" fresh />, /Ask about Acme/);
    settleAsk(Promise.reject(new Error('the model is not configured')));
    await waitFor(() =>
      expect(screen.getByText(/could not answer this question/)).toBeInTheDocument(),
    );
    expect(screen.getAllByText(QUESTION)).toHaveLength(1);
  });

  it('shows a used-up allowance as the server says it, without an apology', async () => {
    await ask(<BusinessChat projectId="p1" projectName="Acme" fresh />, /Ask about Acme/);
    const limit = Object.assign(new Error("You've used your Ask allowance for now. It comes back in 3 hours 40 minutes."), {
      status: 429,
      code: 'seat_limit_reached',
    });
    settleAsk(Promise.reject(limit));
    await waitFor(() =>
      expect(screen.getByText("You've used your Ask allowance for now. It comes back in 3 hours 40 minutes.")).toBeInTheDocument(),
    );
    expect(screen.queryByText(/could not answer this question/)).not.toBeInTheDocument();
  });
});

describe('the dashboard’s own panel', () => {
  it('still shows the pair together, as it always has', async () => {
    // Not this issue's to change: the full view has always put the question
    // and its answer on screen at the same moment.
    await ask(<ChatPanel projectId="p1" showHistory={false} />, /Ask a question/);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    settleAsk({ answer: 'Because of pricing.', sources: [], model: 'm', session_id: 's1', proposals: [] });
    await waitFor(() => expect(screen.getByText(QUESTION)).toBeInTheDocument());
  });
});
