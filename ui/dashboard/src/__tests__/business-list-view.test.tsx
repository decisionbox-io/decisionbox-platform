/**
 * @jest-environment jsdom
 */
// A saved list as cards or as the table's rows (Can, 25 Dec: "cards default
// just like previous version and if user wants, they can choose list view as
// existing"). A saved finding the project has since lost says so either way.
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';

jest.mock('next/navigation', () => ({ useParams: () => ({ listId: 'l1' }), useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/business/BusinessProvider', () => ({ useBusiness: () => ({ projectId: 'p1', insights: { findings: [] } }) }));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => ({ enabled: true, loading: false }) }));
// The project's Team Bots: one per topic, so a finding names its bot.
jest.mock('@/components/business/bots/useBots', () => ({
  useTeamBots: () => ({ can_manage: false, team: [{ area_id: 'sales', name: 'Sales Watch', color: 'teal', shape: 'round', available: true, working: false, mine: false, unread: 0 }] }),
}));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    getBookmarkList: () =>
      Promise.resolve({
        id: 'l1',
        name: 'Watch',
        items: [
          { bookmark: { id: 'b1', target_type: 'insight' }, target: { id: 'i1', name: 'Dips cost Bursa most', description: 'The dip story.', analysis_area: 'sales' } },
          { bookmark: { id: 'b2', target_type: 'insight' }, target: null, deleted: true },
        ],
      }),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ListPage = require('@/app/b/lists/[listId]/page').default;

beforeEach(() => localStorage.clear());

it('shows a saved list as cards, and as rows on List, and stays so', async () => {
  const { unmount } = render(<ListPage />);
  const card = await screen.findByTestId('b-finding-i1');
  expect(card).toHaveAttribute('href', expect.stringContaining('/b/insights/i1'));
  expect(card).toHaveTextContent('Sales');
  // Its bot, as the Feed shows a bot's (Eren, 25 Dec).
  expect(screen.getByTestId('b-fbot')).toHaveTextContent('Sales Watch');
  expect(screen.queryByTestId('b-list-detail-rows')).not.toBeInTheDocument();
  expect(screen.getByText('This insight has been removed')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('radio', { name: 'List' }));
  expect(screen.getByTestId('b-list-detail-rows')).toHaveTextContent('Dips cost Bursa most');
  expect(screen.getByTestId('b-fbot')).toHaveTextContent('Sales Watch');
  expect(screen.getByText('This insight has been removed')).toBeInTheDocument();

  unmount();
  render(<ListPage />);
  expect(await screen.findByTestId('b-list-detail-rows')).toBeInTheDocument();
});
