/**
 * @jest-environment jsdom
 */
import { act, render } from '@testing-library/react';
import UsageTracker from '@/components/usage/UsageTracker';
import { UsageApiError } from '@/lib/usage-api';

const P = '6a8f4e5c3ac07d0f268a2bc1';
let mockPath = `/projects/${P}/ask`;
jest.mock('next/navigation', () => ({ usePathname: () => mockPath }));

let mockEnabled = true;
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: mockEnabled, loading: false }),
}));

let mockShown: string | null = null;
jest.mock('@/lib/usage-summary', () => ({ shownSummary: () => mockShown }));

let mockTabProject: string | null = null;
jest.mock('@/components/business/BusinessProvider', () => ({ currentTabProject: () => mockTabProject }));

const heartbeat = jest.fn();
jest.mock('@/lib/usage-api', () => ({
  ...jest.requireActual('@/lib/usage-api'),
  usageApi: { heartbeat: (...args: unknown[]) => heartbeat(...args) },
}));

const CONFIG = { heartbeat_seconds: 10, idle_seconds: 30, summary_read_seconds: 30 };

let visibility: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });

async function tick(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
  }
}

function beats() {
  return heartbeat.mock.calls.map((c) => c[0]);
}

beforeEach(() => {
  jest.useFakeTimers();
  heartbeat.mockReset();
  heartbeat.mockResolvedValue(CONFIG);
  mockPath = `/projects/${P}/ask`;
  mockEnabled = true;
  mockShown = null;
  mockTabProject = null;
  visibility = 'visible';
});

afterEach(() => {
  jest.useRealTimers();
});

describe('UsageTracker (#539)', () => {
  it('sends an opening beat, then one heartbeat per interval of active time', async () => {
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    expect(beats()).toEqual([{ project_id: P, area: 'ask', ref_id: '', seconds: 0 }]);

    await tick(10);
    expect(beats()[1]).toEqual({ project_id: P, area: 'ask', ref_id: '', seconds: 10 });
  });

  it('stops counting when the person has been idle longer than the server says', async () => {
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(60); // no input at all after mount
    const sent = beats().slice(1).reduce((n, b) => n + b.seconds, 0);
    // Up to the idle window (30 s) is counted, nothing after.
    expect(sent).toBeLessThanOrEqual(31);
    expect(sent).toBeGreaterThanOrEqual(29);
  });

  it('bringing an idle tab back to the front counts again without a click', async () => {
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(40); // idle past the 30 s window
    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const before = beats().reduce((n, b) => n + b.seconds, 0);
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await tick(10);
    const after = beats().reduce((n, b) => n + b.seconds, 0);
    expect(after - before).toBe(10);
  });

  it('input keeps it counting', async () => {
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    for (let i = 0; i < 6; i++) {
      await tick(10);
      window.dispatchEvent(new Event('keydown'));
    }
    const sent = beats().slice(1).reduce((n, b) => n + b.seconds, 0);
    expect(sent).toBe(60);
  });

  it('counts nothing while the tab is hidden, and flushes when it is hidden', async () => {
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(4);
    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(beats()[1]).toEqual({ project_id: P, area: 'ask', ref_id: '', seconds: 5 }); // 1 opening tick + 4
    expect(heartbeat.mock.calls[1][1]).toBe(true); // keepalive
    await tick(30);
    expect(beats()).toHaveLength(2);
  });

  it('closes the old place on navigation, and opens a summary once it is on screen', async () => {
    const { rerender } = render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(3);
    mockPath = `/projects/${P}/discoveries/run-7/executive-summary`;
    rerender(<UsageTracker />);
    await act(async () => {});
    // The summary page is loading: summary time, but no summary opened yet.
    expect(beats().slice(1)).toEqual([{ project_id: P, area: 'ask', ref_id: '', seconds: 4 }]); // 1 opening tick + 3
    await tick(2);
    mockShown = 'run-7';
    await tick(1);
    expect(beats().slice(2)).toEqual([
      { project_id: P, area: 'summary', ref_id: '', seconds: 2 },
      { project_id: P, area: 'summary', ref_id: 'run-7', seconds: 0 },
    ]);
  });

  it("a summary that never shows (being written, failed) is never opened or read", async () => {
    mockPath = `/projects/${P}/discoveries/run-7/executive-summary`;
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    for (let i = 0; i < 4; i++) {
      await tick(10);
      window.dispatchEvent(new Event('keydown'));
    }
    expect(beats().every((b) => b.ref_id === '')).toBe(true);
  });

  it("uses this tab's business project over the shared cookie", async () => {
    const Q = '6a8f546a3ac07d0f268a40dd';
    mockPath = '/b/insights';
    document.cookie = `dbx_b_project=${Q}; path=/`;
    mockTabProject = P;
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    expect(beats()[0]).toMatchObject({ project_id: P, area: 'insights' });
    document.cookie = 'dbx_b_project=; path=/; max-age=0';
  });

  it('stops for good when the feature is off or the person is not signed in', async () => {
    heartbeat.mockRejectedValue(new UsageApiError('not found', 404));
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(40);
    expect(heartbeat).toHaveBeenCalledTimes(1);
  });

  it('follows a business-view project switch that does not change the path', async () => {
    const Q = '6a8f546a3ac07d0f268a40dd';
    mockPath = '/b/insights';
    document.cookie = `dbx_b_project=${P}; path=/`;
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(4);
    document.cookie = `dbx_b_project=${Q}; path=/`;
    await tick(2);
    expect(beats().slice(1, 2)).toEqual([{ project_id: P, area: 'insights', ref_id: '', seconds: 5 }]); // 1 opening tick + 4
    await tick(10);
    expect(beats().at(-1)).toMatchObject({ project_id: Q, area: 'insights' });
    document.cookie = 'dbx_b_project=; path=/; max-age=0';
  });

  it('asks for the timing again after a failed opening beat, without replaying time', async () => {
    heartbeat.mockRejectedValueOnce(new UsageApiError('boom', 502));
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    expect(beats()).toHaveLength(1);
    await tick(6); // past the first retry delay
    expect(beats()[1]).toEqual({ project_id: P, area: 'ask', ref_id: '', seconds: 0 });
    await tick(10);
    // Timing known now: the accumulated active time goes out as usual.
    expect(beats().slice(2).reduce((n, b) => n + b.seconds, 0)).toBeGreaterThanOrEqual(10);
  });

  it('a tab opened in the background records nothing until it is looked at', async () => {
    visibility = 'hidden';
    render(<UsageTracker />);
    await act(async () => {});
    await tick(20);
    expect(heartbeat).not.toHaveBeenCalled();
    visibility = 'visible';
    await tick(1);
    expect(beats()[0]).toEqual({ project_id: P, area: 'ask', ref_id: '', seconds: 0 });
  });

  it('does nothing when the capability says usage analytics is off', async () => {
    mockEnabled = false;
    render(<UsageTracker />);
    await act(async () => {});
    await tick(1);
    await tick(20);
    expect(heartbeat).not.toHaveBeenCalled();
  });
});
