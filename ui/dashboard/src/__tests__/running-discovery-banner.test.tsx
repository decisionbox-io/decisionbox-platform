/**
 * @jest-environment jsdom
 */
// While a discovery runs in any project the reader can see, every page shows
// a small notice with how far it has got (Can, 27 Dec 2026).
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import RunningDiscoveryBanner, { bannerText } from '@/components/RunningDiscoveryBanner';

const listProjects = jest.fn();
const getProjectStatus = jest.fn();
let pathname = '/b';

jest.mock('next/navigation', () => ({ usePathname: () => pathname }));
jest.mock('@/lib/api', () => ({
  api: {
    listProjects: () => listProjects(),
    getProjectStatus: (id: string) => getProjectStatus(id),
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  pathname = '/b';
  listProjects.mockResolvedValue([
    { id: 'p1', name: 'Store sales' },
    { id: 'p2', name: 'Returns' },
  ]);
});

it('shows the running discovery and how far it has got', async () => {
  getProjectStatus.mockImplementation((id: string) =>
    Promise.resolve(id === 'p1' ? { run: { status: 'running', progress: 42.4 } } : { run: { status: 'completed', progress: 100 } }),
  );
  render(<RunningDiscoveryBanner />);
  expect(await screen.findByTestId('running-discovery-banner')).toHaveTextContent('Discovery in progress · Store sales · 42%');
});

it('shows nothing when no discovery is running, or one project cannot be read', async () => {
  getProjectStatus.mockImplementation((id: string) =>
    id === 'p1' ? Promise.reject(new Error('down')) : Promise.resolve({ run: { status: 'failed', progress: 30 } }),
  );
  render(<RunningDiscoveryBanner />);
  await waitFor(() => expect(getProjectStatus).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId('running-discovery-banner')).not.toBeInTheDocument();
});

it('asks nothing on the sign-in page', () => {
  pathname = '/login';
  render(<RunningDiscoveryBanner />);
  expect(listProjects).not.toHaveBeenCalled();
});

it('counts several at once', () => {
  expect(bannerText([{ project: 'A', progress: 10 }, { project: 'B', progress: 50 }])).toBe('2 discoveries in progress');
});
