/**
 * @jest-environment jsdom
 */
// A bot's message as a Feed card (UpdateCard with `feed`), after Eren's first
// round (25 Dec): it shows how the message looks, never rewrites it.
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { UpdateCard } from '@/components/business/bots/UpdateCard';
import type { BotUpdate } from '@/lib/bots-api';

jest.mock('@/components/common/Markdown', () => function Markdown({ children }: { children: string }) {
  return <div>{children}</div>;
});
jest.mock('@/lib/bots-api', () => ({ botsApi: { dismissSuggestion: jest.fn(), acceptSuggestion: jest.fn() } }));

const update = (over: Partial<BotUpdate> = {}): BotUpdate => ({
  id: 'u1',
  bot_id: 'b1',
  kind: 'run',
  title: 'Dips cost Bursa most',
  body: 'Bursa lost the most.\n\nThe rest of the story.',
  created_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
  ...over,
}) as BotUpdate;

const card = (u: BotUpdate, extra: Partial<Parameters<typeof UpdateCard>[0]> = {}) =>
  render(
    <MantineProvider>
      <UpdateCard
        feed
        update={u}
        bot={{ name: 'Sales analysis bot', color: 'teal' as never }}
        replyHref="/b/bots/b1?p=p1&tab=chat&reply=u1"
        openHref="/b/bots/b1?p=p1"
        {...extra}
      />
    </MantineProvider>,
  );

describe('a bot message in the Feed', () => {
  it('says how long ago it was written, with the full date and time on hover', () => {
    const u = update();
    card(u);
    const when = screen.getByTestId('b-bot-update-u1').querySelector('time');
    expect(when).toHaveTextContent('3 hours ago');
    expect(when).toHaveAttribute('dateTime', u.created_at);
    expect(when?.getAttribute('title')).toMatch(/^\w+day, \d+ \w+ \d{4}, \d+:\d\d (am|pm)$/);
  });

  it('has no "Scheduled" pill on a scheduled answer; the other kinds keep theirs', () => {
    // Eren, 25 Dec: "No need for 'Scheduled' pill label in feed items."
    const { unmount } = card(update({ kind: 'schedule', every: 'every day at 08:00 (UTC)' }));
    const scheduled = screen.getByTestId('b-bot-update-u1');
    expect(scheduled.querySelector('[data-testid=b-feed-kind]')).toBeNull();
    expect(scheduled).not.toHaveTextContent('Scheduled');
    expect(scheduled).toHaveTextContent('Your schedule · every day at 08:00 (UTC)');
    unmount();
    card(update({ kind: 'alert' }));
    expect(screen.getByTestId('b-feed-kind')).toHaveTextContent('Alert');
  });

  it('is one link to the message on its bot\'s page, with no Ask bot and no More', () => {
    // Eren, 25 Dec: "Entire feed box should be clickable ... Remove the Ask
    // bot button and More button."
    card(update(), { openHref: '/b/bots/b1?p=p1&update=u1', seeAllHref: '/b/insights?area=sales&run=d1' });
    const article = screen.getByTestId('b-bot-update-u1');
    expect(article).toHaveClass('dbx-b-feedlink');
    const title = screen.getByTestId('b-bot-update-title');
    const link = title.querySelector('a');
    expect(link).toHaveAttribute('href', '/b/bots/b1?p=p1&update=u1');
    expect(link).toHaveClass('dbx-b-stretch');
    expect(article).not.toHaveTextContent('Ask bot');
    expect(screen.queryByTestId('b-bot-update-reply')).toBeNull();
    expect(screen.queryByTestId('b-bot-update-more')).toBeNull();
    // Only the first paragraph: the rest is on the bot's page.
    expect(article).not.toHaveTextContent('The rest of the story.');
    // The topic's findings are somewhere the message does not lead, so stay.
    expect(screen.getByTestId('b-bot-update-findings')).toHaveAttribute('href', '/b/insights?area=sales&run=d1');
    // The bot's name is not a second link to the same place.
    expect(screen.queryByTestId('b-bot-update-open')).toBeNull();
  });

  it('keeps a suggestion\'s own buttons on the one-link card', () => {
    card(update({ kind: 'suggestion', offer: { question: 'q', when: 'every Monday at 09:00' } as never }), { suggestion: { projectId: 'p1', botName: 'Sales analysis bot' } });
    expect(screen.getByTestId('b-bot-suggestion-accept')).toBeInTheDocument();
    expect(screen.getByTestId('b-bot-suggestion-dismiss')).toBeInTheDocument();
  });
});
