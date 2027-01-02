/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react';
import { shownSummary, useShownSummary } from '@/lib/usage-summary';

describe('useShownSummary (#539)', () => {
  it('declares a readable summary while it is on screen', () => {
    const { rerender, unmount } = renderHook(({ id, ok }) => useShownSummary(id, ok), {
      initialProps: { id: 'd1', ok: false },
    });
    expect(shownSummary()).toBeNull(); // still loading
    rerender({ id: 'd1', ok: true });
    expect(shownSummary()).toBe('d1');
    rerender({ id: 'd2', ok: true });
    expect(shownSummary()).toBe('d2');
    rerender({ id: 'd2', ok: false }); // e.g. a newer version that failed
    expect(shownSummary()).toBeNull();
    rerender({ id: 'd2', ok: true });
    unmount();
    expect(shownSummary()).toBeNull();
  });
});
