/**
 * @jest-environment jsdom
 */
import { render } from '@testing-library/react';
import AskPanelReporter from '@/components/usage/AskPanelReporter';
import { askPanelProject } from '@/lib/usage-ask-panel';

let mockCtx: { open: boolean; projectId: string | null } | null = null;
jest.mock('@/components/ask/ChatDrawerProvider', () => ({ useChatDrawer: () => mockCtx }));

describe('AskPanelReporter (#539)', () => {
  it('reports the panel only while it is open', () => {
    mockCtx = { open: false, projectId: 'p1' }; // kept mounted, closed
    const { rerender, unmount } = render(<AskPanelReporter />);
    expect(askPanelProject()).toBeNull();
    mockCtx = { open: true, projectId: 'p1' };
    rerender(<AskPanelReporter />);
    expect(askPanelProject()).toBe('p1');
    mockCtx = { open: false, projectId: 'p1' };
    rerender(<AskPanelReporter />);
    expect(askPanelProject()).toBeNull();
    mockCtx = { open: true, projectId: 'p2' };
    rerender(<AskPanelReporter />);
    unmount();
    expect(askPanelProject()).toBeNull();
  });
});
