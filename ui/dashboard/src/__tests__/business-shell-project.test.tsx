/**
 * @jest-environment jsdom
 */

// When the project becomes known, the screen is replaced, not stacked (Can,
// 22 Dec 2026). The page and the chat bar under it are both keyed on the
// project; with one key on both, React kept the screen from before the
// project was known on top of the new one: empty loading blocks above the
// Feed after a first sign-in, and the project list still there after picking
// a project.

import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import BusinessShell from '@/components/business/BusinessShell';
import { BusinessThemeProvider } from '@/components/business/BusinessTheme';
import { returnAddress } from '@/lib/business/settings-return';

let projectId: string | null = null;
let mockPath = '/b';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => mockPath,
}));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId,
    project: projectId ? { id: projectId, name: 'Efi' } : null,
    threads: [],
    me: { sub: 'u1', email: 'alice@acme.test' },
    signedIn: true,
  }),
}));
jest.mock('@/components/business/ProjectSwitcher', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('@/components/business/FullViewSwitch', () => ({ __esModule: true, default: () => <div /> }));
jest.mock('@/components/business/BusinessNav', () => ({ __esModule: true, default: () => <nav /> }));
jest.mock('@/components/business/profile/ProfileBanner', () => ({ ProfileBanner: () => null }));
jest.mock('@/components/business/chat/ChatDock', () => ({
  __esModule: true,
  default: () => <div data-testid="dock" />,
  ChatDockProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const page = () => <div data-testid="screen">{projectId ? 'Feed' : 'Choose a project'}</div>;

describe('the business view’s screen', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  });

  it('is replaced, not stacked, when the project becomes known', () => {
    projectId = null;
    const shell = () => (
      <BusinessThemeProvider initial="system">
        <BusinessShell>{page()}</BusinessShell>
      </BusinessThemeProvider>
    );
    const { container, rerender } = render(shell());
    projectId = 'p1';
    rerender(shell());
    projectId = 'p2';
    rerender(shell());
    expect(container.querySelectorAll('main')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="screen"]')).toHaveLength(1);
    expect(container.querySelector('main')).toHaveTextContent('Feed');
    expect(container.querySelectorAll('[data-testid="dock"]')).toHaveLength(1);
  });

  // Settings is a screen of its own (Can, 24 Dec 2026): no sidebar, and its
  // "Back to DecisionBox" returns to the page the reader left.
  it('draws no sidebar, top bar or banner in Settings, and remembers the page before it', () => {
    projectId = 'p1';
    const shell = () => (
      <BusinessThemeProvider initial="system">
        <BusinessShell>{page()}</BusinessShell>
      </BusinessThemeProvider>
    );
    mockPath = '/b/insights';
    window.history.replaceState({}, '', '/b/insights?topic=t1');
    const { rerender } = render(shell());
    expect(screen.getByTestId('b-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('b-open-drawer')).toBeInTheDocument();

    mockPath = '/b/settings/projects/p1/governance';
    window.history.replaceState({}, '', mockPath);
    rerender(shell());
    expect(screen.queryByTestId('b-sidebar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-open-drawer')).not.toBeInTheDocument();
    expect(screen.getByTestId('screen')).toBeInTheDocument();
    // Moving about in Settings leaves the remembered page alone.
    expect(returnAddress('p1')).toBe('/b/insights?topic=t1');
    // The page belonged to the project; after a switch, the Feed.
    expect(returnAddress('p2')).toBe('/b');
    mockPath = '/b';
  });

  it('reads the address again as the account menu opens Settings, for a list’s filters', () => {
    projectId = 'p1';
    mockPath = '/b/insights';
    window.history.replaceState({}, '', '/b/insights');
    render(
      <BusinessThemeProvider initial="system">
        <BusinessShell>{page()}</BusinessShell>
      </BusinessThemeProvider>,
    );
    // A list writes its filter into the address in place: no navigation.
    window.history.replaceState({}, '', '/b/insights?sort=priority');
    fireEvent.click(screen.getByTestId('b-account'));
    fireEvent.click(screen.getByTestId('b-nav-settings'));
    expect(returnAddress('p1')).toBe('/b/insights?sort=priority');
    mockPath = '/b';
  });
});
