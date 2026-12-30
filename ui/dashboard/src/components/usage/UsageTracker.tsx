'use client';

// Reports how long a person is actively using DecisionBox, and where, for the
// admin Usage page (#539). Mounted once in the root layout, so it covers the
// full view and the business view alike.
//
// It counts a second only while the tab is visible AND the person has touched
// the page within the idle window. Seconds are sent at most once per heartbeat
// interval, when the place changes, and when the tab is hidden or closed.
// A summary on screen also sends an immediate zero-second beat, so one
// glanced at for less than one interval still counts as opened. Which summary
// is on screen comes from the component showing it, never from the path.
//
// Timing (interval, idle window) comes from the server in every heartbeat
// response; nothing is counted toward a flush until the first response says
// how. The tracker stops for the rest of the page's life if the server says
// the feature is off or the person is not signed in.
//
// Nothing about the page itself is sent: only the project, the area and — for
// a summary — which one.

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { currentBusinessProjectId } from '@/lib/business/project-store';
import { currentTabProject } from '@/components/business/BusinessProvider';
import { shownSummary } from '@/lib/usage-summary';
import { askPanelProject } from '@/lib/usage-ask-panel';
import { usageApi, UsageApiError, type HeartbeatConfig } from '@/lib/usage-api';
import { sameLocation, usageLocation, type UsageLocation } from '@/lib/usage-location';

// The counting resolution: one tick is one second of active time.
const TICK_MS = 1000;

// Input that marks the person as present.
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'] as const;

// If the opening heartbeat fails (a blip, a 5xx), the timing is still unknown
// and nothing could ever be flushed. Ask again — with a zero-second beat, so
// no activity is replayed — waiting twice as long each time, within these
// bounds.
const CONFIG_RETRY_MIN_MS = 5_000;
const CONFIG_RETRY_MAX_MS = 5 * 60_000;

// Statuses after which further heartbeats are pointless for this page load:
// not signed in, not allowed, or the feature is switched off (route absent).
const STOP_STATUSES = new Set([401, 403, 404]);

function locate(pathname: string): UsageLocation {
  const search = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);
  return usageLocation(
    pathname, search,
    { tab: currentTabProject(), cookie: currentBusinessProjectId() },
    shownSummary(), askPanelProject(),
  );
}

export default function UsageTracker(): null {
  const pathname = usePathname();
  const { enabled, loading } = useFeatureEnabled('usage-analytics');
  const active = enabled && !loading;

  const where = useRef<UsageLocation | null>(null);
  const pending = useRef(0);
  const lastInput = useRef(0);
  const config = useRef<HeartbeatConfig | null>(null);
  const stopped = useRef(false);
  const path = useRef(pathname);
  const configRetryAt = useRef(0);
  const configRetryDelay = useRef(CONFIG_RETRY_MIN_MS);

  // send posts one heartbeat for a location and learns the timing from the
  // answer. Failures are dropped: usage numbers are not worth retrying a write
  // that may have landed.
  const send = useRef((loc: UsageLocation, seconds: number, keepalive = false) => {
    if (stopped.current) return;
    usageApi
      .heartbeat({ project_id: loc.projectId, area: loc.area, ref_id: loc.refId, seconds }, keepalive)
      .then((cfg) => {
        config.current = cfg;
      })
      .catch((err: unknown) => {
        if (err instanceof UsageApiError && STOP_STATUSES.has(err.status)) {
          stopped.current = true;
          return;
        }
        if (!config.current) {
          configRetryAt.current = Date.now() + configRetryDelay.current;
          configRetryDelay.current = Math.min(configRetryDelay.current * 2, CONFIG_RETRY_MAX_MS);
        }
      });
  });

  // opening is a zero-second beat owed for the current place: the first of a
  // page load (it also fetches the timing) and one per summary on screen, so
  // opening it counts even if the person leaves at once. It goes out on the
  // next tick, which only runs while the tab is visible: a tab restored or
  // opened in the background has not been seen, so it records nothing.
  const opening = useRef<UsageLocation | null>(null);

  // moveTo closes the current place's time and opens the next.
  const moveTo = useRef((next: UsageLocation) => {
    const prev = where.current;
    if (prev && sameLocation(prev, next)) return;
    flush.current();
    where.current = next;
    opening.current = !config.current || (next.area === 'summary' && next.refId) ? next : null;
  });

  const flush = useRef((keepalive = false) => {
    const loc = where.current;
    const seconds = pending.current;
    if (!loc || seconds <= 0) return;
    pending.current = 0;
    send.current(loc, seconds, keepalive);
  });

  // Counting, input and page-lifecycle listeners: set up once while enabled.
  useEffect(() => {
    if (!active) return;
    const doFlush = flush.current;
    lastInput.current = Date.now();
    const onInput = () => {
      lastInput.current = Date.now();
    };
    // Hidden: send what was counted. Shown again: bringing a tab to the front
    // is itself a sign of someone there, even before they touch the page.
    const onHide = () => {
      if (document.visibilityState === 'hidden') doFlush(true);
      else lastInput.current = Date.now();
    };
    const onPageHide = () => doFlush(true);

    for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, onInput, { passive: true });
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);

    const timer = window.setInterval(() => {
      if (stopped.current || document.visibilityState !== 'visible') return;
      // The place can change without the path changing: the business view's
      // project switcher, a summary finishing loading, the Ask side panel.
      moveTo.current(locate(path.current));
      if (opening.current) {
        send.current(opening.current, 0);
        opening.current = null;
      }
      const cfg = config.current;
      if (!cfg) {
        if (configRetryAt.current && Date.now() >= configRetryAt.current && where.current) {
          configRetryAt.current = 0;
          send.current(where.current, 0);
        }
      } else if (Date.now() - lastInput.current > cfg.idle_seconds * 1000) {
        return;
      }
      pending.current += 1;
      if (cfg && pending.current >= cfg.heartbeat_seconds) doFlush();
    }, TICK_MS);

    return () => {
      window.clearInterval(timer);
      for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, onInput);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      doFlush(true);
    };
  }, [active]);

  // A new path is a new place at once, without waiting for the next tick.
  useEffect(() => {
    path.current = pathname;
    if (active) moveTo.current(locate(pathname));
  }, [active, pathname]);

  return null;
}
