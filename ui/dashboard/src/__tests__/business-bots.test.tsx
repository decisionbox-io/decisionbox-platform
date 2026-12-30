/**
 * @jest-environment jsdom
 */

/**
 * People's bots in the business view (#555): the conversation, where a bot
 * sometimes writes first; making a bot through its interview; a bot's
 * Updates, Chat and About tabs and its side panel; the overview; and the
 * sidebar section.
 */

import '@testing-library/jest-dom';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import BusinessChat, { botNoteLabel } from '@/components/business/chat/BusinessChat';
import BotPage from '@/app/b/bots/[botId]/page';
import BotsPage from '@/app/b/bots/page';
import NewBotPage from '@/app/b/bots/new/page';
import BusinessNav from '@/components/business/BusinessNav';
import { isBusy, lastRunWords, scheduleHint } from '@/components/business/bots/BotSidePanel';
import { botsApi, type Bot, type BotSchedule } from '@/lib/bots-api';

const push = jest.fn();
const replace = jest.fn();
let mockTab: string | null = null;
let mockReply: string | null = null;
let mockQ: string | null = null;
let mockUpdate: string | null = null;
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => '/b/bots/b1',
  useParams: () => ({ botId: 'b1' }),
  useSearchParams: () => {
    const sp = new URLSearchParams(mockTab ? `tab=${mockTab}` : '');
    if (mockReply) sp.set('reply', mockReply);
    if (mockQ) sp.set('q', mockQ);
    if (mockUpdate) sp.set('update', mockUpdate);
    return sp;
  },
}));
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: () => true, resolved: true, hasRole: () => true }),
}));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    me: { sub: 'u1' },
    signedIn: true,
    projectId: 'p1',
    project: { id: 'p1', name: 'Acme' },
    insights: { findings: [] },
    recommendations: { findings: [] },
  }),
}));
let mockCaps: Record<string, boolean> = { bots: true };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: (key: string) => ({ enabled: Boolean(mockCaps[key]), loading: false }),
}));
jest.mock('next/dynamic', () => () => function Chart() {
  return <div data-testid="chart" />;
});
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/business/findings/SuggestedQuestions', () => () => null);

const askInsights = jest.fn();
const getAskSession = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...args: unknown[]) => askInsights(...args),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: (...args: unknown[]) => getAskSession(...args),
    deleteAskSession: jest.fn(),
    getAskSuggestions: jest.fn().mockResolvedValue({ questions: [] }),
  },
  askErrorMessage: (e: unknown) => (e as Error)?.message ?? 'failed',
}));
jest.mock('@/lib/ask-api', () => ({
  askApi: { getTurn: jest.fn() },
  pollTurn: jest.fn(() => new Promise(() => {})),
  isDataQueryStart: (r: { turn_id?: string }) => Boolean(r?.turn_id),
  chartEventsOf: () => [],
}));

jest.mock('@/lib/bots-api', () => ({
  botsApi: {
    team: jest.fn(),
    nav: jest.fn(),
    setNav: jest.fn(),
    feed: jest.fn(),
    openTeam: jest.fn(),
    changeTeam: jest.fn(),
    erase: jest.fn(),
    unread: jest.fn(),
    list: jest.fn(),
    create: jest.fn(),
    projectUpdates: jest.fn(),
    open: jest.fn(),
    change: jest.fn(),
    remove: jest.fn(),
    answer: jest.fn(),
    cancelInterview: jest.fn(),
    start: jest.fn(),
    reshape: jest.fn(),
    updates: jest.fn(),
    markRead: jest.fn(),
    feedback: jest.fn(),
    notes: jest.fn(),
    deleteNote: jest.fn(),
    schedules: jest.fn(),
    deleteSchedule: jest.fn(),
    setScheduleEnabled: jest.fn(),
    card: jest.fn(),
    runSchedule: jest.fn(),
  },
}));
const bots = botsApi as unknown as Record<string, jest.Mock>;

const brief = {
  purpose: 'Watches deliveries into Rio, so you can decide which routes to push.',
  watches: 'On-time rate, late orders',
  writes_when: 'After each run; Mondays',
  cant_do: 'No carrier names — works by route.',
  style: 'Short numbers',
  after_run: true,
};

const active: Bot = {
  id: 'b1',
  project_id: 'p1',
  name: 'Rio Watch',
  color: 'teal',
  status: 'active',
  brief,
  ready: false,
  after_run: true,
  push: true,
  email: false,
  pages: ['pg1'],
  current_page: 'pg1',
  unread: 2,
  last_used_at: '2026-12-08T00:00:00Z',
  created_at: '2026-12-08T00:00:00Z',
};

const draft: Bot = {
  ...active,
  name: 'Rio Watch',
  status: 'draft',
  brief: { purpose: '', watches: '', writes_when: '', cant_do: '', style: '', after_run: false },
  pages: [],
  current_page: undefined,
  unread: 0,
  interview: [
    { role: 'bot', text: "Hi — I'm your new bot. What should I call myself?", at: '' },
    { role: 'person', text: 'Rio Watch', at: '' },
    { role: 'bot', text: 'What should I do for you?', choices: ['Watch deliveries', 'Watch sellers'], at: '' },
  ],
  draft: { purpose: '', watches: '', writes_when: '', cant_do: '', style: '', after_run: false },
};

const page = {
  id: 'pg1',
  project_id: 'p1',
  title: 'Rio Watch',
  surface: 'bot',
  message_count: 3,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
  messages: [
    { question: '(A discovery run finished — 8 December 2026)', answer: 'On-time delivery into Rio fell to 81%.', sources: [], model: 'm', created_at: '2026-12-08T09:00:00Z', origin: 'bot_note' },
    { question: 'Revenue by region?', answer: 'Revenue rose 4% in the north.', sources: [], model: 'm', created_at: '2026-12-08T09:05:00Z', origin: 'schedule' },
    { question: 'Alert: the late rate is above 15%', answer: 'Yesterday 16.8% were late.', sources: [], model: 'm', created_at: '2026-12-08T09:10:00Z', origin: 'alert' },
  ],
};

const card = (id: string, extra: object = {}) => ({
  id,
  bot_id: 'b1',
  project_id: 'p1',
  kind: 'alert',
  title: 'Late rate into Rio hit 16.8%',
  body: 'Yesterday 16.8% of orders into Rio were late.',
  page_id: 'pg1',
  every: 'every day at 09:00 (UTC)',
  created_at: '2026-12-08T09:10:00Z',
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockCaps = { bots: true };
  mockTab = null;
  mockReply = null;
  getAskSession.mockResolvedValue(page);
  bots.team.mockResolvedValue({ team: [], can_manage: false });
  bots.nav.mockResolvedValue({ order: [], pinned: [], sections: [], show_all: false });
  bots.unread.mockResolvedValue({ bots: { b1: 2 }, projects: { p1: 2 }, total: 2 });
  bots.list.mockResolvedValue({ bots: [active], max: 5, has_profile: true });
  bots.open.mockResolvedValue(active);
  bots.updates.mockResolvedValue([card('u1')]);
  bots.projectUpdates.mockResolvedValue([card('u1')]);
  bots.markRead.mockResolvedValue(undefined);
  bots.feedback.mockResolvedValue(undefined);
  bots.notes.mockResolvedValue([{ id: 'n1', bot_id: 'b1', text: 'Prefers weekly numbers', created_at: '' }]);
  bots.deleteNote.mockResolvedValue(undefined);
  bots.schedules.mockResolvedValue([
    { id: 's1', bot_id: 'b1', title: 'Weekly on-time rate', question: 'q', every: 'every Monday at 08:30 (UTC)', enabled: true, created_at: '' },
    { id: 's2', bot_id: 'b1', title: 'Late rate into Rio', question: 'q', only_if: 'it is above 15%', every: 'every day at 09:00 (UTC)', enabled: true, created_at: '' },
  ]);
  bots.change.mockImplementation(async (_p: string, _b: string, change: object) => ({ ...active, ...change }));
});

const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

describe('the conversation', () => {
  it('shows what a bot wrote first and its alerts as its own messages, and a scheduled answer as scheduled', async () => {
    wrap(<BusinessChat projectId="p1" sessionId="pg1" fresh={false} surface="bot" composerPlaceholder="Message Rio Watch…" />);
    await screen.findByText('On-time delivery into Rio fell to 81%.');
    expect(screen.getByTestId('b-chat-bot-note')).toHaveTextContent('A discovery run finished — 8 December 2026');
    expect(screen.getByTestId('b-chat-bot-alert')).toHaveTextContent('Alert: the late rate is above 15%');
    expect(screen.queryByText('(A discovery run finished — 8 December 2026)')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-chat-scheduled')).toHaveTextContent('Scheduled question');
    expect(screen.getByPlaceholderText('Message Rio Watch…')).toBeInTheDocument();
  });

  it('asks on the bot surface, in its page, and keeps its turn out of Ask’s resume slot', async () => {
    askInsights.mockResolvedValue({ session_id: 'pg1', turn_id: 't1', status: 'running', poll_interval_ms: 2000 });
    wrap(<BusinessChat projectId="p1" sessionId="pg1" fresh={false} surface="bot" composerPlaceholder="Message Rio Watch…" />);
    await screen.findByText('On-time delivery into Rio fell to 81%.');
    await userEvent.type(screen.getByPlaceholderText('Message Rio Watch…'), 'and São Paulo?');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    expect(askInsights.mock.calls[0][1]).toMatchObject({ question: 'and São Paulo?', session_id: 'pg1', surface: 'bot' });
    expect(window.localStorage.getItem('db-ask-active-turn:p1')).toBeNull();
  });

  it('labels a note without its brackets', () => {
    expect(botNoteLabel('(A discovery run finished — 8 December 2026)')).toBe('A discovery run finished — 8 December 2026');
    expect(botNoteLabel('plain')).toBe('plain');
  });
});

describe('making a bot', () => {
  it('makes one bot per visit and opens it', async () => {
    bots.create.mockResolvedValue({ ...draft, id: 'b9' });
    const { rerender } = wrap(<NewBotPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/b/bots/b9?p=p1'));
    rerender(<MantineProvider><NewBotPage /></MantineProvider>);
    expect(bots.create).toHaveBeenCalledTimes(1);
  });

  it('asks its questions, sends a picked choice, and starts with the proposals the person kept', async () => {
    bots.open.mockResolvedValue(draft);
    const ready: Bot = {
      ...draft,
      ready: true,
      interview: [...draft.interview!, { role: 'person', text: 'Watch deliveries', at: '' }, { role: 'bot', text: "That's what I need. Check my brief and press Start.", at: '' }],
      draft: {
        ...brief,
        proposals: [
          { id: 'p1', title: 'Weekly on-time rate', question: 'q', when: { every: 'week' }, accepted: true, every: 'every Monday at 08:30 (UTC)' },
          { id: 'p2', title: 'Late rate into Rio', question: 'q', when: { every: 'day' }, only_if: 'it is above 15%', accepted: true, every: 'every day at 09:00 (UTC)' },
        ],
      },
    };
    bots.answer.mockResolvedValue(ready);
    bots.start.mockResolvedValue({ bot: active, schedules: [] });
    wrap(<BotPage />);

    expect(await screen.findByText('What should I do for you?')).toBeInTheDocument();
    expect(screen.getByTestId('b-bot-start')).toBeDisabled();
    // Nothing it can't answer yet: that part of the brief stays out of sight.
    expect(screen.getByTestId('b-bot-brief-purpose')).toHaveTextContent('Not yet');
    expect(screen.queryByTestId('b-bot-brief-cant_do')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Watch deliveries' }));
    await waitFor(() => expect(bots.answer).toHaveBeenCalledWith('p1', 'b1', { picked: ['Watch deliveries'] }));

    expect(await screen.findByTestId('b-bot-brief-purpose')).toHaveTextContent('Watches deliveries into Rio');
    expect(screen.getByTestId('b-bot-brief-cant_do')).toHaveTextContent('No carrier names');
    expect(screen.getByText(/writes only if it is above 15%/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('b-bot-proposal-p1'));
    await userEvent.click(screen.getByTestId('b-bot-start'));
    await waitFor(() => expect(bots.start).toHaveBeenCalledWith('p1', 'b1', ['p2']));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/b/bots/b1?p=p1&tab=chat'));
  });

  it('throws away a bot that was never started', async () => {
    bots.open.mockResolvedValue(draft);
    bots.remove.mockResolvedValue(undefined);
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-interview-delete'));
    expect(bots.remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('b-bot-interview-delete-confirm'));
    await waitFor(() => expect(bots.remove).toHaveBeenCalledWith('p1', 'b1'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/b/bots'));
  });

  it('offers no delete while a bot at work is asking again: its brief stays', async () => {
    bots.open.mockResolvedValue({ ...active, interview: [{ role: 'bot', text: 'What should change about what I do for you?', at: '' }], draft: brief });
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-bot-interview-cancel')).toBeInTheDocument();
    expect(screen.queryByTestId('b-bot-interview-delete')).not.toBeInTheDocument();
  });

  it('sends a typed answer, and "That’s enough" stops the questions', async () => {
    bots.open.mockResolvedValue(draft);
    bots.answer.mockResolvedValue(draft);
    wrap(<BotPage />);
    await userEvent.type(await screen.findByTestId('b-bot-interview-input'), 'Keep an eye on Rio');
    await userEvent.click(screen.getByTestId('b-bot-interview-send'));
    await waitFor(() => expect(bots.answer).toHaveBeenCalledWith('p1', 'b1', { answer: 'Keep an eye on Rio', picked: [], done: false }));
    await userEvent.click(screen.getByTestId('b-bot-interview-enough'));
    await waitFor(() => expect(bots.answer).toHaveBeenLastCalledWith('p1', 'b1', { answer: '', picked: [], done: true }));
  });
});

describe('the interview keeps the person’s ticks', () => {
  it('on the proposal they unticked, even when the server renumbers the proposals', async () => {
    const prop = (id: string, title: string) => ({ id, title, question: title + '?', when: { every: 'week' as const }, accepted: true, every: 'every Monday' });
    const withProps = (props: ReturnType<typeof prop>[], ready = false): Bot => ({
      ...draft,
      ready,
      interview: ready ? [...draft.interview!, { role: 'bot', text: 'Press Start.', at: '' }] : draft.interview,
      draft: { ...brief, proposals: props },
    });
    bots.open.mockResolvedValue(withProps([prop('p1', 'Weekly rate'), prop('p2', 'Late alert')]));
    // The next answer adds a proposal in front: every id moves.
    bots.answer.mockResolvedValue(withProps([prop('p1', 'Seller flag'), prop('p2', 'Weekly rate'), prop('p3', 'Late alert')], true));
    bots.start.mockResolvedValue({ bot: active, schedules: [] });
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-proposal-p1')); // untick "Weekly rate"
    await userEvent.type(screen.getByTestId('b-bot-interview-input'), 'Also sellers');
    await userEvent.click(screen.getByTestId('b-bot-interview-send'));
    await screen.findByText('Seller flag');
    expect(screen.getByTestId('b-bot-proposal-p2')).not.toBeChecked();
    expect(screen.getByTestId('b-bot-proposal-p1')).toBeChecked();
    await userEvent.click(screen.getByTestId('b-bot-start'));
    await waitFor(() => expect(bots.start).toHaveBeenCalledWith('p1', 'b1', ['p1', 'p3']));
  });
});

describe('a bot at work', () => {
  it('shows its cards and marks them read; "Not useful" is remembered', async () => {
    bots.updates.mockResolvedValue([card('u1'), card('u2', { kind: 'run', title: 'Late deliveries into Rio rose', created_at: '2026-12-08T09:00:00Z' })]);
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-bot-name-title')).toHaveTextContent('Rio Watch');
    expect(screen.getByTestId('b-bot-purpose')).toHaveTextContent('Watches deliveries into Rio');
    const cards = await screen.findByTestId('b-bot-updates');
    expect(within(cards).getByText('Late rate into Rio hit 16.8%')).toBeInTheDocument();
    // Reply, under the card, opening Chat on a reply to it.
    const reply = within(screen.getByTestId('b-bot-update-u1')).getByTestId('b-bot-update-reply');
    expect(reply).toHaveAttribute('href', '/b/bots/b1?p=p1&tab=chat&reply=u1');
    expect(reply).toHaveTextContent('Reply');
    // An alert card has nothing else to offer: no row of buttons under it.
    expect(within(screen.getByTestId('b-bot-update-u1')).queryByTestId('b-bot-update-not-useful')).not.toBeInTheDocument();
    await waitFor(() => expect(bots.markRead).toHaveBeenCalledWith('p1', 'b1'));
    // Feedback only on what the bot chose to write after a run: an alert
    // comes because the person asked for it.
    expect(within(screen.getByTestId('b-bot-update-u1')).queryByTestId('b-bot-update-not-useful')).not.toBeInTheDocument();
    // It sits under "More", with the rest of the message.
    await userEvent.click(within(screen.getByTestId('b-bot-update-u2')).getByTestId('b-bot-update-more'));
    await userEvent.click(within(screen.getByTestId('b-bot-update-u2')).getByTestId('b-bot-update-not-useful'));
    await waitFor(() => expect(bots.feedback).toHaveBeenCalledWith('p1', 'b1', 'u2', true));
  });

  it('opens on the message a Feed card led to, shown whole and marked', async () => {
    // Eren, 25 Dec: a Feed card is one link; its message is on its bot's page.
    mockUpdate = 'u2';
    try {
      bots.updates.mockResolvedValue([
        card('u1'),
        card('u2', { kind: 'run', title: 'Late deliveries into Rio rose', body: 'Late rate rose.\n\nThe rest of it.', created_at: '2026-12-08T09:00:00Z' }),
      ]);
      wrap(<BotPage />);
      const focused = await screen.findByTestId('b-bot-update-u2');
      expect(focused).toHaveAttribute('data-current', 'true');
      expect(within(focused).getByTestId('b-bot-update-rest')).toHaveTextContent('The rest of it.');
      expect(screen.getByTestId('b-bot-update-u1')).not.toHaveAttribute('data-current');
    } finally {
      mockUpdate = null;
    }
  });

  it('fetches an older message the list does not serve, so a Feed card lands on it', async () => {
    mockUpdate = 'u9';
    try {
      bots.updates.mockResolvedValue([card('u1')]);
      bots.card.mockResolvedValue(card('u9', { kind: 'run', title: 'From weeks ago' }));
      wrap(<BotPage />);
      const older = await screen.findByTestId('b-bot-update-u9');
      expect(older).toHaveAttribute('data-current', 'true');
      expect(bots.card).toHaveBeenCalledWith('p1', 'b1', 'u9');
    } finally {
      mockUpdate = null;
    }
  });

  it('scrolls to that message once, not again when another card is rated', async () => {
    mockUpdate = 'u2';
    const scroll = jest.fn();
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      bots.updates.mockResolvedValue([
        card('u1', { kind: 'run', title: 'Another', body: 'One.\n\nTwo.' }),
        card('u2', { kind: 'run', title: 'Late deliveries into Rio rose', created_at: '2026-12-08T09:00:00Z' }),
      ]);
      bots.feedback.mockResolvedValue(undefined);
      wrap(<BotPage />);
      await screen.findByTestId('b-bot-update-u2');
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      await userEvent.click(within(screen.getByTestId('b-bot-update-u1')).getByTestId('b-bot-update-more'));
      await userEvent.click(within(screen.getByTestId('b-bot-update-u1')).getByTestId('b-bot-update-not-useful'));
      await waitFor(() => expect(bots.feedback).toHaveBeenCalledWith('p1', 'b1', 'u1', true));
      await waitFor(() => expect(screen.getByTestId('b-bot-update-u1')).toHaveStyle({ opacity: '0.6' }));
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      mockUpdate = null;
      Element.prototype.scrollIntoView = before;
    }
  });

  it('replies to a card: says so above the box, sends the card with the next question, then lets it go', async () => {
    mockTab = 'chat';
    mockReply = 'u7';
    bots.card.mockResolvedValue(card('u7', { title: 'Late rate into Rio hit 16.8%' }));
    askInsights.mockResolvedValue({ session_id: 'pg1', answer: 'Transit, not sellers.', sources: [], model: 'm' });
    wrap(<BotPage />);
    const bar = await screen.findByTestId('b-chat-replying-to');
    expect(bar).toHaveTextContent('Replying to: Late rate into Rio hit 16.8%');
    expect(bots.card).toHaveBeenCalledWith('p1', 'b1', 'u7');
    await userEvent.type(screen.getByPlaceholderText('Message Rio Watch…'), 'Why?');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(askInsights).toHaveBeenCalled());
    expect(askInsights.mock.calls[0][1]).toMatchObject({ question: 'Why?', session_id: 'pg1', reply_to: 'u7' });
    // Sent: the URL lets the card go, and the question says what it answered.
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/b/bots/b1?p=p1&tab=chat'));
    expect(await screen.findByTestId('b-chat-replied-to')).toHaveTextContent('Replying to: Late rate into Rio hit 16.8%');
  });

  it('asks a question from the chat bar on its other tabs in its own conversation', async () => {
    // The bar on Updates opens Chat with ?q=: asked once the conversation
    // has opened, then taken out of the address.
    mockTab = 'chat';
    mockQ = 'What changed this week?';
    askInsights.mockResolvedValue({ session_id: 'pg1', answer: 'Little.', sources: [], model: 'm' });
    try {
      wrap(<BotPage />);
      await waitFor(() => expect(askInsights).toHaveBeenCalledTimes(1));
      expect(askInsights.mock.calls[0][1]).toMatchObject({ question: 'What changed this week?', session_id: 'pg1' });
      expect(replace).toHaveBeenCalledWith('/b/bots/b1?p=p1&tab=chat');
    } finally {
      mockQ = null;
    }
  });

  it('lets a reply go when dismissed, and when its card is gone', async () => {
    mockTab = 'chat';
    mockReply = 'u7';
    bots.card.mockResolvedValue(card('u7'));
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-chat-replying-to-dismiss'));
    expect(replace).toHaveBeenCalledWith('/b/bots/b1?p=p1&tab=chat');

    replace.mockClear();
    bots.card.mockRejectedValue(new Error('no such card'));
    wrap(<BotPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/b/bots/b1?p=p1&tab=chat'));
  });

  it('shows what an earlier question replied to', async () => {
    mockTab = 'chat';
    getAskSession.mockResolvedValue({ ...page, messages: [...page.messages, { question: 'Why?', answer: 'Transit.', sources: [], model: 'm', created_at: '2026-12-08T10:00:00Z', reply_to: { id: 'u1', title: 'Late rate into Rio hit 16.8%' } }] });
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-chat-replied-to')).toHaveTextContent('Replying to: Late rate into Rio hit 16.8%');
  });

  it('opens its earlier messages inside the chat', async () => {
    mockTab = 'chat';
    const old = { ...page, id: 'pg0', messages: [
      { question: '(A discovery run finished — 30 November 2026)', answer: 'Deliveries into Rio slowed.', sources: [], model: 'm', created_at: '2026-11-30T09:00:00Z', origin: 'bot_note' },
    ] };
    bots.open.mockResolvedValue({ ...active, pages: ['pg0', 'pg1'] });
    getAskSession.mockImplementation(async (_p: string, id: string) => (id === 'pg0' ? old : page));
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-show-earlier'));
    expect(await screen.findByTestId('b-bot-earlier')).toHaveTextContent('Deliveries into Rio slowed.');
    // In the chat's own scrolling area, above its messages — one conversation.
    expect(screen.getByTestId('b-chat-transcript')).toContainElement(screen.getByTestId('b-bot-earlier'));
  });

  it('says so, rather than showing it, when an answer from the data is withheld', async () => {
    bots.updates.mockResolvedValue([card('u1', { body: '', withheld: true })]);
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-bot-update-withheld')).toHaveTextContent('your role can no longer see');
  });

  it('lists its schedules and alerts and what it keeps in mind, and switches its notes off', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    wrap(<BotPage />);
    const scheds = await screen.findByTestId('b-bot-schedules');
    await waitFor(() => expect(within(scheds).getByText('Late rate into Rio')).toBeInTheDocument());
    expect(within(scheds).getByText(/only if it is above 15%/i)).toBeInTheDocument();
    const notes = screen.getByTestId('b-bot-notes');
    await waitFor(() => expect(within(notes).getByText(/Prefers weekly numbers/)).toBeInTheDocument());
    // Forgetting asks first; Cancel keeps it.
    await userEvent.click(screen.getByTestId('b-bot-forget-n1'));
    expect(screen.getByTestId('b-confirm')).toHaveTextContent('Rio Watch will no longer keep in mind: “Prefers weekly numbers”');
    await userEvent.click(screen.getByTestId('b-confirm-cancel'));
    expect(screen.queryByTestId('b-confirm')).not.toBeInTheDocument();
    expect(bots.deleteNote).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('b-bot-forget-n1'));
    await userEvent.click(screen.getByTestId('b-confirm-ok'));
    await waitFor(() => expect(bots.deleteNote).toHaveBeenCalledWith('p1', 'b1', 'n1'));
    await waitFor(() => expect(screen.queryByTestId('b-confirm')).not.toBeInTheDocument());
    await userEvent.click(screen.getByTestId('b-bot-switch-after-run'));
    await waitFor(() => expect(bots.change).toHaveBeenCalledWith('p1', 'b1', { after_run: false }));
  });

  it('does not offer its cards by email where the deployment cannot send email', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    wrap(<BotPage />);
    await screen.findByTestId('b-bot-switch-push');
    expect(screen.queryByTestId('b-bot-switch-email')).not.toBeInTheDocument();
  });

  it('switches its cards by email on, under On my phone too', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    mockCaps = { bots: true, email: true };
    bots.change.mockResolvedValue({ ...active, email: true });
    wrap(<BotPage />);
    const email = await screen.findByTestId('b-bot-switch-email');
    expect(email).not.toBeChecked();
    expect(screen.getByText('By email too')).toBeInTheDocument();
    // Under the phone's switch, in Write to me.
    const phone = screen.getByTestId('b-bot-switch-push');
    expect(phone.compareDocumentPosition(email) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(email);
    await waitFor(() => expect(bots.change).toHaveBeenCalledWith('p1', 'b1', { email: true }));
    await waitFor(() => expect(screen.getByTestId('b-bot-switch-email')).toBeChecked());
  });

  it('labels schedules and alerts, and says when they run on hover', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    const now = new Date().toISOString();
    bots.schedules.mockResolvedValue([
      { id: 's1', bot_id: 'b1', title: 'Weekly on-time rate', question: 'q', every: 'every Monday at 08:30 (UTC)', enabled: true, next_run_at: '2026-12-14T08:30:00Z', last_run_at: now, last_status: 'answered', created_at: '' },
      { id: 's2', bot_id: 'b1', title: 'Late rate into Rio', question: 'q', only_if: 'it is above 15%', every: 'every day at 09:00 (UTC)', enabled: true, last_run_at: now, last_status: 'failed: Ask answered 502', created_at: '' },
    ]);
    wrap(<BotPage />);
    await screen.findByTestId('b-bot-run-s1');
    const [weekly, late] = screen.getAllByTestId('b-bot-schedule');
    expect(weekly).toHaveAttribute('data-kind', 'schedule');
    expect(within(weekly).getByText('Schedule')).toBeInTheDocument();
    expect(within(late).getByText('Alert')).toBeInTheDocument();
    expect(within(late).getByText('Only if it is above 15%')).toBeInTheDocument();
    // One action, the same for both; next and last run only on hover.
    // An icon, just left of its switch.
    expect(screen.getByTestId('b-bot-run-s1')).toHaveAccessibleName('Run now');
    expect(screen.getByTestId('b-bot-run-s2')).toHaveAccessibleName('Run now');
    expect(screen.getByTestId('b-bot-run-s1')).toHaveTextContent('');
    expect(screen.getByTestId('b-bot-run-s1').nextElementSibling).toBe(screen.getByTestId('b-bot-enabled-s1'));
    expect(within(weekly).getByText(/^Next run/)).not.toBeVisible();
    expect(within(weekly).getByText(/^Last run/)).not.toBeVisible();
    const hint = screen.getByTestId('b-bot-schedule-hint-s1');
    expect(hint).not.toBeVisible();
    await userEvent.hover(within(weekly).getByText('Weekly on-time rate'));
    expect(hint).toBeVisible();
    expect(hint).toHaveTextContent(/Next run: .*Last run .*: sent/);
    await userEvent.unhover(within(weekly).getByText('Weekly on-time rate'));
    expect(hint).not.toBeVisible();
    // A failed last run is the one thing said without hovering.
    expect(screen.getByTestId('b-bot-schedule-failed-s2')).toHaveTextContent('Last run failed');
    expect(screen.queryByTestId('b-bot-schedule-failed-s1')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-bot-schedule-hint-s2')).toHaveTextContent('failed: Ask answered 502');
  });

  it('pauses and resumes a schedule with its switch', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    const weekly = { id: 's1', bot_id: 'b1', title: 'Weekly on-time rate', question: 'q', every: 'every Monday at 08:30 (UTC)', enabled: true, created_at: '' };
    bots.schedules.mockResolvedValue([weekly, { ...weekly, id: 's3', title: 'Monthly sellers', enabled: false }]);
    bots.setScheduleEnabled.mockImplementation(async (_p: string, _b: string, id: string, enabled: boolean) => ({ ...weekly, id, enabled }));
    wrap(<BotPage />);
    const paused = await screen.findByTestId('b-bot-enabled-s3');
    expect(paused).toHaveAttribute('role', 'switch');
    expect(paused).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('b-bot-schedule-hint-s3')).toHaveTextContent('Paused: it runs only when you press Run now.');
    expect(screen.getByTestId('b-bot-enabled-s1')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByTestId('b-bot-enabled-s1'));
    await waitFor(() => expect(bots.setScheduleEnabled).toHaveBeenCalledWith('p1', 'b1', 's1', false));
    await waitFor(() => expect(screen.getByTestId('b-bot-enabled-s1')).toHaveAttribute('aria-checked', 'false'));
    await userEvent.click(paused);
    await waitFor(() => expect(bots.setScheduleEnabled).toHaveBeenCalledWith('p1', 'b1', 's3', true));
    await waitFor(() => expect(screen.getByTestId('b-bot-enabled-s3')).toHaveAttribute('aria-checked', 'true'));
  });

  it('runs one now, follows it, and shows the new card when it is done', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    jest.useFakeTimers({ advanceTimers: true });
    try {
      const weekly = { id: 's1', bot_id: 'b1', title: 'Weekly on-time rate', question: 'q', every: 'every Monday at 08:30 (UTC)', enabled: true, created_at: '' };
      bots.schedules.mockResolvedValue([weekly]);
      bots.runSchedule.mockResolvedValue({ ...weekly, run_requested_at: new Date().toISOString() });
      wrap(<BotPage />);
      const run = await screen.findByTestId('b-bot-run-s1');
      expect(run).toHaveAccessibleName('Run now');
      await act(async () => {
        run.click();
      });
      expect(bots.runSchedule).toHaveBeenCalledWith('p1', 'b1', 's1');
      await waitFor(() => expect(screen.getByTestId('b-bot-run-s1')).toBeDisabled());
      expect(screen.getByTestId('b-bot-run-s1')).toHaveAccessibleName('Running…');

      // The next read finds it answered: the cards and the bot are read
      // again for what it wrote, and its tooltip says how it went.
      bots.schedules.mockResolvedValue([{ ...weekly, last_status: 'answered', last_run_at: new Date().toISOString() }]);
      bots.updates.mockResolvedValue([card('u1'), card('u2', { kind: 'schedule', title: 'Weekly on-time rate' })]);
      await act(async () => {
        jest.advanceTimersByTime(3100);
      });
      await waitFor(() => expect(screen.getByTestId('b-bot-run-s1')).toBeEnabled());
      expect(screen.getByTestId('b-bot-schedule-hint-s1')).toHaveTextContent(/Last run .*: sent$/);
      // The bot is read again for what it wrote; Updates shows the card
      // when the reader goes there.
      await waitFor(() => expect(bots.open).toHaveBeenCalledTimes(2));
    } finally {
      jest.useRealTimers();
    }
  });

  it('deletes a schedule or an alert only once asked', async () => {
    mockTab = 'settings'; // Schedules, notes and delivery are under Bot settings.
    bots.deleteSchedule.mockResolvedValue(undefined);
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-unschedule-s2'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Delete this alert?');
    expect(dialog).toHaveTextContent('“Late rate into Rio” stops for good. To stop it for now, switch it off instead.');
    // Cancel has the focus: Enter does not delete by accident.
    expect(screen.getByTestId('b-confirm-cancel')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(bots.deleteSchedule).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('b-bot-unschedule-s1'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Delete this schedule?');
    await userEvent.click(screen.getByTestId('b-confirm-ok'));
    await waitFor(() => expect(bots.deleteSchedule).toHaveBeenCalledWith('p1', 'b1', 's1'));
    expect(bots.deleteSchedule).toHaveBeenCalledTimes(1);
  });

  it('has About, Updates, Chat and Bot settings as tabs, and opens About from its name or avatar', async () => {
    wrap(<BotPage />);
    await screen.findByTestId('b-bot-name-about');
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['About', 'Updates', 'Chat', 'Bot settings']);
    await userEvent.click(screen.getByTestId('b-bot-name-about'));
    expect(replace).toHaveBeenLastCalledWith('/b/bots/b1?p=p1&tab=about');
    replace.mockClear();
    await userEvent.click(screen.getByTestId('b-bot-avatar-about'));
    expect(replace).toHaveBeenLastCalledWith('/b/bots/b1?p=p1&tab=about');
  });

  it('shows About as its tab, and the tabs lead back', async () => {
    mockTab = 'about';
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-bot-about')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.textContent)).toEqual(['About']);
    await userEvent.click(screen.getByTestId('b-bot-tab-updates'));
    expect(replace).toHaveBeenLastCalledWith('/b/bots/b1?p=p1');
  });

  it('talks in its Chat tab', async () => {
    mockTab = 'chat';
    bots.open.mockResolvedValue({ ...active, pages: ['pg0', 'pg1'] });
    wrap(<BotPage />);
    expect(await screen.findByPlaceholderText('Message Rio Watch…')).toBeInTheDocument();
    // The screen has the bot's heading: no second one, nor this page's count.
    expect(screen.queryByTestId('b-chat-header')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-chat-transcript')).toContainElement(screen.getByTestId('b-bot-show-earlier'));
    expect(getAskSession).toHaveBeenCalledWith('p1', 'pg1');
  });

  it('edits its brief, asks again, and is deleted from About', async () => {
    mockTab = 'about';
    bots.reshape.mockResolvedValue({ ...active, interview: [{ role: 'bot', text: 'What should change about what I do for you?', at: '' }], draft: brief });
    bots.remove.mockResolvedValue(undefined);
    wrap(<BotPage />);
    const style = await screen.findByTestId('b-bot-brief-edit-style');
    // Every part of the brief says what it is for.
    for (const key of ['purpose', 'watches', 'writes_when', 'cant_do', 'style']) {
      expect(screen.getByTestId(`b-bot-brief-hint-${key}`).textContent?.length).toBeGreaterThan(20);
    }
    expect(screen.getByLabelText('What it can’t answer')).toHaveValue(brief.cant_do);
    expect(screen.getByTestId('b-bot-brief-hint-cant_do')).toHaveTextContent(/does not hold/);
    await userEvent.clear(style);
    await userEvent.type(style, 'One line');
    await userEvent.click(screen.getByTestId('b-bot-about-save'));
    await waitFor(() => expect(bots.change).toHaveBeenCalledWith('p1', 'b1', { brief: expect.objectContaining({ style: 'One line', purpose: brief.purpose }) }));

    await userEvent.click(screen.getByTestId('b-bot-delete'));
    await userEvent.click(screen.getByTestId('b-bot-delete-confirm'));
    await waitFor(() => expect(bots.remove).toHaveBeenCalledWith('p1', 'b1'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/b/bots'));
  });

  it('opens the interview again when asked to', async () => {
    mockTab = 'about';
    bots.reshape.mockResolvedValue({ ...active, interview: [{ role: 'bot', text: 'What should change about what I do for you?', at: '' }], draft: brief });
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-reshape'));
    expect(await screen.findByText('What should change about what I do for you?')).toBeInTheDocument();
    expect(screen.getByTestId('b-bot-interview-cancel')).toBeInTheDocument();
  });

  it('says so when the bot is not there', async () => {
    bots.open.mockRejectedValue(new Error('no such bot'));
    wrap(<BotPage />);
    expect(await screen.findByTestId('b-bot-missing')).toBeInTheDocument();
  });
});

describe('a schedule’s last run, in words', () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const sched = (extra: Partial<BotSchedule>): BotSchedule => ({ id: 's', bot_id: 'b1', title: 't', question: 'q', every: 'every day', enabled: true, created_at: '', ...extra });

  it('says nothing before the first run, and the tooltip says it has not run', () => {
    expect(lastRunWords(sched({}), now)).toBe('');
    expect(scheduleHint(sched({}), now)).toEqual(['Next run: not set', 'Not run yet.']);
    expect(scheduleHint(sched({ only_if: 'x', enabled: false }), now)).toEqual(['Paused: it runs only when you press Run now.', 'Not checked yet.']);
  });
  it('follows a run while it is waiting or running, and gives up on one that never finished', () => {
    expect(lastRunWords(sched({ run_requested_at: at(0) }), now)).toBe('Starting…');
    expect(lastRunWords(sched({ last_status: 'running', last_run_at: at(1) }), now)).toBe('Running…');
    expect(isBusy(sched({ last_status: 'started', last_run_at: at(1) }), now)).toBe(true);
    expect(isBusy(sched({ last_status: 'running', last_run_at: at(60) }), now)).toBe(false);
    expect(lastRunWords(sched({ last_status: 'running', last_run_at: at(60) }), now)).toMatch(/: it did not finish$/);
    expect(isBusy(sched({ run_requested_at: at(60) }), now)).toBe(false);
  });
  it('tells an alert that held from one that did not, and says why one failed', () => {
    expect(lastRunWords(sched({ only_if: 'x', last_status: 'alerted', last_run_at: at(5) }), now)).toMatch(/^Last checked .*: it held, so it was sent$/);
    expect(lastRunWords(sched({ only_if: 'x', last_status: 'checked: not met', last_run_at: at(5) }), now)).toMatch(/: it did not hold, so nothing was sent$/);
    expect(lastRunWords(sched({ last_status: 'failed: Ask answered 502', last_run_at: at(5) }), now)).toMatch(/^Last run .*: failed: Ask answered 502$/);
  });
});

describe('the overview', () => {
  it('has no bot by default, and offers to make the first', async () => {
    bots.list.mockResolvedValue({ bots: [], max: 5, has_profile: false });
    bots.projectUpdates.mockResolvedValue([]);
    wrap(<BotsPage />);
    expect(await screen.findByTestId('b-bots-empty')).toBeInTheDocument();
    expect(screen.getByTestId('b-bots-create-first')).toHaveAttribute('href', '/b/bots/new');
  });

  it('shows a tile per bot and the latest cards from all of them', async () => {
    wrap(<BotsPage />);
    expect(await screen.findByTestId('b-bots-tile-b1')).toHaveTextContent('Rio Watch');
    const latest = screen.getByTestId('b-bots-latest');
    expect(within(latest).getByText('Late rate into Rio hit 16.8%')).toBeInTheDocument();
    expect(within(latest).getByTestId('b-bot-update-open')).toHaveTextContent('Rio Watch');
    expect(screen.getByTestId('b-bots-create')).toBeInTheDocument();
  });

  it('says so when the deployment does not offer bots, and asks the server nothing', async () => {
    mockCaps = {};
    wrap(<BotsPage />);
    expect(await screen.findByTestId('b-bots-unavailable')).toBeInTheDocument();
    expect(bots.list).not.toHaveBeenCalled();
  });
});

describe('the sidebar', () => {
  it('lists the bots with their unread counts and offers a new one', async () => {
    wrap(<BusinessNav pathname="/b/bots/b1" />);
    const section = await screen.findByTestId('b-nav-bots');
    const link = within(section).getByTestId('b-nav-bot-b1');
    expect(link).toHaveTextContent('Rio Watch');
    await waitFor(() => expect(link).toHaveTextContent('2'));
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(within(section).getByTestId('b-nav-bots-new')).toHaveAttribute('href', '/b/bots/new');
  });

  it('comes after Home, Chat, Findings and Lists (Can, 21 Dec)', async () => {
    wrap(<BusinessNav pathname="/b" />);
    const section = await screen.findByTestId('b-nav-bots');
    const nav = screen.getByTestId('b-nav');
    expect(Array.from(nav.children).map((c) => c.getAttribute('data-testid'))).toEqual([
      'b-nav-home',
      'b-nav-assistant',
      'b-nav-findings',
      'b-nav-lists',
      'b-nav-bots',
    ]);
    expect(nav.lastElementChild).toBe(section);
  });

  it('offers no new bot at the limit', async () => {
    bots.list.mockResolvedValue({ bots: [active], max: 1, has_profile: true });
    wrap(<BusinessNav pathname="/b" />);
    await screen.findByTestId('b-nav-bot-b1');
    expect(screen.queryByTestId('b-nav-bots-new')).not.toBeInTheDocument();
  });

  it('is absent, and nothing is polled, when the deployment does not offer bots', async () => {
    mockCaps = {};
    wrap(<BusinessNav pathname="/b" />);
    await act(async () => {});
    expect(screen.queryByTestId('b-nav-bots')).not.toBeInTheDocument();
    expect(bots.list).not.toHaveBeenCalled();
    expect(bots.unread).not.toHaveBeenCalled();
  });
});
