/**
 * @jest-environment jsdom
 */
// A finding as a card (FindingTile): Findings, search, a saved list and the
// Feed draw it. Eren's first round (25 Dec) changed how it looks, never what
// it says.
import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import FindingTile from '@/components/business/findings/FindingTile';
import FindingCard from '@/components/business/findings/FindingCard';
import type { BusinessFinding } from '@/lib/business/finding';

const finding = (over: Partial<BusinessFinding> = {}): BusinessFinding => ({
  id: 'i1',
  kind: 'insight',
  headline: 'Dips cost Bursa most',
  description: 'The dip story.',
  analysisArea: 'sales',
  severity: 'high',
  actions: [],
  relatedInsightIds: [],
  ...over,
}) as BusinessFinding;

describe('FindingTile', () => {
  it('has no coloured strip down its left edge', () => {
    // Eren, 25 Dec: "stop using colored left border for list or grid items".
    render(<FindingTile finding={finding()} href="/b/insights/i1" />);
    const card = screen.getByTestId('b-finding-i1');
    expect(card.querySelector('[aria-hidden][style*="width: 4px"]')).toBeNull();
  });

  it('says when it was found, relative within a week, the full date on hover', () => {
    // Eren, 25 Dec: "In the grid view date / time label is missing".
    const at = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
    render(<FindingTile finding={finding({ observedAt: at })} href="/b/insights/i1" />);
    const when = screen.getByTestId('b-finding-i1').querySelector('time');
    expect(when).toHaveTextContent('2 days ago');
    expect(when).toHaveAttribute('dateTime', at);
    expect(when?.getAttribute('title')).toMatch(/^\w+day, \d+ \w+ \d{4}, /);
  });

  it('puts the unread dot before the title, which is bold either way', () => {
    const { unmount } = render(<FindingTile finding={finding()} href="/b/insights/i1" unread />);
    const title = within(screen.getByTestId('b-finding-i1')).getByRole('heading');
    expect(within(title).getByLabelText('Unread')).toBeInTheDocument();
    expect(title).toHaveStyle({ fontWeight: '700' });
    unmount();
    render(<FindingTile finding={finding()} href="/b/insights/i1" />);
    expect(screen.queryByLabelText('Unread')).toBeNull();
    expect(within(screen.getByTestId('b-finding-i1')).getByRole('heading')).toHaveStyle({ fontWeight: '700' });
  });
});

describe('the bot a finding is from', () => {
  const bot = { name: 'Revenue Desk', color: 'teal' as never, shape: 'round' as never };

  it('leads the card with the bot\'s face and name, and keeps the topic', () => {
    // Eren, 25 Dec: "show the bot information for each findings ... the bot
    // character and name".
    render(<FindingTile finding={finding()} href="/b/insights/i1" bot={bot} />);
    const card = screen.getByTestId('b-finding-i1');
    expect(within(card).getByTestId('b-fbot')).toHaveTextContent('Revenue Desk');
    expect(within(card).getByTestId('b-tile-head').querySelector('svg')).not.toBeNull();
    expect(card).toHaveTextContent('Sales');
  });

  it('leaves the topic out when the bot\'s name already says it', () => {
    render(<FindingTile finding={finding()} href="/b/insights/i1" bot={{ ...bot, name: 'Sales' }} />);
    expect(screen.getByTestId('b-finding-i1').textContent?.match(/Sales/g)).toHaveLength(1);
  });

  it('sits above the title on a row', () => {
    render(<FindingCard finding={finding()} href="/b/insights/i1" bot={bot} headed />);
    expect(within(screen.getByTestId('b-finding-i1')).getByTestId('b-fbot')).toHaveTextContent('Revenue Desk');
  });
});

describe('FindingCard', () => {
  it('says when it was found the same way in its Found column', () => {
    const at = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
    render(<FindingCard finding={finding({ observedAt: at })} href="/b/insights/i1" headed />);
    expect(screen.getByTestId('b-finding-i1').querySelector('.dbx-b-fcell-found time')).toHaveTextContent('5 hours ago');
  });
});

describe('the priority pill', () => {
  // Eren, 25 Dec: "No need for 'Investigate' pill label". The heading over a
  // group already says the priority, so a card under one says none.
  const scored = (tier: string) => ({ priority_tier: tier, severity_band: 'high', confidence_band: 'low', engine_version: 3 }) as never;

  it('is not on a card under a group heading', () => {
    render(<FindingTile finding={finding({ scoring: scored('critical') })} href="/b/insights/i1" grouped />);
    expect(screen.getByTestId('b-finding-i1')).not.toHaveTextContent('Act now');
    expect(screen.getByTestId('b-finding-i1')).toHaveTextContent('Severity High');
  });

  it('stays on a card on its own, but never says Investigate', () => {
    const { unmount } = render(<FindingTile finding={finding({ scoring: scored('critical') })} href="/b/insights/i1" />);
    expect(screen.getByTestId('b-finding-i1')).toHaveTextContent('Act now');
    unmount();
    render(<FindingTile finding={finding({ scoring: scored('investigate') })} href="/b/insights/i1" />);
    expect(screen.getByTestId('b-finding-i1')).not.toHaveTextContent(/investigate/i);
    expect(screen.getByTestId('b-finding-i1')).toHaveTextContent('Severity High');
  });

  it('never says Investigate on a row, and does not fall back to the model\'s word instead', () => {
    render(
      <FindingCard
        finding={finding({ id: 'r1', kind: 'recommendation', priority: 1, scoring: scored('investigate') })}
        href="/b/recommendations/r1"
      />,
    );
    const row = screen.getByTestId('b-finding-r1');
    expect(row).not.toHaveTextContent(/investigate/i);
    expect(row.querySelector('[data-testid=b-fcell-legacy]')).toBeNull();
  });
});
