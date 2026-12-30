/**
 * @jest-environment jsdom
 */

/**
 * Turning dark mode on, and off (#519).
 *
 * The view mirrored the mobile client and followed the OS alone, which on a
 * phone is the whole story and on a desktop browser is not one: Can went
 * looking for the switch and there was none. Three states now — system,
 * light, dark — and what this file holds them to is the part that is easy to
 * get wrong:
 *
 *   the choice is on the SHELL, as `data-dbx-theme`, because that attribute
 *     is what the palette in business.css selects on;
 *   `system` stamps NOTHING, so the media query still decides — a resolved
 *     value stamped there would be a snapshot of the OS at page load that
 *     never updated;
 *   it survives a reload, which means a cookie, because the server reads it
 *     to render the first paint already dark.
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BusinessShell from '@/components/business/BusinessShell';
import { BusinessThemeProvider } from '@/components/business/BusinessTheme';
import {
  readTheme,
  rememberTheme,
  THEME_COOKIE,
  THEME_MAX_AGE_SECONDS,
  type BusinessTheme,
} from '@/lib/business/theme';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/b',
}));

jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: 'p1',
    project: { id: 'p1', name: 'Olist' },
    threads: [],
    me: { sub: 'u1', email: 'alice@acme.test' },
    signedIn: true,
  }),
}));

// The sidebar's own pieces are not what this file is about; each one talks
// to the API on its own account.
jest.mock('@/components/business/ProjectSwitcher', () => ({
  __esModule: true,
  default: () => <div data-testid="switcher" />,
}));
jest.mock('@/components/business/FullViewSwitch', () => ({
  __esModule: true,
  default: () => <div data-testid="full-view" />,
}));
jest.mock('@/components/business/BusinessNav', () => ({
  __esModule: true,
  default: () => <nav data-testid="nav" />,
}));

/** What the OS is asking for, for the length of one test. */
function systemAsksForDark(dark: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: dark && query.includes('dark'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

function shell(initial: BusinessTheme) {
  return render(
    <BusinessThemeProvider initial={initial}>
      <BusinessShell>
        <div />
      </BusinessShell>
    </BusinessThemeProvider>,
  );
}

beforeEach(() => {
  systemAsksForDark(false);
  document.cookie = `${THEME_COOKIE}=; max-age=0; path=/`;
});

describe('the sidebar logo', () => {
  it('leads back to the bot feed, where the view opens', () => {
    shell('system');
    expect(screen.getByTestId('b-nav-feed')).toHaveAttribute('href', '/b');
  });
});

describe('the switch in the account menu', () => {
  it('turns dark on, and says so on the shell', async () => {
    shell('system');
    expect(screen.getByTestId('b-shell')).not.toHaveAttribute('data-dbx-theme');

    await userEvent.click(screen.getByTestId('b-account'));
    await userEvent.click(screen.getByTestId('b-theme-toggle'));
    expect(screen.getByTestId('b-shell')).toHaveAttribute('data-dbx-theme', 'dark');
    // And is remembered, which is what makes the next first paint right.
    expect(document.cookie).toContain(`${THEME_COOKIE}=dark`);
  });

  it('turns it off again', async () => {
    shell('dark');
    await userEvent.click(screen.getByTestId('b-account'));
    await userEvent.click(screen.getByTestId('b-theme-toggle'));
    expect(screen.getByTestId('b-shell')).toHaveAttribute('data-dbx-theme', 'light');
    expect(document.cookie).toContain(`${THEME_COOKIE}=light`);
  });

  it('turns dark OFF for a reader whose OS is dark and who never chose', async () => {
    // The trap: with `system` the shell carries no attribute, so a switch
    // that only toggled an attribute would appear to do nothing on the
    // first click. It sets the palette explicitly instead.
    systemAsksForDark(true);
    shell('system');
    await userEvent.click(screen.getByTestId('b-account'));
    await userEvent.click(screen.getByTestId('b-theme-toggle'));
    expect(screen.getByTestId('b-shell')).toHaveAttribute('data-dbx-theme', 'light');
  });

  it('offers the other one, by name', async () => {
    systemAsksForDark(true);
    shell('system');
    await userEvent.click(screen.getByTestId('b-account'));
    expect(screen.getByTestId('b-theme-toggle')).toHaveAccessibleName('Light mode');
  });
});

describe('what is stored', () => {
  it('reads back what was written', () => {
    rememberTheme('dark');
    const jar = { get: (name: string) => (document.cookie.includes(`${name}=dark`) ? { value: 'dark' } : undefined) };
    expect(readTheme(jar)).toBe('dark');
  });

  it('is `system` for a reader who has never chosen', () => {
    expect(readTheme({ get: () => undefined })).toBe('system');
  });

  it('is `system` for a value this build does not know', () => {
    // A cookie from a future build, or a hand-edited one. The default is the
    // behaviour every deployment has today, not an unstyled page.
    expect(readTheme({ get: () => ({ value: 'sepia' }) })).toBe('system');
    expect(readTheme({ get: () => ({ value: '' }) })).toBe('system');
  });

  it('lasts a year, and is not marked secure over plain HTTP', () => {
    // An on-prem dashboard behind HTTP is supported, and a secure cookie
    // there is dropped — the switch would survive the click and not the
    // reload. jsdom serves http://localhost, so this is that case.
    const written: string[] = [];
    const real = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: (value: string) => written.push(value),
    });
    try {
      rememberTheme('light');
    } finally {
      delete (document as unknown as Record<string, unknown>).cookie;
      if (real) Object.defineProperty(Document.prototype, 'cookie', real);
    }
    expect(written[0]).toContain(`${THEME_COOKIE}=light`);
    expect(written[0]).toContain(`max-age=${THEME_MAX_AGE_SECONDS}`);
    expect(written[0]).toContain('samesite=lax');
    expect(written[0]).not.toContain('secure');
  });
});
