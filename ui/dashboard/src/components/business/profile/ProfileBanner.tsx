'use client';

// A slim banner across the top of every business-view screen while the
// person has no profile — none, half done, or put off with "Not now" — so
// Ask and their bots can answer for them (#555). Never on the profile page
// itself.
//
// Closing it hides it on this browser for a week; after that, if there is
// still no profile, it is back. Closing a profile that was never started also
// records `skipped`, as the full view's "Not now" does, so that view's
// first-run dialog is not asked either. The close is remembered per person,
// so a colleague on the same browser still sees theirs.
//
// The chat screens fill the window, so the banner publishes its height as
// --dbx-b-banner-h and they leave room for it.

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { IconUserCircle, IconX } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { businessRoutes } from '@/lib/business/routes';
import { MISSING, userProfileApi, type Profile } from '@/lib/user-profile-api';

/** How long a close keeps the banner away. */
export const BANNER_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

const closedKey = (subject: string) => `dbx_b_profile_banner_closed:${subject}`;

/** Whether [subject] closed the banner on this browser within the last week. */
export function closedRecently(subject: string, now = Date.now()): boolean {
  try {
    const at = Number(window.localStorage.getItem(closedKey(subject)));
    return Number.isFinite(at) && at > 0 && now - at < BANNER_QUIET_MS;
  } catch {
    return false;
  }
}

function rememberClosed(subject: string) {
  try {
    window.localStorage.setItem(closedKey(subject), String(Date.now()));
  } catch {
    // Private windows and blocked storage: it is closed for this visit only.
  }
}

export function ProfileBanner() {
  const pathname = usePathname() ?? '';
  const { me, isAnonymous } = useBusiness();
  const subject = me?.sub ?? (isAnonymous ? 'deployment' : null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [closedNow, setClosedNow] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const onProfilePage = pathname === businessRoutes.profile || pathname.startsWith(`${businessRoutes.profile}/`);
  const settled = profile?.status === 'accepted';

  // Read again on each screen until there is a profile: setting one up on
  // the profile page has to take the banner away on the way back.
  useEffect(() => {
    if (settled) return;
    let cancelled = false;
    userProfileApi
      .get()
      .then((p) => {
        if (!cancelled) setProfile(p === MISSING ? null : p);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname, settled]);

  const visible = Boolean(profile && !settled && subject && !closedNow && !onProfilePage && !closedRecently(subject));

  useEffect(() => {
    const root = document.documentElement;
    const el = box.current;
    if (!visible || !el) {
      root.style.removeProperty('--dbx-b-banner-h');
      return;
    }
    const publish = () => root.style.setProperty('--dbx-b-banner-h', `${el.offsetHeight}px`);
    publish();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(publish) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty('--dbx-b-banner-h');
    };
  }, [visible]);

  if (!visible || !profile || !subject) return null;

  const close = () => {
    setClosedNow(true);
    rememberClosed(subject);
    if (profile.status === 'none' || profile.status === 'pending') {
      userProfileApi.skip().then(setProfile).catch(() => {});
    }
  };

  return (
    <div
      ref={box}
      role="region"
      aria-label="Your profile"
      data-testid="b-profile-banner"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        padding: '9px clamp(14px, 2.5vw, 28px)',
        background: 'var(--dbx-accent-soft)',
        borderBottom: '1px solid var(--dbx-border-default)',
        color: 'var(--dbx-text-primary)',
        fontSize: 13.5,
      }}
    >
      <IconUserCircle size={18} aria-hidden style={{ flexShrink: 0, color: 'var(--dbx-accent)' }} />
      <span style={{ flex: '1 1 260px', minWidth: 0, lineHeight: 1.45 }}>
        Your profile isn&apos;t set up. Tell us about your work and the Assistant and your bots will answer for you.
      </span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 'auto' }}>
        <Link
          href={businessRoutes.profile}
          data-testid="b-profile-banner-open"
          className="dbx-b-btn dbx-b-btn-primary"
          style={{ height: 32, padding: '0 12px' }}
        >
          Set up
        </Link>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          title="Close"
          data-testid="b-profile-banner-close"
          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, border: 'none', borderRadius: 'var(--dbx-radius)', background: 'transparent', color: 'var(--dbx-text-secondary)', cursor: 'pointer' }}
        >
          <IconX size={16} />
        </button>
      </div>
    </div>
  );
}

export default ProfileBanner;
