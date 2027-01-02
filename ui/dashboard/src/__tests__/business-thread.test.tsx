/**
 * @jest-environment jsdom
 */

/**
 * What the business view asks the shared Ask panel for (#519).
 *
 * The panel is the full view's panel — one implementation, not a second chat —
 * so the business view's contract with it lives entirely in these props. They
 * are what keep the view read-only, keep a question from being asked twice,
 * and keep a blank conversation blank.
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import BusinessThreadPage from '@/app/b/threads/[sessionId]/page';
import { forgetSpentLinkParams, spendLinkParams } from '@/lib/business/link-scope';
import type { BusinessChatProps } from '@/components/business/chat/BusinessChat';

// The screen reads the conversation off the ADDRESS, not the route tree —
// a new chat's own address is written with `history.replaceState`, which
// Next's `useParams` never sees.
let mockParams: Record<string, string> = { sessionId: 'new' };
let mockPathname = '/b/threads/new';
let mockQuery = new URLSearchParams();
// The screen reads the LIVE address — `useSearchParams` is a render behind a
// native history write — so a test that sets one must set the other, as a
// browser does.
function withQuery(query: string) {
  mockQuery = new URLSearchParams(query);
  const q = mockQuery.toString();
  window.history.replaceState({}, '', q ? `${mockPathname}?${q}` : mockPathname);
}
function openAt(sessionId: string) {
  mockParams = { sessionId };
  mockPathname = `/b/threads/${sessionId}`;
  withQuery(mockQuery.toString());
}
const replace = jest.fn();
jest.mock('next/navigation', () => ({
  useParams: () => mockParams,
  useSearchParams: () => mockQuery,
  usePathname: () => mockPathname,
  useRouter: () => ({ push: jest.fn(), replace: (...args: unknown[]) => replace(...args) }),
}));

// The chat itself is tested elsewhere; this records what it is handed.
let handed: BusinessChatProps | null = null;
jest.mock('@/components/business/chat/BusinessChat', () => ({
  __esModule: true,
  default: (props: BusinessChatProps) => {
    handed = props;
    return <div data-testid="chat-panel" />;
  },
  // A stub, not the real link: what this test records is that the screen
  // renders it, so a <span> says that without pulling next/link in.
  NewChatLink: () => <span>New chat</span>,
}));

const reloadThreads = jest.fn();
let mockProjectId: string | null = '6a8f4e5c3ac07d0f268a2bc1';
// The project THIS TAB is on — the module-scope fact the provider keeps, and
// what a late answer compares itself against.
let tabProject: string | null = '6a8f4e5c3ac07d0f268a2bc1';
const selectProject = jest.fn();
// The address this screen writes for itself goes through the history API,
// not the router: a `router.replace` to another `[sessionId]` remounts the
// screen and takes the arriving answer with it.
const wroteAddress = jest.fn();
const nativeReplaceState = window.history.replaceState.bind(window.history);
window.history.replaceState = ((state: unknown, title: string, url?: string) => {
  if (url !== undefined) wroteAddress(url);
  return nativeReplaceState(state as never, title, url);
}) as typeof window.history.replaceState;
jest.mock('@/components/business/BusinessProvider', () => ({
  currentTabProject: () => tabProject,
  useBusiness: () => ({
    projectId: mockProjectId,
    project: mockProjectId ? { id: mockProjectId, name: 'Acme Retail' } : null,
    insights: { findings: [] },
    recommendations: { findings: [] },
    threads: [
      {
        id: 'thr-7',
        title: 'Why did repeat purchases fall?',
        created_at: '2026-11-30T09:00:00Z',
        updated_at: '2026-11-30T09:04:00Z',
      },
    ],
    reloadThreads,
    selectProject,
  }),
}));

beforeEach(() => {
  handed = null;
  // The screen reads the LIVE address and the LIVE project before it
  // rewrites anything, because a late answer's callback can outlive the
  // screen and even the mount; jsdom starts at "/" with no cookies.
  mockQuery = new URLSearchParams();
  openAt('new');
  document.cookie = `dbx_b_project=${mockProjectId}; path=/`;
  mockProjectId = '6a8f4e5c3ac07d0f268a2bc1';
  tabProject = '6a8f4e5c3ac07d0f268a2bc1';
  reloadThreads.mockClear();
  replace.mockClear();
  selectProject.mockClear();
  forgetSpentLinkParams();
  wroteAddress.mockClear();
});

let rerenderThread: () => void = () => {};
const renderThread = () => {
  const r = render(<BusinessThreadPage />);
  rerenderThread = () => r.rerender(<BusinessThreadPage />);
  return r;
};

describe('the business thread screen', () => {
  it('hands the panel what the conversation is called and when it began', () => {
    // The heading and the way to a new one live INSIDE the panel now —
    // the screen's job is to find the row the shell already holds. A
    // conversation is named after its first question, server-side.
    openAt('thr-7');
    render(<BusinessThreadPage />);
    expect(handed?.title).toBe('Why did repeat purchases fall?');
    expect(handed?.startedAt).toBe('2026-11-30T09:00:00Z');
  });

  it('hands it nothing to name a blank chat with', () => {
    render(<BusinessThreadPage />);
    expect(handed?.title).toBeUndefined();
    expect(handed?.startedAt).toBeUndefined();
  });

  it('opens it on the project on screen', () => {
    render(<BusinessThreadPage />);
    expect(handed?.projectId).toBe('6a8f4e5c3ac07d0f268a2bc1');
    expect(handed?.projectName).toBe('Acme Retail');
  });

  describe('a new chat', () => {
    it('is blank: it does not adopt the project’s in-flight turn', () => {
      render(<BusinessThreadPage />);
      expect(handed?.sessionId).toBeUndefined();
      expect(handed?.fresh).toBe(true);
    });

    it('asks the question it was opened with', () => {
      withQuery('q=why%20did%20churn%20rise');
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
    });

    it('takes the question out of the URL once it has been handed over', () => {
      // Left there, a reload asks it again — and so does the sidebar's New
      // chat, which changes only the nonce.
      withQuery('q=why%20did%20churn%20rise&n=123');
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
      expect(replace).toHaveBeenCalledWith('/b/threads/new?n=123');
    });

    it('opens the project a question names, and waits for it', () => {
      // A colleague's link: their question, about their project. The screen
      // opens that project rather than asking the words here — and holds on
      // to the question meanwhile, because the shell remounts this screen
      // in the new project and reads the address again.
      withQuery('q=why%20did%20churn%20rise&p=6b8f4e5c3ac07d0f268a2bc2');
      window.history.replaceState(
        {},
        '',
        '/b/threads/new?q=why%20did%20churn%20rise&p=6b8f4e5c3ac07d0f268a2bc2',
      );
      render(<BusinessThreadPage />);
      expect(selectProject).toHaveBeenCalledWith('6b8f4e5c3ac07d0f268a2bc2');
      expect(handed?.initialQuestion).toBeUndefined();
      expect(replace).not.toHaveBeenCalled();
    });

    it('drops a question the reader has already left behind', () => {
      // The switcher opens the new project with a state change, and the
      // shell remounts this screen on it in the same commit — before
      // either copy of the address has caught up. So the switcher says so
      // out loud, and this screen takes it as read: no question, no
      // project to reopen, nothing asked.
      withQuery('q=why%20did%20churn%20rise&p=6b8f4e5c3ac07d0f268a2bc2&n=7');
      spendLinkParams(window.location.search);
      render(<BusinessThreadPage />);
      expect(selectProject).not.toHaveBeenCalled();
      expect(handed?.initialQuestion).toBeUndefined();
      expect(handed?.seed).toBeUndefined();
    });

    it('keeps the question a navigation brought, spent or not', () => {
      // The address the reader is going TO. React's copy moves first on a
      // navigation, which is why this screen reads it: seeding from
      // `window.location` opened a blank chat from the home's ask bar,
      // because the browser was still on the home.
      withQuery('q=why%20did%20churn%20rise&n=8');
      spendLinkParams('?q=something%20else&p=6b8f4e5c3ac07d0f268a2bc2');
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
    });

    it('drops a finding the reader has left behind too', () => {
      withQuery('seed_type=insight&seed_id=ins-7&n=9');
      spendLinkParams(window.location.search);
      render(<BusinessThreadPage />);
      expect(handed?.seed).toBeUndefined();
    });

    it('tidies a spent address instead of leaving it to be reloaded', () => {
      // The question arrived in a project the reader had already left,
      // so it is not asked — but left in the address, a reload reads it
      // as a fresh link, switches back and asks it there.
      withQuery('q=why%20did%20churn%20rise&p=6b8f4e5c3ac07d0f268a2bc2&n=4');
      spendLinkParams(window.location.search);
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBeUndefined();
      expect(replace).toHaveBeenCalledWith('/b/threads/new?n=4');
    });

    it('mounts nothing until the project the address names is open', () => {
      // Holding only the QUESTION back was not enough: the panel asks
      // for suggestions and for earlier conversations about its seed as
      // soon as it exists, so a Back into a seeded chat in the project
      // the reader had left sent both requests to the wrong one.
      withQuery('seed_type=insight&seed_id=ins-7&p=6b8f4e5c3ac07d0f268a2bc2&n=6');
      render(<BusinessThreadPage />);
      expect(handed).toBeNull();
      expect(selectProject).toHaveBeenCalledWith('6b8f4e5c3ac07d0f268a2bc2');
    });

    it('keeps the project while a seed is still in the address', () => {
      // A seeded chat that has not become a session yet is anchored to a
      // finding in ONE project. Taking `p` out with the question left it
      // claiming that anchor while a reload — after another tab moved
      // the shared cookie — would ask somewhere else.
      withQuery(
        'q=why&seed_type=insight&seed_id=ins-7&p=6a8f4e5c3ac07d0f268a2bc1&n=5',
      );
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why');
      expect(wroteAddress).toHaveBeenLastCalledWith(
        '/b/threads/new?seed_type=insight&seed_id=ins-7&p=6a8f4e5c3ac07d0f268a2bc1&n=5',
      );
    });

    it('ignores a project id that is not one', () => {
      // Nothing to open, so nothing to wait for: the question is this
      // reader's to ask here.
      withQuery('q=why%20did%20churn%20rise&p=not-an-id');
      render(<BusinessThreadPage />);
      expect(selectProject).not.toHaveBeenCalled();
      expect(handed?.initialQuestion).toBe('why did churn rise');
    });

    it('asks one that names this project', () => {
      withQuery('q=why%20did%20churn%20rise&p=6a8f4e5c3ac07d0f268a2bc1');
      render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
    });

    it('does not ask it again against a different project', () => {
      // The question stays in the URL, and the panel remounts when the
      // project changes — without this it would be re-sent to the new
      // project's Ask endpoint.
      withQuery('q=why%20did%20churn%20rise');
      const { rerender } = render(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
      mockProjectId = '6b8f4e5c3ac07d0f268a2bc2';
      rerender(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBeUndefined();
    });

    it('waits for a project before claiming the question belongs to one', () => {
      // On a deployment with one project the active project is resolved from
      // the list a moment after the first render; a question captured as
      // "no project" would never be asked at all.
      mockProjectId = null;
      withQuery('q=why%20did%20churn%20rise');
      const { rerender } = render(<BusinessThreadPage />);
      expect(screen.queryByTestId('chat-panel')).not.toBeInTheDocument();
      mockProjectId = '6a8f4e5c3ac07d0f268a2bc1';
      rerender(<BusinessThreadPage />);
      expect(handed?.initialQuestion).toBe('why did churn rise');
    });

    it('tells the shell when a conversation materialises, and becomes its address', () => {
      render(<BusinessThreadPage />);
      wroteAddress.mockClear();
      handed?.onSessionCreated?.('session-1');
      expect(reloadThreads).toHaveBeenCalled();
      // So a reload reopens it, and resumes a turn still running in it —
      // written without a navigation, so the panel is not remounted.
      // With the project: the cookie is shared across tabs, so a reload
      // of this conversation must not ask another project for it.
      expect(wroteAddress).toHaveBeenCalledWith(
        '/b/threads/session-1?p=6a8f4e5c3ac07d0f268a2bc1',
      );
      expect(replace).not.toHaveBeenCalled();
    });

    it('does not rewrite the address after the reader has switched project', () => {
      // Switching projects remounts this screen (the shell keys its main on
      // the project), so nothing inside it is still being told where the
      // reader is. The tab's own project is — and it is the tab's, not the
      // cookie's, because another tab can be on another project.
      const { unmount } = render(<BusinessThreadPage />);
      const late = handed?.onSessionCreated;
      unmount();
      tabProject = '6b8f4e5c3ac07d0f268a2bc2';
      wroteAddress.mockClear();
      late?.('session-1');
      expect(wroteAddress).not.toHaveBeenCalled();
    });

    it('does not rewrite the address from a panel that is gone', () => {
      // Send, leave, come Back before the answer, start typing. The old
      // panel's callback finds the same address and the same project —
      // every check it had passed — and rewrote the URL under the new
      // mount, taking the draft with it.
      const { unmount } = renderThread();
      const late = handed?.onSessionCreated;
      unmount();
      wroteAddress.mockClear();
      late?.('session-1');
      expect(wroteAddress).not.toHaveBeenCalled();
    });

    it('does not drag the reader out of a conversation they have moved to', () => {
      // A first answer can land after the reader has opened another chat.
      // This screen does not remount when they move, so the late callback is
      // the one the chat they LEFT was given — and rewriting the address then
      // would pull them away mid-read and discard anything they had typed.
      const { rerender } = render(<BusinessThreadPage />);
      const late = handed?.onSessionCreated;
      openAt('thr-9');
      window.history.replaceState({}, '', '/b/threads/thr-9');
      rerender(<BusinessThreadPage />);
      wroteAddress.mockClear();
      late?.('session-1');
      // The list still hears about it — that part is not about where the
      // reader is.
      expect(reloadThreads).toHaveBeenCalled();
      expect(wroteAddress).not.toHaveBeenCalled();
    });

    it('does not rewrite the address after the reader has left /b/threads', () => {
      // Leaving the screen UNMOUNTS it, so nothing inside it can be trusted
      // to know where the reader went — only the live address does.
      const { unmount } = render(<BusinessThreadPage />);
      const late = handed?.onSessionCreated;
      unmount();
      window.history.replaceState({}, '', '/b/insights');
      late?.('session-1');
      expect(replace).not.toHaveBeenCalled();
    });

    it('is not remounted by the address it gives itself', () => {
      // The panel holds the conversation. Remounting it when the blank chat
      // takes its own URL throws away the answer that is arriving — the
      // whole reason the mount has an identity of its own.
      withQuery('n=123');
      window.history.replaceState({}, '', '/b/threads/new?n=123');
      const { rerender } = render(<BusinessThreadPage />);
      const before = screen.getByTestId('chat-panel');
      handed?.onSessionCreated?.('session-1');
      // The router has now put the new address on screen.
      openAt('session-1');
      window.history.replaceState({}, '', '/b/threads/session-1?n=123');
      rerender(<BusinessThreadPage />);
      expect(screen.getByTestId('chat-panel')).toBe(before);
    });

    it('IS remounted when the reader opens another conversation', () => {
      // The other half of the same rule, or the sidebar would appear to do
      // nothing.
      const { rerender } = render(<BusinessThreadPage />);
      const before = screen.getByTestId('chat-panel');
      openAt('thr-9');
      window.history.replaceState({}, '', '/b/threads/thr-9');
      rerender(<BusinessThreadPage />);
      expect(screen.getByTestId('chat-panel')).not.toBe(before);
    });

    it('keeps the nonce, so the conversation is not remounted as it answers', () => {
      // The panel is keyed by the nonce. Dropping it here remounts the chat
      // at the moment its first answer arrives, and takes the answer with it.
      withQuery('n=123');
      window.history.replaceState({}, '', '/b/threads/new?n=123');
      render(<BusinessThreadPage />);
      wroteAddress.mockClear();
      handed?.onSessionCreated?.('session-1');
      expect(wroteAddress).toHaveBeenCalledWith(
        '/b/threads/session-1?n=123&p=6a8f4e5c3ac07d0f268a2bc1',
      );
    });
  });

  describe('Back to a conversation this screen named', () => {
    it('opens it rather than reading its own rewrite twice', async () => {
      // Ask in a new chat, click New question, press Back. The marker that
      // says "this address is my own rewrite" was still standing, so Back
      // read as a second rewrite: the conversation never opened, the
      // composer stayed blank, and the next question started another one.
      withQuery('n=1');
      renderThread();
      handed?.onSessionCreated?.('session-1');
      // The screen's own rewrite: same conversation, new address.
      openAt('session-1');
      withQuery('n=1');
      rerenderThread();
      expect(handed?.sessionId).toBeUndefined();

      // New question — a new nonce, and a blank chat.
      openAt('new');
      withQuery('n=2');
      rerenderThread();
      expect(handed?.fresh).toBe(true);

      // Back: the saved conversation again, and it must open.
      openAt('session-1');
      withQuery('n=1');
      rerenderThread();
      expect(handed?.sessionId).toBe('session-1');
      expect(handed?.fresh).toBe(false);
    });
  });

  describe('coming back to a conversation that named itself', () => {
    it('opens the one the address names, whatever the route tree says', () => {
      // The route entry was created as `new`, and a native history write
      // cannot update it — so after a sidebar navigation and Back, the
      // route still says `new` at an address naming a conversation. Read
      // the route and the reader gets a blank composer, and their next
      // question starts a second chat.
      mockParams = { sessionId: 'new' };
      mockPathname = '/b/threads/thr-7';
      window.history.replaceState({}, '', '/b/threads/thr-7');
      render(<BusinessThreadPage />);
      expect(handed?.sessionId).toBe('thr-7');
      expect(handed?.fresh).toBe(false);
    });
  });

  describe('an existing conversation', () => {
    it('opens the one the URL names', () => {
      openAt('thr-7');
      render(<BusinessThreadPage />);
      expect(handed?.sessionId).toBe('thr-7');
      // Its own in-flight turn is still worth resuming.
      expect(handed?.fresh).toBe(false);
    });
  });

  describe('a chat seeded from a finding', () => {
    it('passes the kind and the id, never prose', () => {
      withQuery('seed_type=insight&seed_id=ins-1');
      render(<BusinessThreadPage />);
      expect(handed?.seed).toEqual({ type: 'insight', id: 'ins-1', title: 'Insight' });
    });

    it('ignores a seed kind it does not know', () => {
      withQuery('seed_type=table&seed_id=t1');
      render(<BusinessThreadPage />);
      expect(handed?.seed).toBeUndefined();
    });
  });
});
