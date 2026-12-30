/**
 * @jest-environment jsdom
 */

/**
 * Who is offered a new list (#519).
 *
 * The API draws the line in the router: `GET /projects/{id}/lists` is a
 * viewer's, and every write on a list — create, rename, delete, add a
 * bookmark, remove one — is a member's. So a viewer can read their lists
 * here and cannot make one, and offering the form to them is offering a
 * button whose only outcome is a refusal.
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import BusinessListsPage from '@/app/b/lists/page';

jest.mock('next/navigation', () => ({
  usePathname: () => '/b/lists',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const listBookmarkLists = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    listBookmarkLists: (...args: unknown[]) => listBookmarkLists(...args),
    createBookmarkList: jest.fn(),
  },
}));

jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    signedIn: true,
    isAnonymous: false,
  }),
}));

let mockRole = 'member';
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    can: () => true,
    resolved: mockRole !== 'unresolved',
    hasRole: (min: string) =>
      mockRole === 'unresolved' ? true : mockRole === 'member' && min !== 'admin',
  }),
}));

beforeEach(() => {
  mockRole = 'member';
  listBookmarkLists.mockReset();
  listBookmarkLists.mockResolvedValue([
    { id: 'l1', name: 'Watchlist', item_count: 2, updated_at: new Date().toISOString() },
  ]);
});

function renderLists() {
  return render(
    <MantineProvider>
      <BusinessListsPage />
    </MantineProvider>,
  );
}

describe('the lists screen', () => {
  it('offers a new list to a member', async () => {
    renderLists();
    expect(await screen.findByTestId('b-list-new')).toBeInTheDocument();
  });

  it('does not offer one to a viewer, and still shows theirs', async () => {
    mockRole = 'viewer';
    renderLists();
    expect(await screen.findByTestId('b-lists-rows')).toHaveTextContent('Watchlist');
    expect(screen.queryByTestId('b-list-new')).not.toBeInTheDocument();
  });

  it('offers nothing before it knows who the reader is', async () => {
    // The provider reports admin until /me answers, so that a deployment
    // with no identity is never locked out — but a control that appears
    // and then vanishes is worse than one that arrives a moment late.
    mockRole = 'unresolved';
    renderLists();
    expect(await screen.findByTestId('b-lists-rows')).toBeInTheDocument();
    expect(screen.queryByTestId('b-list-new')).not.toBeInTheDocument();
  });
});
