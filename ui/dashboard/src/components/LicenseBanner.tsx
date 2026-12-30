'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Alert, Anchor } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { licenseApi, LicenseStatus, StatusReport } from '@/lib/license-api';

// LicenseBanner polls /api/v1/license once per minute and shows a
// global alert when the status is grace, expired-past-grace, or
// not-yet-valid. Active and missing render nothing — missing avoids
// spamming new community-OSS-equivalent deployments with a banner
// before they've configured a license, which is intentional.
//
// Mounted in the enterprise overlay's AppShell so every authenticated
// page surfaces the same banner. The polling interval is intentionally
// long (60s) — this is a status banner, not a real-time feed.
//
// Suppressed on /settings/license (the page already renders its own
// inline status alerts; showing both would duplicate the same
// messaging in adjacent rectangles).
export function LicenseBanner() {
  const pathname = usePathname();
  const [report, setReport] = useState<StatusReport | null>(null);
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    // Exponential backoff for transient (non-404) errors so a
    // brief outage doesn't silently disable the banner forever.
    // Caps at ~10 minutes between retries.
    let retryDelayMs = 60_000;
    const maxRetryDelayMs = 600_000;

    // Self-scheduling refresh: each iteration only schedules the next
    // tick after the current request settles, so a slow / hung GET
    // can never cause overlapping in-flight calls or out-of-order
    // setReport updates that overwrite a newer response with an older
    // one. Replaces the previous setInterval(refresh, 60_000) which
    // had no in-flight guard.
    //
    // Error handling distinguishes endpoint-missing from transient:
    //   - 404: the enterprise API isn't behind the proxy (community-
    //     OSS dashboard). Stop polling — every browser tab would
    //     otherwise hammer the proxy forever.
    //   - everything else (5xx, network, timeout): retry with
    //     exponential backoff up to 10 minutes. A transient blip,
    //     5xx during a deploy, or network hiccup recovers naturally
    //     without a full page reload.
    async function tick() {
      try {
        const r = await licenseApi.get();
        if (cancelled) return;
        setReport(r);
        setErrored(false);
        retryDelayMs = 60_000; // reset backoff on success
        timerId = setTimeout(tick, 60_000);
      } catch (err) {
        if (cancelled) return;
        setErrored(true);
        const status = (err as { status?: number }).status;
        if (status === 404) {
          // Endpoint isn't there. Stop polling.
          return;
        }
        // Transient — schedule a retry with backoff.
        timerId = setTimeout(tick, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, maxRetryDelayMs);
      }
    }
    void tick();

    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, []);

  // Hide on the dedicated license page — its inline alerts surface
  // the same messaging.
  if (pathname === '/settings/license') return null;
  if (errored || !report) return null;
  if (!shouldShow(report.status)) return null;

  return (
    <div style={{ padding: '12px 16px 0 16px' }}>
      {report.status === 'grace' && (
        <Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
          Your DecisionBox license expired {Math.max(-report.days_until_expiry, 0)} day{Math.max(-report.days_until_expiry, 0) === 1 ? '' : 's'} ago and is in its grace window — read/write still works for {Math.max(report.days_until_grace_end, 0)} more day{Math.max(report.days_until_grace_end, 0) === 1 ? '' : 's'} before the deployment drops to read-only mode.{' '}
          <Anchor href="mailto:sales@decisionbox.io">Contact sales</Anchor> to renew, or visit{' '}
          <Anchor component={Link} href="/settings/license">Settings → License</Anchor>.
        </Alert>
      )}
      {report.status === 'expired-past-grace' && (
        <Alert color="red" icon={<IconAlertTriangle size={16} />}>
          License expired. The system is in <strong>read-only mode</strong>. Install a renewed license at{' '}
          <Anchor component={Link} href="/settings/license">Settings → License</Anchor> to restore write access.
        </Alert>
      )}
      {report.status === 'not-yet-valid' && (
        <Alert color="blue" icon={<IconAlertTriangle size={16} />}>
          The installed license is not yet valid. It activates on{' '}
          {report.claims ? new Date(report.claims.nbf * 1000).toLocaleDateString() : 'a future date'}.
        </Alert>
      )}
    </div>
  );
}

function shouldShow(status: LicenseStatus): boolean {
  return status === 'grace' || status === 'expired-past-grace' || status === 'not-yet-valid';
}
