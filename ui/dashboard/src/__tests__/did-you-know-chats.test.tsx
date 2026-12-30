/**
 * @jest-environment jsdom
 */

/**
 * "Did you know" in the screens that wait for answers, through the real
 * conversation hook: the business chat (Ask and a bot's chat) and the full
 * view's panel. It appears under the status line once the answer has been
 * pending for five seconds, asks once with the question and the
 * conversation, opens findings in the view it is shown in, and goes the
 * moment the answer lands — a response that arrives after is ignored.
 */

import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import BusinessChat from '@/components/business/chat/BusinessChat';
import ChatPanel from '@/components/ask/ChatPanel';
import type { DidYouKnowItem } from '@/lib/ask-assist-api';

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

const didYouKnow = jest.fn();
jest.mock('@/lib/ask-assist-api', () => {
  const actual = jest.requireActual('@/lib/ask-assist-api');
  return {
    ...actual,
    askAssistApi: {
      bank: jest.fn().mockResolvedValue({ yours: [], suggested: [], terms: [] }),
      suggest: jest.fn().mockResolvedValue({ questions: [] }),
      complete: jest.fn().mockResolvedValue({ completions: [] }),
      dismissAction: jest.fn(),
      didYouKnow: (...a: unknown[]) => didYouKnow(...a),
    },
  };
});

let answer: (final: { answer: string; status: string }) => void = () => {};
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: () => Promise.resolve({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 10 }),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
    getAskSuggestions: jest.fn().mockResolvedValue({ questions: [] }),
  },
  askErrorMessage: (e: unknown) => (e as Error)?.message ?? 'failed',
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: () => new Promise((resolve) => { answer = resolve; }),
  isDataQueryStart: (r: { turn_id?: string }) => Boolean(r?.turn_id),
  chartEventsOf: () => [],
}));

const ITEMS: DidYouKnowItem[] = [
  { text: 'Did you know voucher orders cancel at 2.43% vs 0.57% for credit card?', finding_id: 'ins-1', finding_kind: 'insight', discovery_id: 'run-7' },
  { text: 'Did you know freight is 26.3% of the price on Northeast lanes?', finding_id: 'rec-1', finding_kind: 'recommendation', discovery_id: 'run-7' },
];

// Each test asks its own question: the block asks once per pending answer.
let n = 0;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-10T10:00:00Z'));
  window.localStorage.clear();
  didYouKnow.mockReset();
  didYouKnow.mockResolvedValue(ITEMS);
});
afterEach(() => {
  jest.useRealTimers();
});

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

async function ask(placeholder: RegExp) {
  n += 1;
  const question = `Which payment types cancel most? (${n})`;
  const box = screen.getByPlaceholderText(placeholder);
  fireEvent.change(box, { target: { value: question } });
  await act(async () => {
    fireEvent.submit(box.closest('form')!);
  });
  return question;
}

describe('the business chat', () => {
  it('shows the lines under the status line after five seconds, asked once with the question and conversation', async () => {
    render(<MantineProvider><BusinessChat projectId="p1" projectName="Acme" fresh /></MantineProvider>);
    const question = await ask(/Ask about Acme/);
    await advance(4900);
    expect(didYouKnow).not.toHaveBeenCalled();
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
    await advance(100);
    expect(didYouKnow).toHaveBeenCalledTimes(1);
    expect(didYouKnow).toHaveBeenCalledWith('p1', question, 's1');
    const block = screen.getByTestId('did-you-know');
    expect(screen.getByTestId('b-chat-thinking')).toContainElement(block);
    const link = screen.getByTestId('did-you-know-link');
    expect(link).toHaveTextContent(ITEMS[0].text);
    expect(link).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
    expect(link).toHaveAttribute('target', '_blank');
    await advance(30_000);
    expect(didYouKnow).toHaveBeenCalledTimes(1);
  });

  it('goes the moment the answer arrives', async () => {
    render(<MantineProvider><BusinessChat projectId="p1" projectName="Acme" fresh /></MantineProvider>);
    await ask(/Ask about Acme/);
    await advance(5000);
    expect(screen.getByTestId('did-you-know')).toBeInTheDocument();
    await act(async () => {
      answer({ answer: 'Vouchers cancel most.', status: 'completed' });
    });
    expect(screen.getByText('Vouchers cancel most.')).toBeInTheDocument();
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
    await advance(10_000);
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
  });

  it('ignores lines that come back after the answer', async () => {
    let lines: (items: DidYouKnowItem[]) => void = () => {};
    didYouKnow.mockImplementation(() => new Promise((r) => { lines = r; }));
    render(<MantineProvider><BusinessChat projectId="p1" projectName="Acme" fresh /></MantineProvider>);
    await ask(/Ask about Acme/);
    await advance(5000);
    expect(didYouKnow).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer({ answer: 'Vouchers cancel most.', status: 'completed' });
    });
    await act(async () => {
      lines(ITEMS);
    });
    await advance(10_000);
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
  });

  it('never asks for an answer that came within five seconds', async () => {
    render(<MantineProvider><BusinessChat projectId="p1" projectName="Acme" fresh /></MantineProvider>);
    await ask(/Ask about Acme/);
    await advance(3000);
    await act(async () => {
      answer({ answer: 'Quick.', status: 'completed' });
    });
    await advance(30_000);
    expect(didYouKnow).not.toHaveBeenCalled();
  });

  it("shows them in a bot's chat too", async () => {
    render(
      <MantineProvider>
        <BusinessChat projectId="p1" fresh surface="bot" composerPlaceholder="Ask your bot…" />
      </MantineProvider>,
    );
    await ask(/Ask your bot/);
    await advance(5000);
    expect(screen.getByTestId('did-you-know-link')).toHaveAttribute('href', '/b/insights/ins-1?p=p1');
  });
});

describe("the full view's panel", () => {
  it('shows the lines under the status line, each opening the full view\'s finding page in a new tab', async () => {
    render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
    const question = await ask(/Ask a question/i);
    await advance(5000);
    expect(didYouKnow).toHaveBeenCalledWith('p1', question, 's1');
    expect(screen.getByTestId('chat-answer-status')).toContainElement(screen.getByTestId('did-you-know'));
    const link = screen.getByTestId('did-you-know-link');
    expect(link).toHaveAttribute('href', '/projects/p1/discoveries/run-7/insights/ins-1');
    expect(link).toHaveAttribute('target', '_blank');
    fireEvent.click(screen.getAllByTestId('did-you-know-dot')[1]);
    expect(screen.getByTestId('did-you-know-link')).toHaveAttribute('href', '/projects/p1/discoveries/run-7/recommendations/rec-1');
    await act(async () => {
      answer({ answer: 'Vouchers cancel most.', status: 'completed' });
    });
    expect(screen.queryByTestId('did-you-know')).not.toBeInTheDocument();
  });

  it('not while the Playbook is being edited', async () => {
    render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} surface="playbook" /></MantineProvider>);
    const box = screen.getAllByRole('textbox')[0];
    fireEvent.change(box, { target: { value: 'Add an area about cancellations' } });
    await act(async () => {
      fireEvent.submit(box.closest('form')!);
    });
    await advance(10_000);
    expect(didYouKnow).not.toHaveBeenCalled();
  });
});
