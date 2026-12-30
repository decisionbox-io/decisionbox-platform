/**
 * @jest-environment jsdom
 */

/**
 * Moving between conversations without leaving the one you are in (#519).
 *
 * The chat view had one way to another conversation: back to the Chats
 * screen and in again. Can asked for the list beside the transcript — and
 * asked for the Ask screen's list, not a second one, which is what
 * `ThreadRows` is: the titles, the message counts, the "shared" label and
 * the rule about whose conversation may be deleted are decided in one place.
 *
 * What this file holds: the rows are really the shared ones, the one on
 * screen is marked, and only one aside is open at a time — two panels beside
 * a transcript leave no transcript.
 */

import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BusinessChat from '@/components/business/chat/BusinessChat';
import type { AskSession } from '@/lib/api';

// The full view's way in is shown to admins only (lib/role reads the session).
jest.mock('@/lib/role', () => ({ useRole: () => ({ loading: false, isAdmin: true }) }));

const push = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => '/b/threads/t1',
}));

function thread(id: string, title: string): AskSession {
  return {
    id,
    project_id: 'p1',
    user_id: 'u1',
    title,
    messages: [],
    message_count: 3,
    created_at: '2026-11-20T10:00:00Z',
    updated_at: '2026-11-21T10:00:00Z',
  };
}

const threads = [thread('t1', 'Why did the south drop?'), thread('t2', 'Which lanes are late?')];

jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    me: { sub: 'u1', email: 'alice@acme.test' },
    signedIn: true,
    projectId: 'p1',
    threads,
    threadsError: null,
    reloadThreads: jest.fn(),
    identityResolved: true,
    isAnonymous: false,
  }),
}));

jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: () => true, resolved: true, hasRole: () => true }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: false }),
}));
jest.mock('@/components/ask/StyleReferenceButton', () => ({
  __esModule: true,
  STYLE_REFERENCE_ACCEPT: '.pdf',
  uploadStyleReference: jest.fn(),
  default: () => null,
}));
jest.mock('@/components/business/findings/SuggestedQuestions', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/components/ask/ReportCard', () => ({
  __esModule: true,
  default: () => <div data-testid="report-card" />,
}));
jest.mock('@/components/projects/ProposalCard', () => ({ __esModule: true, default: () => null }));
jest.mock('next/dynamic', () => () => function Chart() {
  return <div data-testid="chart" />;
});

const deleteAskSession = jest.fn();
jest.mock('@/lib/api', () => ({ api: { deleteAskSession: (...a: unknown[]) => deleteAskSession(...a) } }));

/** One answered turn that produced a chart, so BOTH toggles are offered. */
const CHARTED = {
  turnId: 'turn-1',
  question: 'Why did the south drop?',
  answer: 'Because of the freight lanes.',
  sources: [],
  proposals: [],
  status: 'completed',
  toolEvents: [{ round: 1, name: 'render_chart', output: { type: 'bar', title: 'Late lanes' } }],
};

const conversation = {
  messages: [CHARTED],
  setMessages: jest.fn(),
  sessionId: 't1',
  priorSeedSessions: [],
  ask: jest.fn(),
  loading: false,
  question: '',
  setQuestion: jest.fn(),
  submit: jest.fn(),
  restoring: false,
  sessionError: null,
  bottomRef: { current: null },
  reconnect: jest.fn(),
};

jest.mock('@/components/ask/useAskConversation', () => ({
  useAskConversation: () => conversation,
}));

function chat() {
  return render(<BusinessChat projectId="p1" projectName="Olist" sessionId="t1" fresh={false} />);
}

beforeEach(() => {
  push.mockReset();
  deleteAskSession.mockReset();
  // The guard below reads the LIVE address, so the test has to have one.
  window.history.replaceState({}, '', '/b/threads/t1');
});

describe('the conversations beside the conversation', () => {
  it('is shut until it is asked for', () => {
    chat();
    expect(screen.queryByTestId('b-chat-threads')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-chat-threads-toggle')).toHaveTextContent('Conversations (2)');
  });

  it('lists them with the shared rows, and marks the one on screen', async () => {
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    const panel = screen.getByTestId('b-chat-threads');
    expect(panel).toBeInTheDocument();
    // The Ask screen's own rows: same test ids, same hrefs, same delete offer.
    expect(screen.getByTestId('b-thread-t1')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('b-thread-t2')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('b-thread-t2')).toHaveAttribute('href', '/b/threads/t2?p=p1');
    expect(screen.getByTestId('b-thread-delete-t1')).toBeInTheDocument();
  });

  it('shows one panel at a time', async () => {
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    await userEvent.click(screen.getByTestId('b-chat-resources-toggle'));
    expect(screen.getByTestId('b-chat-resources')).toBeInTheDocument();
    expect(screen.queryByTestId('b-chat-threads')).not.toBeInTheDocument();
  });

  it('closes on the second click', async () => {
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    expect(screen.queryByTestId('b-chat-threads')).not.toBeInTheDocument();
  });

  it('leaves the address behind when the conversation on screen is deleted', async () => {
    // Its id no longer resolves, so staying here would ask the server for a
    // session it has just removed and show the failure of a write that
    // worked.
    deleteAskSession.mockResolvedValue(undefined);
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    await userEvent.click(screen.getByTestId('b-thread-delete-t1'));
    await userEvent.click(screen.getByTestId('b-thread-delete-confirm-t1'));
    expect(deleteAskSession).toHaveBeenCalledWith('p1', 't1');
    expect(push).toHaveBeenCalledWith('/b/threads');
  });

  it('stays where the reader has moved to, if they moved while it was deleting', async () => {
    // A delete that is still in flight when the reader opens another
    // conversation must not push the list over the one they just opened —
    // the callback cannot trust what was on screen when it was sent.
    let finish: () => void = () => {};
    deleteAskSession.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    await userEvent.click(screen.getByTestId('b-thread-delete-t1'));
    await userEvent.click(screen.getByTestId('b-thread-delete-confirm-t1'));
    window.history.replaceState({}, '', '/b/threads/t2');
    await act(async () => {
      finish();
    });
    expect(push).not.toHaveBeenCalled();
  });

  it('stays put when another conversation is deleted', async () => {
    deleteAskSession.mockResolvedValue(undefined);
    chat();
    await userEvent.click(screen.getByTestId('b-chat-threads-toggle'));
    await userEvent.click(screen.getByTestId('b-thread-delete-t2'));
    await userEvent.click(screen.getByTestId('b-thread-delete-confirm-t2'));
    expect(deleteAskSession).toHaveBeenCalledWith('p1', 't2');
    expect(push).not.toHaveBeenCalled();
  });
});
