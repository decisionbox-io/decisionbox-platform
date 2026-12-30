/**
 * @jest-environment jsdom
 */

/**
 * The Chats screen (#519): what it says about how many conversations there
 * are, and whose it will offer to delete.
 *
 * Deleting is one of the three writes this view keeps, and the promise is
 * that it is the reader's OWN conversation. On a deployment that switched
 * sign-in on after running without it, the server still lists the legacy
 * `anonymous` rows — and will delete them for everybody — so the screen
 * offers what it can keep that promise about.
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import BusinessThreadsPage from '@/app/b/threads/page';
import { THREAD_LIMIT } from '@/components/business/BusinessProvider';
import type { AskSession } from '@/lib/api';

// The full view's way in is shown to admins only (lib/role reads the session).
jest.mock('@/lib/role', () => ({ useRole: () => ({ loading: false, isAdmin: true }) }));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/b/threads',
}));

jest.mock('@/lib/api', () => ({ api: { deleteAskSession: jest.fn() } }));

let mockBusiness: Record<string, unknown>;
jest.mock('@/components/business/BusinessProvider', () => ({
  ...jest.requireActual('@/components/business/BusinessProvider'),
  useBusiness: () => mockBusiness,
}));

function thread(id: string, owner: string): AskSession {
  return {
    id,
    project_id: 'p1',
    user_id: owner,
    title: `Conversation ${id}`,
    messages: [],
    message_count: 2,
    created_at: '2026-11-20T10:00:00Z',
    updated_at: '2026-11-21T10:00:00Z',
  };
}

function value(
  threads: AskSession[],
  who: { sub: string } | null,
  { resolved = true }: { resolved?: boolean } = {},
) {
  return {
    projectId: 'p1',
    threads,
    threadsError: null,
    reloadThreads: jest.fn(),
    me: who,
    identityResolved: resolved,
    isAnonymous: who?.sub === 'anonymous',
  };
}

describe('whose conversation can be deleted', () => {
  it('offers it on the reader\u2019s own', () => {
    mockBusiness = value([thread('t1', 'alice')], { sub: 'alice' });
    render(<BusinessThreadsPage />);
    expect(screen.getByTestId('b-thread-delete-t1')).toBeInTheDocument();
  });

  it('does not offer it on a conversation the server says is somebody else\u2019s', () => {
    // Including the legacy `anonymous` rows a deployment has from before it
    // signed anyone in: the API will delete those for everyone.
    mockBusiness = value([thread('t1', 'anonymous'), thread('t2', 'bob')], { sub: 'alice' });
    render(<BusinessThreadsPage />);
    expect(screen.queryByTestId('b-thread-delete-t1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-thread-delete-t2')).not.toBeInTheDocument();
  });

  it('offers nothing until /me has answered', () => {
    // Before the answer, "not signed in" and "not asked yet" look the same
    // — and one of them is a reader who would be deleting a shared row.
    mockBusiness = value([thread('t1', 'anonymous')], null, { resolved: false });
    render(<BusinessThreadsPage />);
    expect(screen.queryByTestId('b-thread-delete-t1')).not.toBeInTheDocument();
  });

  it('says which rows are shared, so a question asked there is not a surprise', () => {
    mockBusiness = value([thread('t1', 'anonymous'), thread('t2', 'alice')], { sub: 'alice' });
    render(<BusinessThreadsPage />);
    expect(screen.getByTestId('b-thread-t1')).toHaveTextContent('shared');
    expect(screen.getByTestId('b-thread-t2')).not.toHaveTextContent('shared');
  });

  it('offers it on every row where there is one caller', () => {
    // No identity: the deployment resolves everyone as the same principal,
    // so every conversation is this caller\u2019s — which is what the Lists
    // screen says about lists, too.
    mockBusiness = value([thread('t1', 'anonymous')], { sub: 'anonymous' });
    render(<BusinessThreadsPage />);
    expect(screen.getByTestId('b-thread-delete-t1')).toBeInTheDocument();
  });
});

describe('how many conversations it claims', () => {
  it('counts them when the page was not full', () => {
    mockBusiness = value([thread('t1', 'alice'), thread('t2', 'alice')], { sub: 'alice' });
    render(<BusinessThreadsPage />);
    expect(screen.getByTestId('b-threads-count')).toHaveTextContent('2 conversations');
  });

  it('says "the most recent" when it was', () => {
    // A full page is a floor, not a total: saying "30 conversations" to a
    // reader with two hundred is a number that is simply wrong.
    const full = Array.from({ length: THREAD_LIMIT }, (_, i) => thread(`t${i}`, 'alice'));
    mockBusiness = value(full, { sub: 'alice' });
    render(<BusinessThreadsPage />);
    expect(screen.getByTestId('b-threads-count')).toHaveTextContent(`The ${THREAD_LIMIT} most recent`);
  });
});
