'use client';

// The reader's light/dark choice, while the app is open (#519).
//
// The cookie is the durable half (`lib/business/theme.ts`) and the server
// stamps it on the shell, so the first paint is right. This is the other
// half: the choice as state, so clicking the switch recolours the page on
// that frame instead of on the next navigation.

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { rememberTheme, type BusinessTheme } from '@/lib/business/theme';

interface ThemeValue {
  /** What the reader chose: system, light or dark. */
  theme: BusinessTheme;
  /** Which palette that actually comes out as, with system resolved. */
  dark: boolean;
  setTheme: (theme: BusinessTheme) => void;
}

const ThemeContext = createContext<ThemeValue>({
  theme: 'system',
  dark: false,
  setTheme: () => {},
});

export function useBusinessTheme(): ThemeValue {
  return useContext(ThemeContext);
}

/**
 * Whether [query] matches right now, and again whenever it stops.
 *
 * Through `useSyncExternalStore` rather than an effect that calls
 * `setState`: the value lives outside React, this is exactly what the hook
 * is for, and `react-hooks/set-state-in-effect` rejects the other shape.
 * The server snapshot is `false` because a server cannot know; every caller
 * here uses it for something whose wrong answer lasts one frame, with the
 * layout and the palette themselves decided in CSS, which never waits for
 * React.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {};
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    [query],
  );
  const matches = useCallback(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia(query).matches;
  }, [query]);
  return useSyncExternalStore(subscribe, matches, () => false);
}

/** Whether the OS is asking for dark right now. */
export function useSystemDark(): boolean {
  return useMediaQuery('(prefers-color-scheme: dark)');
}

export function BusinessThemeProvider({
  initial,
  children,
}: {
  /** What the cookie said, read on the server. */
  initial: BusinessTheme;
  children: ReactNode;
}) {
  const [theme, setThemeState] = useState<BusinessTheme>(initial);
  const systemDark = useSystemDark();

  const setTheme = useCallback((next: BusinessTheme) => {
    setThemeState(next);
    rememberTheme(next);
  }, []);

  const value = useMemo<ThemeValue>(
    () => ({ theme, dark: theme === 'dark' || (theme === 'system' && systemDark), setTheme }),
    [theme, systemDark, setTheme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
