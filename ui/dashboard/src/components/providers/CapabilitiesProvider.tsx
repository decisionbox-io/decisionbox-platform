'use client';

// CapabilitiesProvider resolves the deployment's feature-availability map (from
// the server capabilities endpoint) and shares it with the nav (AppShell) and
// every gated page via useCapabilities() / useFeatureEnabled(). Mounted at the
// root layout so it sits above all pages.
//
// Availability is deployment-scoped and comes from one endpoint, so this is one
// fetch — but it is revalidated so a mid-session entitlement change (async
// license bootstrap on first request, or a license install/renew, or a
// downgrade) is picked up without a full reload: on window focus, on a periodic
// interval, and on demand via refresh() (e.g. after the license page installs a
// key).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  initialCapabilityState,
  resolveCapabilities,
  type CapabilityState,
} from '@/lib/capabilities';

interface CapabilitiesContextValue extends CapabilityState {
  // loading is true until the FIRST resolution completes. Consumers hold off on
  // an availability decision (spinner / optimistic nav) while loading to avoid
  // flashing an upgrade wall. Background revalidations don't flip it back to true.
  loading: boolean;
  // refresh re-fetches the map immediately (e.g. after a license install).
  refresh: () => void;
}

// REVALIDATE_MS bounds how stale the map can get without a focus/refresh event.
const REVALIDATE_MS = 5 * 60_000;

// EARLY_RETRY_MS are quick re-fetches after mount to catch the license checker
// hydrating from Mongo async on the API's first request (a cold start right
// after login) — otherwise entitled features would look locked until the first
// focus or the 5-minute interval.
const EARLY_RETRY_MS = [3_000, 9_000];

const CapabilitiesContext = createContext<CapabilitiesContextValue>({
  ...initialCapabilityState(),
  loading: true,
  refresh: () => {},
});

export function CapabilitiesProvider({ children }: { children: ReactNode }) {
  const [resolved, setResolved] = useState<CapabilityState | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(() => {
    resolveCapabilities()
      .then((c) => {
        // A re-check that could not read the endpoint (the network dropped as
        // a laptop woke, the session was momentarily unreadable) says nothing
        // about the deployment, so the map already known stands. Replacing it
        // with the fail-open guess hid every feature that guess does not list
        // — the bots among them, so Home fell back to the overview until a
        // reload.
        if (mountedRef.current) setResolved((prev) => (c.failed && prev ? prev : c));
      })
      .catch(() => {
        // resolveCapabilities swallows its own errors; belt-and-suspenders so a
        // throw never leaves loading stuck true on the first load.
        if (mountedRef.current) setResolved((prev) => prev ?? initialCapabilityState());
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    load();
    const earlyRetries = EARLY_RETRY_MS.map((ms) => setTimeout(load, ms));
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    const timer = setInterval(load, REVALIDATE_MS);
    return () => {
      mountedRef.current = false;
      earlyRetries.forEach(clearTimeout);
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [load]);

  const value: CapabilitiesContextValue = {
    ...(resolved ?? initialCapabilityState()),
    loading: resolved === null,
    refresh: load,
  };

  return (
    <CapabilitiesContext.Provider value={value}>{children}</CapabilitiesContext.Provider>
  );
}

export function useCapabilities(): CapabilitiesContextValue {
  return useContext(CapabilitiesContext);
}

// useFeatureEnabled is the convenience consumers use to gate a page: it returns
// whether a feature is available plus the loading flag so the caller can render
// a spinner until the map is known.
export function useFeatureEnabled(key: string): { enabled: boolean; loading: boolean } {
  const { enabled, loading } = useCapabilities();
  return { enabled: Boolean(enabled[key]), loading };
}
