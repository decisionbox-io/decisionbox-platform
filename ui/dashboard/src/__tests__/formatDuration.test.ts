import { formatDurationNs } from '@/lib/formatDuration';

// Discovery durations are Go `time.Duration` values in nanoseconds
// (issue #632): a ~34 minute run arrived as 2034871537398 and was rendered
// raw. The formatter is shared by the project overview list and the run
// page so both screens agree.
describe('formatDurationNs', () => {
  it('returns an em dash for a missing or zero duration', () => {
    expect(formatDurationNs(undefined)).toBe('\u2014');
    expect(formatDurationNs(null)).toBe('\u2014');
    expect(formatDurationNs(0)).toBe('\u2014');
  });

  it('renders sub-second runs in milliseconds', () => {
    expect(formatDurationNs(250_000_000)).toBe('250ms');
  });

  it('renders runs under a minute in seconds', () => {
    expect(formatDurationNs(12_300_000_000)).toBe('12.3s');
  });

  it('renders the issue example as 33m 55s', () => {
    expect(formatDurationNs(2_034_871_537_398)).toBe('33m 55s');
  });

  it('never renders 60s', () => {
    expect(formatDurationNs(59_500_000_000)).toBe('1m 0s');
  });
});
