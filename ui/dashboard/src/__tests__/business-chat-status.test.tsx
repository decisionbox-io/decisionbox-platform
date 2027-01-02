/**
 * @jest-environment jsdom
 */

/**
 * The business chat's pending answer, through the real conversation hook.
 *
 * The question is echoed at once and replaced by the running turn when the
 * server hands back its id. The status line under it counts from when the
 * question was ASKED — a slow start must not set its clock back to zero.
 */

import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import BusinessChat from '@/components/business/chat/BusinessChat';
import type { ToolEvent } from '@/lib/ask-api';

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
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/business/findings/SuggestedQuestions', () => () => null);

let settleAsk: (value: unknown) => void = () => {};
let sendEvents: (events: ToolEvent[]) => void = () => {};
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: () => new Promise((resolve) => { settleAsk = resolve; }),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
    getAskSuggestions: jest.fn().mockResolvedValue({ questions: [] }),
  },
  askErrorMessage: (e: unknown) => (e as Error)?.message ?? 'failed',
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: (_p: string, _t: string, handlers: { onEvents?: (e: ToolEvent[]) => void }) => {
    sendEvents = (events) => handlers.onEvents?.(events);
    return new Promise(() => {});
  },
  isDataQueryStart: (r: { turn_id?: string }) => Boolean(r?.turn_id),
  chartEventsOf: () => [],
}));

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-10T10:00:00Z'));
  window.localStorage.clear();
});

afterEach(() => {
  jest.useRealTimers();
});

it('keeps counting from the question when the turn arrives, and follows its steps', async () => {
  render(<MantineProvider><BusinessChat projectId="p1" projectName="Acme" fresh /></MantineProvider>);
  const box = screen.getByPlaceholderText(/Ask about Acme/);
  fireEvent.change(box, { target: { value: 'Which region grew?' } });
  fireEvent.submit(box.closest('form')!);

  expect(screen.getByTestId('b-chat-thinking')).toHaveTextContent('Thinking…');

  // The server is slow to hand back the turn.
  act(() => { jest.advanceTimersByTime(12_000); });
  expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 12s');
  await act(async () => {
    settleAsk({ session_id: 's1', turn_id: 't1', status: 'running', poll_interval_ms: 10 });
  });
  expect(screen.getByTestId('answer-status-elapsed')).toHaveTextContent('· 12s');

  act(() => {
    sendEvents([{ round: 1, name: 'query_data', args: { purpose: 'Revenue by region' } }]);
  });
  const status = screen.getByTestId('b-chat-thinking');
  expect(status).toHaveTextContent('Reviewing the results…');
  expect(status).toHaveTextContent('Last step: Revenue by region');
});
