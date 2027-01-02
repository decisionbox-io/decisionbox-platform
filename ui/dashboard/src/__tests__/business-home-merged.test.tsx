/**
 * @jest-environment jsdom
 */
// Home is the Feed (Can, 21 to 23 Dec): one stream of cards the server keeps
// and orders (bots/feed) — the bots' messages, the reader's findings, the
// executive summary and questions to start a conversation. This screen draws
// a page at a time, skips a kind of card it does not know, and orders
// nothing itself. Without bots, Home is the overview.
import '@testing-library/jest-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BusinessFinding } from '@/lib/business/finding';
import type { FeedCard, FeedPage } from '@/lib/business/feed-api';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }) }));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: 'p1',
    project: { name: 'Acme' },
    insights: { findings: [{ id: 'i1', kind: 'insight', analysisArea: 'sales' }] },
    recommendations: { findings: [] },
  }),
}));
// The project's Team Bots: one per topic, so a finding names its bot.
jest.mock('@/components/business/bots/useBots', () => ({
  useTeamBots: () => ({ can_manage: false, team: [{ area_id: 'sales', name: 'Revenue Desk', color: 'teal', shape: 'round', available: true, working: false, mine: false, unread: 0 }] }),
}));
jest.mock('@/components/common/Markdown', () => function Markdown({ children }: { children: string }) {
  return <div>{children}</div>;
});
let mockBots = { enabled: true, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => mockBots }));
jest.mock('@/components/business/home/HomeOverview', () => ({
  __esModule: true,
  default: () => <div data-testid="overview" />,
}));
jest.mock('@/components/business/bots/UpdateCard', () => ({
  UpdateCard: ({ update, bot, openHref }: { update: { title: string }; bot?: { name: string }; openHref?: string }) => (
    <div data-testid="card" data-href={openHref}>
      {update.title} · {bot?.name}
    </div>
  ),
}));
jest.mock('@/components/business/home/FeedSummary', () => ({
  FeedSummaryCard: ({ summary }: { summary: { lead: { headline: string } } }) => <div data-testid="b-feed-summary">{summary.lead.headline}</div>,
}));
jest.mock('@/components/business/home/FeedQuestions', () => ({
  FeedQuestionsCard: ({ questions }: { questions: string[] }) => <div data-testid="b-feed-questions">{questions.join(' | ')}</div>,
}));
jest.mock('@/lib/bots-api', () => ({ botsApi: {} }));

// The finding page's own rating, as thumbs.
let mockMayRate = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: () => mockMayRate, resolved: true, hasRole: () => true }),
}));
const mockSubmit = jest.fn();
const mockWithdraw = jest.fn();
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    listFeedback: () => Promise.resolve([]),
    submitFeedback: (...a: unknown[]) => mockSubmit(...a),
    withdrawFeedback: (...a: unknown[]) => mockWithdraw(...a),
  },
}));

const message = (id: string, title: string): FeedCard => ({
  id, type: 'message', message: { update: { id, bot_id: 'b1', title } as never, bot: { name: 'Sales', color: 'teal' as never, shape: 'round' as never, kind: 'team' } },
});
const insight = (id: string, read = false): FeedCard => ({
  id: `c-${id}`, type: 'finding', finding: { kind: 'insight', insight: { id, discovery_id: 'd1', name: `Insight ${id}`, description: `The ${id} story.`, analysis_area: 'sales' } as never, read },
});
const rec = (id: string): FeedCard => ({
  id: `c-${id}`, type: 'finding', finding: { kind: 'recommendation', recommendation: { id, discovery_id: 'd1', title: `Rec ${id}`, description: '', related_insight_ids: ['i1'] } as never, read: false },
});

let mockPages: Record<string, FeedPage> = {};
const mockPage = jest.fn((_p: string, cursor?: string) => {
  const page = mockPages[cursor ?? ''];
  return page ? Promise.resolve(page) : Promise.reject(new Error('Could not load the feed (500)'));
});
jest.mock('@/lib/business/feed-api', () => ({ feedApi: { page: (...a: [string, string?]) => mockPage(...a) } }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Home = require('@/app/b/page').default;

const stream = () =>
  [...screen.getByTestId('b-feed').children]
    .map((el) => el.getAttribute('data-testid') ?? '')
    .filter((t) => t !== 'b-feed-more')
    .map((t) => (t === 'card' ? 'm' : t === 'b-feed-summary' ? 'S' : t === 'b-feed-questions' ? 'Q' : t.startsWith('b-feed-finding') ? 'f' : '?'));

beforeEach(() => {
  // Most of this file is the List view, the stream as it was; 'the Feed in
  // cards' takes the default.
  localStorage.setItem('dbx-b-view-feed', 'list');
  mockBots = { enabled: true, loading: false };
  mockMayRate = true;
  mockPage.mockClear();
  mockPages = {
    '': {
      items: [
        message('u1', 'Dips cost Bursa most'),
        insight('i1'),
        { id: 's', type: 'summary', summary: { discovery_id: 'd1', version: 1, generated_at: '', issue: {}, lead: { headline: 'One Bursa dip day cost ₺306K' } } },
        message('u2', 'Ankara held'),
        rec('r1'),
        { id: 'q', type: 'questions', questions: { questions: ['Which city lost most?', 'Why is Bursa ahead?'] } },
        { id: 'x', type: 'chart' } as unknown as FeedCard, // a kind this client does not know
      ],
      next_cursor: 'c1',
    },
    c1: { items: [insight('i2', true)] },
  };
});

describe('Home', () => {
  it('draws the server\'s cards in its order, and skips a kind it does not know', async () => {
    render(<Home />);
    await screen.findAllByTestId('card');
    expect(mockPage).toHaveBeenCalledWith('p1');
    expect(stream()).toEqual(['m', 'f', 'S', 'm', 'f', 'Q']);
    expect(screen.getByTestId('b-feed-summary')).toHaveTextContent('One Bursa dip day cost ₺306K');
    expect(screen.getByTestId('b-feed-questions')).toHaveTextContent('Which city lost most? | Why is Bursa ahead?');
    expect(screen.getAllByTestId('card')[0]).toHaveTextContent('Dips cost Bursa most · Sales');
  });

  it('has no date beside the Cards and List switch', async () => {
    // Eren, 25 Dec: each card says when; the header does not.
    render(<Home />);
    await screen.findAllByTestId('card');
    const header = screen.getByTestId('b-feed-title');
    expect(within(header).getByRole('radio', { name: 'List' })).toBeInTheDocument();
    expect(header).not.toHaveTextContent(/(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,/);
  });

  it('shows more from where the page ended', async () => {
    render(<Home />);
    await userEvent.click(await screen.findByTestId('b-feed-more'));
    await waitFor(() => expect(stream()).toHaveLength(7));
    expect(mockPage).toHaveBeenLastCalledWith('p1', 'c1');
    expect(screen.queryByTestId('b-feed-more')).not.toBeInTheDocument();
  });

  it('marks an unread finding with the dot, keeps every title bold, and says what each card is', async () => {
    // The Feed as a feed (Can, 24 Dec): a kind pill on every card, 14px
    // titles, and no topic name. Bold whether read or not, the dot says
    // unread (Eren, 25 Dec).
    render(<Home />);
    const card = await screen.findByTestId('b-feed-finding-i1');
    expect(within(card).getByLabelText('Unread')).toBeInTheDocument();
    expect(within(card).getByTestId('b-feed-kind')).toHaveTextContent('Insight');
    expect(within(card).getByRole('heading')).toHaveStyle({ fontWeight: '600' });
    await userEvent.click(screen.getByTestId('b-feed-more'));
    const read = await screen.findByTestId('b-feed-finding-i2');
    expect(within(read).queryByLabelText('Unread')).toBeNull();
    expect(within(read).getByRole('heading')).toHaveStyle({ fontWeight: '600' });
    const rec = screen.getByTestId('b-feed-finding-r1');
    expect(within(rec).getByTestId('b-feed-kind')).toHaveTextContent('Recommendation');
    expect(rec).not.toHaveTextContent('Sales');
  });

  it('leads a bot\'s message to it on its bot\'s page', async () => {
    // Eren, 25 Dec: the whole card is one link; Not useful and Reply are
    // on the bot's page with the whole message.
    render(<Home />);
    const first = (await screen.findAllByTestId('card'))[0];
    expect(first).toHaveAttribute('data-href', '/b/bots/b1?p=p1&update=u1');
  });

  it('names the bot a finding is from, its Team Bot', async () => {
    // Eren, 25 Dec: "show the bot information for each findings (just like
    // the home feed view)". A recommendation's topic is its insights'.
    render(<Home />);
    const card = await screen.findByTestId('b-feed-finding-i1');
    expect(card).toHaveTextContent('Revenue Desk');
    expect(screen.getByTestId('b-feed-finding-r1')).toHaveTextContent('Revenue Desk');
  });

  it('makes a finding one link to its page, without Ask about this or View', async () => {
    render(<Home />);
    const card = await screen.findByTestId('b-feed-finding-i1');
    expect(card).toHaveClass('dbx-b-feedlink');
    const links = within(card).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/b/insights/i1?p=p1');
    expect(card).not.toHaveTextContent('Ask about this');
    expect(card).not.toHaveTextContent('View insight');
  });

  it('says so when it cannot be read, and tries again', async () => {
    const good = mockPages[''];
    delete mockPages[''];
    render(<Home />);
    expect(await screen.findByTestId('b-feed-error')).toBeInTheDocument();
    mockPages[''] = good;
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    await screen.findAllByTestId('card');
  });

  it('is empty only when there is nothing at all', async () => {
    mockPages[''] = { items: [] };
    render(<Home />);
    expect(await screen.findByTestId('b-feed-empty')).toBeInTheDocument();
  });

  it('is the overview where bots are off', () => {
    mockBots = { enabled: false, loading: false };
    render(<Home />);
    expect(screen.queryByTestId('b-feed-title')).not.toBeInTheDocument();
    expect(screen.getByTestId('overview')).toBeInTheDocument();
  });
});

describe('the Feed in cards', () => {
  beforeEach(() => localStorage.clear());

  it('is the default: the same cards in the same order, a finding as Findings draws it', async () => {
    // Can, 25 Dec: "cards default just like previous version".
    render(<Home />);
    await screen.findAllByTestId('card');
    const kinds = [...screen.getByTestId('b-feed').children].filter((el) => el.getAttribute('data-testid') !== 'b-feed-more').map((el) => {
      const t = el.getAttribute('data-testid') ?? el.firstElementChild?.getAttribute('data-testid') ?? '';
      return t === 'card' ? 'm' : t === 'b-feed-summary' ? 'S' : t === 'b-feed-questions' ? 'Q' : t.startsWith('b-finding-') ? 'f' : '?';
    });
    expect(kinds).toEqual(['m', 'f', 'S', 'm', 'f', 'Q']);
    // The summary and the questions take the whole row.
    expect(screen.getByTestId('b-feed-summary').parentElement).toHaveStyle({ gridColumn: '1 / -1' });
    expect(screen.getByTestId('b-feed-questions').parentElement).toHaveStyle({ gridColumn: '1 / -1' });
    const card = screen.getByTestId('b-finding-i1');
    expect(card).toHaveAttribute('href', expect.stringContaining('/b/insights/i1'));
    expect(within(card).getByLabelText('Unread')).toBeInTheDocument();
    expect(within(card).getByTestId('b-fbot')).toHaveTextContent('Revenue Desk');
    expect(screen.queryByTestId('b-feed-finding-i1')).not.toBeInTheDocument();
  });

  it('is the stream on List, and stays so', async () => {
    const { unmount } = render(<Home />);
    // A bot's message is the same card in both: what the reader did on it
    // (a suggestion answered) is still there.
    const message = (await screen.findAllByTestId('card'))[0];
    await userEvent.click(await screen.findByRole('radio', { name: 'List' }));
    expect(screen.getAllByTestId('card')[0]).toBe(message);
    expect(await screen.findByTestId('b-feed-finding-i1')).toBeInTheDocument();
    expect(stream()).toEqual(['m', 'f', 'S', 'm', 'f', 'Q']);
    unmount();
    render(<Home />);
    expect(await screen.findByTestId('b-feed-finding-i1')).toBeInTheDocument();
  });
});

describe('needs your attention', () => {
  it('puts the reader’s own topics first, and leaves nothing out', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { yoursFirst } = require('@/lib/business/finding');
    const f = (id: string, severity: string, analysisArea: string) =>
      ({ id, kind: 'insight', severity, analysisArea, title: id }) as unknown as BusinessFinding;
    const list = [f('a', 'high', 'sales'), f('b', 'medium', 'stock'), f('c', 'critical', 'sales')];
    expect(yoursFirst(list, new Set(['stock'])).map((x: BusinessFinding) => x.id)).toEqual(['b', 'c', 'a']);
    expect(yoursFirst(list, new Set()).map((x: BusinessFinding) => x.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('rating an insight in the Feed', () => {
  beforeEach(() => {
    mockSubmit.mockReset();
    mockSubmit.mockImplementation((_run: string, body: { target_id: string; rating: string; comment?: string }) =>
      Promise.resolve({
        discovery_id: 'd1', target_type: 'insight', target_id: body.target_id,
        mine: { rating: body.rating, comment: body.comment }, likes: body.rating === 'like' ? 1 : 0, dislikes: body.rating === 'like' ? 0 : 1,
      }));
    mockWithdraw.mockReset();
    mockWithdraw.mockResolvedValue({ discovery_id: 'd1', target_type: 'insight', target_id: 'i1', mine: null, likes: 0, dislikes: 0 });
  });

  it('takes a thumbs up on an insight, and a second click takes it back', async () => {
    render(<Home />);
    const card = await screen.findByTestId('b-feed-finding-i1');
    const up = within(card).getByRole('button', { name: 'Useful' });
    await userEvent.click(up);
    expect(mockSubmit).toHaveBeenCalledWith('d1', expect.objectContaining({ project_id: 'p1', target_type: 'insight', target_id: 'i1', rating: 'like' }));
    await waitFor(() => expect(up).toHaveAttribute('aria-pressed', 'true'));
    await userEvent.click(up);
    expect(mockWithdraw).toHaveBeenCalledWith('d1', { target_type: 'insight', target_id: 'i1' });
    await waitFor(() => expect(up).toHaveAttribute('aria-pressed', 'false'));
  });

  it('asks what was wrong on a thumbs down, under the card\'s actions', async () => {
    render(<Home />);
    const card = await screen.findByTestId('b-feed-finding-i1');
    await userEvent.click(within(card).getByRole('button', { name: 'Not useful' }));
    expect(mockSubmit).not.toHaveBeenCalled();
    await userEvent.type(within(card).getByTestId('b-feedback-note'), 'Old data');
    await userEvent.click(within(card).getByTestId('b-feedback-send'));
    expect(mockSubmit).toHaveBeenCalledWith('d1', expect.objectContaining({ target_id: 'i1', rating: 'dislike', comment: 'Old data' }));
  });

  it('offers no thumbs on a recommendation, or to a reader who may not rate', async () => {
    const { unmount } = render(<Home />);
    expect(within(await screen.findByTestId('b-feed-finding-r1')).queryByTestId('b-feed-feedback')).not.toBeInTheDocument();
    unmount();
    mockMayRate = false;
    render(<Home />);
    await screen.findByTestId('b-feed-finding-i1');
    expect(screen.queryByTestId('b-feed-feedback')).not.toBeInTheDocument();
  });
});
