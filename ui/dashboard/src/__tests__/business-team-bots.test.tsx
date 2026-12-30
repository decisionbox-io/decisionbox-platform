import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { arrangeBots, type NavBot } from '@/components/business/BusinessNav';

// The Team Bots in the sidebar (#579): five by default, the reader's own
// topics and unread first, pinned ones always shown, their own sections, and
// "show all".

const bot = (key: string, extra: Partial<NavBot> = {}): NavBot => ({
  key, team: key.startsWith('team:'), name: key.split(':')[1], working: false, unread: 0, mine: false,
  href: `/b/x/${key}`, path: `/b/x/${key}`, ...extra,
});

const team = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => bot(`team:${n}`));

describe('arranging the sidebar’s bots', () => {
  it('shows five Team Bots, their own topics and unread first, the rest behind Show all', () => {
    const list = [...team];
    list[5] = bot('team:f', { mine: true });
    list[6] = bot('team:g', { unread: 3 });
    const out = arrangeBots(list, null);
    expect(out.team.map((b) => b.name)).toEqual(['f', 'g', 'a', 'b', 'c']);
    expect(out.hidden).toBe(2);
  });

  it('always shows a pinned one, and keeps the reader’s own order', () => {
    const out = arrangeBots([...team, bot('bot:mine')], { order: ['team:c', 'team:b'], pinned: ['team:g'], sections: [], show_all: false });
    expect(out.team[0].name).toBe('g');
    expect(out.team.slice(1, 3).map((b) => b.name)).toEqual(['c', 'b']);
    expect(out.team).toHaveLength(5);
    expect(out.own.map((b) => b.name)).toEqual(['mine']);
  });

  it('lists a bot in the reader’s section instead of under its kind', () => {
    const out = arrangeBots([...team, bot('bot:mine')], { order: [], pinned: [], sections: [{ name: 'Ops', keys: ['team:e', 'bot:mine'] }], show_all: true });
    expect(out.sections).toEqual([{ name: 'Ops', bots: [expect.objectContaining({ key: 'team:e' }), expect.objectContaining({ key: 'bot:mine' })] }]);
    expect(out.team.map((b) => b.name)).not.toContain('e');
    expect(out.own).toHaveLength(0);
    expect(out.hidden).toBe(0);
  });
});

// Rendering the sidebar with Team Bots, against the same mocks the bots tests
// use.
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/b',
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: (key: string) => ({ enabled: key === 'bots', loading: false }),
}));
jest.mock('@/components/PermissionProvider', () => ({ usePermissions: () => ({ can: () => true }) }));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: 'p1',
    threads: [],
    insights: { findings: [], complete: true, pages: 1, unreadable: 0 },
    recommendations: { findings: [], complete: true, pages: 1, unreadable: 0 },
  }),
}));
const setNav = jest.fn();
jest.mock('@/lib/bots-api', () => ({
  botsApi: {
    list: jest.fn(() => Promise.resolve({ bots: [], max: 5, has_profile: true })),
    unread: jest.fn(() => Promise.resolve({ bots: {}, projects: {}, total: 0 })),
    nav: jest.fn(() => Promise.resolve({ order: [], pinned: [], sections: [], show_all: false })),
    setNav: (...a: unknown[]) => setNav(...a),
    team: jest.fn(() =>
      Promise.resolve({
        can_manage: false,
        team: [
          ...['Sales', 'Stock', 'Returns', 'Pricing', 'Loyalty', 'Delivery'].map((name, i) => ({
            area_id: name.toLowerCase(), name, description: '', shape: 'round', color: 'teal',
            available: true, working: i === 0, mine: false, unread: 0, bot_id: i === 0 ? 'tb1' : undefined,
          })),
          { area_id: 'future', name: 'Future', description: '', shape: 'round', color: 'teal', available: false, working: false, mine: false, unread: 0 },
        ],
      }),
    ),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const BusinessNav = require('@/components/business/BusinessNav').default;

describe('the sidebar’s Team Bots', () => {
  it('lists five, opens a copy or the Team Bot, animates the one working, and shows all on request', async () => {
    setNav.mockResolvedValue(undefined);
    render(<BusinessNav pathname="/b" />);
    const section = await screen.findByTestId('b-nav-team');
    const links = within(section).getAllByRole('link');
    expect(links).toHaveLength(5);
    expect(within(section).queryByText('Future')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-nav-team-sales')).toHaveAttribute('href', '/b/bots/tb1?p=p1');
    expect(screen.getByTestId('b-nav-team-delivery')).toHaveAttribute('href', '/b/team/delivery?p=p1');
    expect(screen.queryByTestId('b-nav-team-stock')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-nav-team-sales').querySelector('svg[data-working="true"]')).not.toBeNull();
    await userEvent.click(screen.getByTestId('b-nav-team-all'));
    expect(setNav).toHaveBeenCalledWith('p1', expect.objectContaining({ show_all: true }));
  });

  it('lists the reader’s own bots before the Team Bots', async () => {
    // Can, 22 Dec: "your bots" before "team bots".
    render(<BusinessNav pathname="/b" />);
    const team = await screen.findByTestId('b-nav-team');
    const mine = screen.getByTestId('b-nav-mine');
    expect(mine.compareDocumentPosition(team) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the arrange dialog open, with a message, when saving fails', async () => {
    setNav.mockRejectedValue(new Error('offline'));
    render(<BusinessNav pathname="/b" />);
    await screen.findByTestId('b-nav-team');
    await userEvent.click(screen.getByTestId('b-nav-arrange'));
    await userEvent.click(screen.getByTestId('b-arrange-save'));
    expect(await screen.findByTestId('b-arrange-failed')).toBeInTheDocument();
    expect(screen.getByTestId('b-arrange')).toBeInTheDocument();
  });

  it('puts the Assistant first, and no Search entry anywhere', async () => {
    render(<BusinessNav pathname="/b" />);
    await screen.findByTestId('b-nav-team');
    expect(screen.getByTestId('b-nav').firstElementChild).toBe(screen.getByTestId('b-nav-home'));
    expect(screen.getByTestId('b-nav-assistant')).toHaveTextContent('Chat');
    expect(screen.queryByTestId('b-nav-search')).not.toBeInTheDocument();
    expect(screen.getByTestId('b-nav-home')).toHaveAttribute('href', '/b');
  });
});
