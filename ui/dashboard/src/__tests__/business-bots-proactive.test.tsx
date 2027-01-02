/**
 * @jest-environment jsdom
 */

/**
 * Proactive actions in the business view (#555): a bot offering to keep
 * answering what was just asked in Ask, a suggestion card in a bot's
 * Updates, and one-time schedules in its list.
 */

import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import BusinessChat from '@/components/business/chat/BusinessChat';
import BotPage from '@/app/b/bots/[botId]/page';
import BotsPage from '@/app/b/bots/page';
import { offerLines, whenPhrase } from '@/components/business/bots/AskAction';
import { requestOf, timingOf } from '@/components/business/bots/OfferDialog';
import { doneWords, scheduleHint } from '@/components/business/bots/BotSidePanel';
import { botsApi, type Bot, type BotSchedule } from '@/lib/bots-api';
import { askAssistApi, type AssistAction } from '@/lib/ask-assist-api';

const push = jest.fn();
const replace = jest.fn();
let mockQuery = '';
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => '/b/bots/b1',
  useParams: () => ({ botId: 'b1' }),
  useSearchParams: () => new URLSearchParams(mockQuery),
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
    threads: [],
    insights: { findings: [] },
    recommendations: { findings: [] },
  }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: true, loading: false }),
}));
jest.mock('next/dynamic', () => () => function Chart() {
  return <div data-testid="chart" />;
});
jest.mock('@/lib/role', () => ({ useRole: () => ({ isMember: true, isAdmin: false }) }));
jest.mock('@/components/projects/ProposalCard', () => () => null);
jest.mock('@/components/projects/StepsPanel', () => () => null);
jest.mock('@/components/common/UIComponents', () => ({ SeverityBadge: () => null }));
jest.mock('@/components/business/findings/SuggestedQuestions', () => () => null);

const getAskSession = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    askInsights: jest.fn(),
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
jest.mock('@/lib/ask-assist-api', () => {
  const actual = jest.requireActual('@/lib/ask-assist-api');
  return {
    ...actual,
    askAssistApi: {
      bank: jest.fn(),
      suggest: jest.fn(),
      complete: jest.fn(),
      dismissAction: jest.fn(),
    },
  };
});
jest.mock('@/lib/bots-api', () => ({
  botsApi: {
    team: jest.fn(),
    nav: jest.fn(),
    setNav: jest.fn(),
    feed: jest.fn(),
    openTeam: jest.fn(),
    changeTeam: jest.fn(),
    unread: jest.fn(),
    list: jest.fn(),
    projectUpdates: jest.fn(),
    open: jest.fn(),
    change: jest.fn(),
    updates: jest.fn(),
    markRead: jest.fn(),
    feedback: jest.fn(),
    notes: jest.fn(),
    schedules: jest.fn(),
    setScheduleEnabled: jest.fn(),
    runSchedule: jest.fn(),
    deleteSchedule: jest.fn(),
    addSchedule: jest.fn(),
    createSeeded: jest.fn(),
    acceptSuggestion: jest.fn(),
    dismissSuggestion: jest.fn(),
  },
}));
const bots = botsApi as unknown as Record<string, jest.Mock>;
const assist = askAssistApi as unknown as Record<string, jest.Mock>;

const brief = { purpose: 'Watches deliveries into Rio.', watches: '', writes_when: '', cant_do: '', style: '', after_run: true };
const rio: Bot = {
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
  unread: 0,
  last_used_at: '',
  created_at: '',
};
const sellers: Bot = { ...rio, id: 'b2', name: 'Seller Watch' };
const drafting: Bot = { ...rio, id: 'b3', name: 'Half made', status: 'draft' };

const weekly: AssistAction = {
  kind: 'schedule',
  title: 'Weekly on-time rate into Rio',
  question: "What was last week's on-time rate into Rio de Janeiro?",
  every: 'week',
  time: '09:00',
  weekdays: ['mon'],
  timezone: 'Europe/Istanbul',
  when: 'every Monday at 09:00 (Europe/Istanbul)',
  bot_id: 'b1',
  bot_name: 'Rio Watch',
  why: 'You check this every week.',
};
const closeAlert: AssistAction = {
  kind: 'alert',
  title: 'Late rate after the close',
  question: 'How many orders into Rio were delivered late last week?',
  only_if: 'the late rate is above 15%',
  at: '2026-12-11T18:00',
  timezone: 'Europe/Istanbul',
  when: 'Once · Fri 11 Dec, 18:00 (Europe/Istanbul)',
  new_bot: { name: 'Close Watch' },
  why: 'You asked to look again after the close.',
};

const askPage = {
  id: 's1',
  project_id: 'p1',
  title: 'On-time rate',
  surface: 'ask',
  message_count: 1,
  created_at: '2026-12-09T00:00:00Z',
  updated_at: '2026-12-09T00:00:00Z',
  messages: [
    { question: 'What was the on-time rate into Rio last week?', answer: 'It was 84%.', sources: [], model: 'm', created_at: '2026-12-09T09:00:00Z' },
  ],
};

beforeEach(() => {
  mockQuery = '';
  jest.clearAllMocks();
  window.localStorage.clear();
  getAskSession.mockResolvedValue(askPage);
  assist.bank.mockResolvedValue({ yours: [], suggested: [], terms: [] });
  assist.complete.mockResolvedValue({ completions: [] });
  assist.suggest.mockResolvedValue({ questions: ['And São Paulo?'], action: weekly });
  assist.dismissAction.mockResolvedValue(true);
  bots.list.mockResolvedValue({ bots: [rio, sellers, drafting], max: 5, has_profile: true });
  bots.team.mockResolvedValue({ team: [], can_manage: false });
  bots.nav.mockResolvedValue({ order: [], pinned: [], sections: [], show_all: false });
  bots.unread.mockResolvedValue({ bots: {}, projects: {}, total: 0 });
  bots.open.mockResolvedValue(rio);
  bots.markRead.mockResolvedValue(undefined);
  bots.notes.mockResolvedValue([]);
  bots.schedules.mockResolvedValue([]);
  bots.updates.mockResolvedValue([]);
  bots.projectUpdates.mockResolvedValue([]);
});

const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
const askChat = (surface: 'ask' | 'bot' = 'ask') =>
  wrap(<BusinessChat projectId="p1" sessionId="s1" fresh={false} surface={surface} />);

describe('an action under an answer in Ask', () => {
  it('reads as a sentence for a bot, an alert and a new bot', () => {
    expect(whenPhrase('every Monday at 09:00 (Europe/Istanbul)')).toBe('every Monday at 09:00');
    expect(whenPhrase('Once · Fri 11 Dec, 18:00 (Europe/Istanbul)')).toBe('on Fri 11 Dec at 18:00');
    expect(offerLines(weekly)).toEqual({ main: 'Rio Watch can send you this every Monday at 09:00', sub: 'You check this every week.' });
    expect(offerLines({ ...weekly, kind: 'alert', only_if: 'the late rate goes above 15%' }).main).toBe('Tell me when the late rate goes above 15%');
    expect(offerLines({ ...weekly, bot_id: undefined, bot_name: undefined, new_bot: { name: 'Close Watch' } }).main).toBe('A new bot, Close Watch, could watch this');
    expect(offerLines(closeAlert).main).toBe('A new bot, Close Watch, could tell you when the late rate is above 15%');
  });

  it('offers it under Ask next, and adds it to the bot as confirmed', async () => {
    bots.addSchedule.mockResolvedValue({ id: 'sc1' });
    askChat();
    const chip = await screen.findByTestId('b-ask-action');
    await waitFor(() => expect(assist.suggest).toHaveBeenCalledWith('p1', 's1', expect.anything()));
    expect(screen.getByTestId('ask-assist-suggestions')).toBeInTheDocument();
    expect(within(chip).getByTestId('b-ask-action-text')).toHaveTextContent('Rio Watch can send you this every Monday at 09:00');
    expect(within(chip).getByTestId('b-ask-action-why')).toHaveTextContent('You check this every week.');

    await userEvent.click(screen.getByTestId('b-ask-action-open'));
    const dialog = screen.getByRole('dialog');
    // Everything prefilled from the offer; the person's started bots to choose from.
    await waitFor(() => expect(within(screen.getByTestId('b-offer-bot')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Rio Watch', 'Seller Watch']));
    expect(screen.getByTestId('b-offer-bot')).toHaveValue('b1');
    expect(screen.getByTestId('b-offer-title')).toHaveValue('Weekly on-time rate into Rio');
    expect(screen.getByTestId('b-offer-question')).toHaveValue("What was last week's on-time rate into Rio de Janeiro?");
    expect(screen.getByTestId('b-offer-repeat')).toHaveValue('week');
    expect(screen.getByTestId('b-offer-time')).toHaveValue('09:00');
    expect(screen.getByTestId('b-offer-weekday-mon')).toHaveAttribute('aria-pressed', 'true');
    expect(dialog).toHaveTextContent('Times are in Europe/Istanbul.');

    // Edited: Thursdays too, at 08:30.
    await userEvent.click(screen.getByTestId('b-offer-weekday-thu'));
    fireEvent.change(screen.getByTestId('b-offer-time'), { target: { value: '08:30' } });
    await userEvent.click(screen.getByTestId('b-offer-ok'));
    await waitFor(() =>
      expect(bots.addSchedule).toHaveBeenCalledWith('p1', 'b1', {
        title: 'Weekly on-time rate into Rio',
        question: "What was last week's on-time rate into Rio de Janeiro?",
        timezone: 'Europe/Istanbul',
        every: 'week',
        time: '08:30',
        weekdays: ['mon', 'thu'],
      }),
    );
    expect(await screen.findByTestId('b-ask-action-added')).toHaveTextContent('Added to Rio Watch');
    expect(screen.getByTestId('b-ask-action-bot')).toHaveAttribute('href', '/b/bots/b1?p=p1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows why it could not be added in the dialog', async () => {
    bots.addSchedule.mockRejectedValue(new Error('this bot already has 10 scheduled questions and alerts; delete one first'));
    askChat();
    await userEvent.click(await screen.findByTestId('b-ask-action-open'));
    await userEvent.click(screen.getByTestId('b-offer-ok'));
    expect(await screen.findByTestId('b-offer-error')).toHaveTextContent('already has 10 scheduled questions');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('b-ask-action-added')).not.toBeInTheDocument();
  });

  it('makes a new bot from it, seeded with the conversation, and opens the bot', async () => {
    assist.suggest.mockResolvedValue({ questions: [], action: closeAlert });
    bots.createSeeded.mockResolvedValue({ ...rio, id: 'b9', status: 'draft' });
    askChat();
    const chip = await screen.findByTestId('b-ask-action');
    expect(chip).toHaveTextContent('A new bot, Close Watch, could tell you when the late rate is above 15%');
    await userEvent.click(screen.getByTestId('b-ask-action-open'));
    expect(screen.getByTestId('b-offer-bot')).toHaveValue('__new');
    expect(screen.getByTestId('b-offer-repeat')).toHaveValue('once');
    expect(screen.getByTestId('b-offer-date')).toHaveValue('2026-12-11');
    expect(screen.getByTestId('b-offer-time')).toHaveValue('18:00');
    expect(screen.getByTestId('b-offer-only-if')).toHaveValue('the late rate is above 15%');
    await userEvent.clear(screen.getByTestId('b-offer-name'));
    await userEvent.type(screen.getByTestId('b-offer-name'), 'Rio Close');
    expect(screen.getByRole('option', { name: 'New bot: Rio Close' })).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('b-offer-ok'));
    await waitFor(() =>
      expect(bots.createSeeded).toHaveBeenCalledWith('p1', {
        title: 'Late rate after the close',
        question: 'How many orders into Rio were delivered late last week?',
        only_if: 'the late rate is above 15%',
        timezone: 'Europe/Istanbul',
        at: '2026-12-11T18:00',
        name: 'Rio Close',
        session_id: 's1',
      }),
    );
    expect(bots.addSchedule).not.toHaveBeenCalled();
    await waitFor(() => expect(push).toHaveBeenCalledWith('/b/bots/b9?p=p1'));
  });

  it('can go to one of the person’s bots instead of a new one, on another timing', async () => {
    assist.suggest.mockResolvedValue({ questions: [], action: closeAlert });
    bots.addSchedule.mockResolvedValue({ id: 'sc1' });
    askChat();
    await userEvent.click(await screen.findByTestId('b-ask-action-open'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Seller Watch' })).toBeInTheDocument());
    await userEvent.selectOptions(screen.getByTestId('b-offer-bot'), 'b2');
    expect(screen.queryByTestId('b-offer-name')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('b-offer-repeat'), 'month');
    fireEvent.change(screen.getByTestId('b-offer-day'), { target: { value: '15' } });
    await userEvent.click(screen.getByTestId('b-offer-ok'));
    await waitFor(() =>
      expect(bots.addSchedule).toHaveBeenCalledWith('p1', 'b2', expect.objectContaining({ every: 'month', day_of_month: 15, time: '18:00', only_if: 'the late rate is above 15%' })),
    );
    expect(await screen.findByTestId('b-ask-action-added')).toHaveTextContent('Added to Seller Watch');
  });

  it('"Not now" puts it away and says so to the server', async () => {
    askChat();
    await userEvent.click(await screen.findByTestId('b-ask-action-dismiss'));
    expect(screen.queryByTestId('b-ask-action')).not.toBeInTheDocument();
    expect(assist.dismissAction).toHaveBeenCalledWith('p1', weekly.question, 's1');
  });

  it('is a modal: the first field has the focus, Tab stays inside, Escape leaves', async () => {
    askChat();
    const opener = await screen.findByTestId('b-ask-action-open');
    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName('Schedule this question');
    expect(screen.getByTestId('b-offer-bot')).toHaveFocus();
    screen.getByTestId('b-offer-ok').focus();
    await userEvent.tab();
    expect(screen.getByTestId('b-offer-bot')).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(screen.getByTestId('b-offer-ok')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(bots.addSchedule).not.toHaveBeenCalled();
  });

  it('is not offered in a bot’s own chat', async () => {
    getAskSession.mockResolvedValue({ ...askPage, surface: 'bot' });
    askChat('bot');
    await screen.findByText('It was 84%.');
    await waitFor(() => expect(assist.suggest).toHaveBeenCalled());
    expect(screen.queryByTestId('b-ask-action')).not.toBeInTheDocument();
  });

  it('turns the timing editor into a schedule request', () => {
    const t = timingOf({ title: '', question: '', every: 'hours', hours: 6 });
    expect(t.repeat).toBe('hours');
    expect(requestOf({ title: ' T ', question: ' Q ', only_if: ' ' }, t)).toEqual({ title: 'T', question: 'Q', every: 'hours', hours: 6 });
    expect(requestOf({ title: 'T', question: 'Q' }, { ...t, repeat: 'day', time: '07:15' })).toEqual({ title: 'T', question: 'Q', every: 'day', time: '07:15' });
    const once = timingOf({ title: '', question: '', at: '2026-12-12T09:00', timezone: 'UTC' });
    expect(once).toMatchObject({ repeat: 'once', date: '2026-12-12', time: '09:00' });
  });
});

const suggestionCard = (extra: object = {}) => ({
  id: 'u2',
  bot_id: 'b1',
  project_id: 'p1',
  kind: 'suggestion',
  title: 'The on-time rate into Rio, again',
  body: "You've asked about the on-time rate into Rio 3 times this month. Want it every Monday at 9?",
  every: 'every Monday at 09:00 (Europe/Istanbul)',
  page_id: 'pg1',
  created_at: '2026-12-09T09:00:00Z',
  offer: { ...weekly, bot_id: undefined, bot_name: undefined, why: undefined },
  ...extra,
});

describe('a suggestion card in Updates', () => {
  it('shows what it offers, with Set it up and Not now and no Reply or Not useful', async () => {
    bots.updates.mockResolvedValue([suggestionCard()]);
    wrap(<BotPage />);
    const card = await screen.findByTestId('b-bot-update-u2');
    expect(card).toHaveAttribute('data-kind', 'suggestion');
    expect(card).toHaveTextContent('Suggestion · every Monday at 09:00 (Europe/Istanbul)');
    expect(card).toHaveTextContent('The on-time rate into Rio, again');
    expect(card).toHaveTextContent('3 times this month');
    expect(within(card).getByTestId('b-bot-suggestion-accept')).toHaveTextContent('Set it up');
    expect(within(card).getByTestId('b-bot-suggestion-dismiss')).toHaveTextContent('Not now');
    expect(within(card).queryByTestId('b-bot-update-reply')).not.toBeInTheDocument();
    expect(within(card).queryByTestId('b-bot-update-not-useful')).not.toBeInTheDocument();
  });

  it('sets it up as confirmed, for its own bot, and then says so', async () => {
    bots.updates.mockResolvedValue([suggestionCard()]);
    bots.acceptSuggestion.mockResolvedValue({
      schedule: { id: 'sc1', every: 'every Monday, Wednesday at 09:00 (Europe/Istanbul)' },
      card: suggestionCard({ used_at: '2026-12-09T10:00:00Z', outcome: 'accepted', schedule_id: 'sc1' }),
    });
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-suggestion-accept'));
    expect(screen.getByTestId('b-offer-bot-fixed')).toHaveTextContent('Rio Watch');
    expect(screen.queryByTestId('b-offer-bot')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-offer-question')).toHaveValue("What was last week's on-time rate into Rio de Janeiro?");
    await userEvent.click(screen.getByTestId('b-offer-weekday-wed'));
    const before = bots.schedules.mock.calls.length;
    await userEvent.click(screen.getByTestId('b-offer-ok'));
    await waitFor(() =>
      expect(bots.acceptSuggestion).toHaveBeenCalledWith('p1', 'b1', 'u2', expect.objectContaining({ every: 'week', weekdays: ['mon', 'wed'], time: '09:00' })),
    );
    expect(await screen.findByTestId('b-bot-suggestion-outcome')).toHaveTextContent('Set up · every Monday, Wednesday at 09:00');
    expect(screen.queryByTestId('b-bot-suggestion-accept')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-bot-suggestion-dismiss')).not.toBeInTheDocument();
    // The new schedule is under Bot settings, read when that tab opens.
    expect(bots.schedules.mock.calls.length).toBe(before);
  });

  it('"Not now" puts it off', async () => {
    bots.updates.mockResolvedValue([suggestionCard()]);
    bots.dismissSuggestion.mockResolvedValue(suggestionCard({ used_at: '2026-12-09T10:00:00Z', outcome: 'dismissed' }));
    wrap(<BotPage />);
    await userEvent.click(await screen.findByTestId('b-bot-suggestion-dismiss'));
    await waitFor(() => expect(bots.dismissSuggestion).toHaveBeenCalledWith('p1', 'b1', 'u2'));
    expect(await screen.findByTestId('b-bot-suggestion-outcome')).toHaveTextContent('Not now');
    expect(screen.queryByTestId('b-bot-suggestion-accept')).not.toBeInTheDocument();
  });

  it('shows how an answered one was answered, with no buttons', async () => {
    bots.updates.mockResolvedValue([
      suggestionCard({ used_at: '2026-12-09T10:00:00Z', outcome: 'accepted', schedule_id: 'sc1' }),
      suggestionCard({ id: 'u3', used_at: '2026-12-09T10:00:00Z', outcome: 'dismissed' }),
    ]);
    wrap(<BotPage />);
    const accepted = await screen.findByTestId('b-bot-update-u2');
    expect(within(accepted).getByTestId('b-bot-suggestion-outcome')).toHaveTextContent('Set up · every Monday at 09:00');
    expect(within(screen.getByTestId('b-bot-update-u3')).getByTestId('b-bot-suggestion-outcome')).toHaveTextContent('Not now');
    expect(screen.queryByTestId('b-bot-suggestion-accept')).not.toBeInTheDocument();
  });

  it('can be answered from the overview too', async () => {
    bots.projectUpdates.mockResolvedValue([suggestionCard()]);
    bots.dismissSuggestion.mockResolvedValue(suggestionCard({ used_at: '2026-12-09T10:00:00Z', outcome: 'dismissed' }));
    wrap(<BotsPage />);
    await userEvent.click(await screen.findByTestId('b-bot-suggestion-dismiss'));
    await waitFor(() => expect(bots.dismissSuggestion).toHaveBeenCalledWith('p1', 'b1', 'u2'));
  });
});

const once = (extra: Partial<BotSchedule>): BotSchedule => ({
  id: 's3',
  bot_id: 'b1',
  title: "After Friday's close",
  question: 'q',
  only_if: 'more than 10% were late',
  every: 'Once · Fri 11 Dec, 18:00 (Europe/Istanbul)',
  enabled: true,
  once_at: '2026-12-11T15:00:00Z',
  created_at: '',
  ...extra,
});

describe('one-time schedules', () => {
  it('shows a done one as done, with when it ran, Run now and delete, and no switch', async () => {
    bots.schedules.mockResolvedValue([
      once({ done: true, done_at: '2026-12-11T15:00:04Z', last_run_at: '2026-12-11T15:00:04Z', last_status: 'checked: not met' }),
      once({ id: 's4', title: 'Remind me Monday', only_if: undefined, every: 'Once · Mon 14 Dec, 09:00 (Europe/Istanbul)', next_run_at: '2026-12-14T06:00:00Z' }),
    ]);
    mockQuery = 'tab=settings';
    wrap(<BotPage />);
    await screen.findByTestId('b-bot-run-s3');
    const [done, pending] = screen.getAllByTestId('b-bot-schedule');
    expect(done).toHaveAttribute('data-done', 'true');
    expect(done).toHaveTextContent('Once · Fri 11 Dec, 18:00 (Europe/Istanbul)');
    expect(screen.getByTestId('b-bot-schedule-done-s3')).toHaveTextContent(/^\s*Done · ran /);
    expect(screen.queryByTestId('b-bot-enabled-s3')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-bot-run-s3')).toBeInTheDocument();
    expect(screen.getByTestId('b-bot-unschedule-s3')).toBeInTheDocument();
    // One still to come has its switch as usual.
    expect(pending).not.toHaveAttribute('data-done');
    expect(pending).toHaveTextContent('Once · Mon 14 Dec, 09:00 (Europe/Istanbul)');
    expect(screen.getByTestId('b-bot-enabled-s4')).toBeInTheDocument();
    expect(screen.queryByTestId('b-bot-schedule-done-s4')).not.toBeInTheDocument();
  });

  it('says on hover that a done one does not run again, and when one still to come runs', () => {
    const now = Date.parse('2026-12-12T00:00:00Z');
    const done = once({ done: true, done_at: '2026-12-11T15:00:04Z', last_run_at: '2026-12-11T15:00:04Z', last_status: 'checked: not met' });
    expect(scheduleHint(done, now)[0]).toBe('Done: it ran once and does not run again. Run now still runs it.');
    expect(scheduleHint(done, now)[1]).toMatch(/it did not hold/);
    expect(doneWords(done)).toMatch(/^Done · ran /);
    expect(doneWords({ ...done, done_at: undefined, last_run_at: undefined })).toBe('Done');
    expect(scheduleHint(once({ next_run_at: '2026-12-14T06:00:00Z' }), now)[0]).toMatch(/^Runs once: /);
  });
});
