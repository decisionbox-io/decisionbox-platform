// When something happened, on a card (Eren, 25 Dec: "show relative timestamps
// (1 day ago) instead of full dates when date is within 7 days. Hovering the
// timestamps will show an alt text with the full date and time").
import { fullDateTime, recentTime } from '@/lib/business/format';

const now = new Date(2026, 11, 25, 12, 0);
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

describe('recentTime', () => {
  it('says how long ago within a week', () => {
    expect(recentTime(ago(0), now)).toBe('just now');
    expect(recentTime(ago(5), now)).toBe('5 min ago');
    expect(recentTime(ago(60), now)).toBe('1 hour ago');
    expect(recentTime(ago(3 * 60), now)).toBe('3 hours ago');
    expect(recentTime(ago(24 * 60), now)).toBe('1 day ago');
    expect(recentTime(ago(6 * 24 * 60), now)).toBe('6 days ago');
  });

  it('gives the date from a week on', () => {
    expect(recentTime(new Date(2026, 11, 18, 12, 0), now)).toBe('18 Dec 2026');
  });

  it('says nothing about a date it cannot read', () => {
    expect(recentTime('not a date', now)).toBe('');
  });
});

describe('fullDateTime', () => {
  it('spells the day, the date and the time', () => {
    expect(fullDateTime(new Date(2026, 11, 25, 8, 0))).toBe('Friday, 25 December 2026, 8:00 am');
  });
});
