/**
 * @jest-environment jsdom
 */
// The bots' faces, the Box family (Can, 21 Dec 2026; second version 22 Dec):
// DecisionBox's own bots are blue, people's own bots keep one of five colours,
// and only a working bot moves.
import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import { AssistantAvatar, BotAvatar, colorOf } from '@/components/business/bots/BotAvatar';
import { UpdateCard } from '@/components/business/bots/UpdateCard';
import type { BotUpdate } from '@/lib/bots-api';

jest.mock('@/components/common/Markdown', () => ({ children }: { children: string }) => <div>{children}</div>);
jest.mock('@/lib/bots-api', () => ({ botsApi: {} }));

const fillOf = (el: Element) => el.querySelector('[data-part="body"]')?.getAttribute('fill');
const outlineOf = (el: Element) => el.querySelector('svg')?.getAttribute('data-outline');

describe('a bot’s face', () => {
  it('is blue for a Team Bot, whatever colour is stored', () => {
    const { container } = render(<BotAvatar name="Conversion Funnel" color="teal" shape="round" team />);
    expect(fillOf(container)).toBe('#008AD7');
  });

  it('keeps one of the five colours for a person’s own bot, and maps older ones', () => {
    expect(colorOf('violet')).toBe('#6E56CF');
    expect(colorOf('rose')).toBe('#B83B86');
    // Severity colours are never a bot's: an older amber or green bot is drawn
    // in one of the five.
    expect(['#12858A', '#6E56CF', '#B83B86', '#3F4DB8', '#55606E']).toContain(colorOf('amber'));
    expect(['#12858A', '#6E56CF', '#B83B86', '#3F4DB8', '#55606E']).toContain(colorOf('green'));
  });

  it('gives the Assistant the plain box, which no bot shares', () => {
    expect(outlineOf(render(<AssistantAvatar />).container)).toBe('box');
    for (const shape of ['round', 'squircle', 'pill', 'drop', 'hexagon', 'diamond', 'flower', 'burst', 'cloud', 'leaf']) {
      expect([shape, outlineOf(render(<BotAvatar name="x" shape={shape} />).container)]).not.toEqual([shape, 'box']);
    }
  });

  it('gives the first seven bots in a project seven different outlines', () => {
    // Team Bots take the stored shapes in order (bots/team.go).
    const first = ['round', 'squircle', 'pill', 'drop', 'hexagon', 'diamond', 'flower']
      .map((shape) => outlineOf(render(<BotAvatar name="x" shape={shape} team />).container));
    expect(new Set(first).size).toBe(7);
  });

  it('shows an unread finding as a dot, and draws white eyes on the body', () => {
    const found = render(<BotAvatar name="Rio" state="found" />).container;
    expect(found.querySelectorAll('rect[fill="#FFFFFF"]')).toHaveLength(2);
    expect(found.querySelector('svg')).toHaveAttribute('data-state', 'found');
  });

  it('moves only while it works, and is being created before it has a name', () => {
    expect(render(<BotAvatar name="Rio" working />).container.querySelector('svg')).toHaveAttribute('data-state', 'work');
    expect(render(<BotAvatar name="Rio" />).container.querySelector('svg')).toHaveAttribute('data-state', 'idle');
    const draft = render(<BotAvatar name="" />).container;
    expect(draft.querySelector('svg')).toHaveAttribute('data-state', 'draft');
    // Pale, with its eyes in its own colour.
    expect(draft.querySelectorAll('rect[fill="#FFFFFF"]')).toHaveLength(0);
  });

  it('breathes and blinks when ready on its own, and holds still in a list', () => {
    // Can, 22 Dec: "animations must work". A ready face alone moves; in a
    // list (the sidebar, Your bots) only a busy bot does.
    const alone = render(<BotAvatar name="Rio" />).container.querySelector('svg');
    expect(alone).toHaveAttribute('data-state', 'idle');
    expect(alone).not.toHaveAttribute('data-still');
    const listed = render(<BotAvatar name="Rio" still />).container.querySelector('svg');
    expect(listed).toHaveAttribute('data-still', 'true');
    const busy = render(<BotAvatar name="Rio" still working />).container.querySelector('svg');
    expect(busy).toHaveAttribute('data-state', 'work');
    expect(busy).not.toHaveAttribute('data-still');
  });
});

describe('a message’s face', () => {
  const base: BotUpdate = {
    id: 'u1', bot_id: 'b1', project_id: 'p', kind: 'run', title: 'T', body: 'B', page_id: 'pg', created_at: '2026-12-22T08:00:00Z',
  };
  const faceOn = (update: BotUpdate) =>
    render(<UpdateCard update={update} bot={{ name: 'Rio', color: 'teal' }} replyHref="/b" />).container.querySelector('svg[data-state]');

  it('says what the message is', () => {
    expect(faceOn({ ...base })).toHaveAttribute('data-state', 'found');
    expect(faceOn({ ...base, kind: 'alert' })).toHaveAttribute('data-state', 'alert');
    expect(faceOn({ ...base, kind: 'suggestion' })).toHaveAttribute('data-state', 'ask');
    const read = faceOn({ ...base, read_at: '2026-12-22T09:00:00Z' });
    expect(read).toHaveAttribute('data-state', 'idle');
    expect(read).toHaveAttribute('data-still', 'true');
  });
});
