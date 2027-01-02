'use client';

// "Your profile" in the business view's settings: where it stands, and the
// way to the profile page (#512, #555). Hidden on an API that does not serve
// profiles yet — a row that leads to "not available" is a dead end.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { IconChevronRight } from '@tabler/icons-react';
import { businessRoutes } from '@/lib/business/routes';
import { MISSING, userProfileApi, type ProfileStatus } from '@/lib/user-profile-api';

/** One line on where a profile stands. */
export function profileStatusLine(status: ProfileStatus): string {
  switch (status) {
    case 'accepted':
      return 'Set up. The Assistant and your bots use it to answer for you.';
    case 'pending':
      return 'Started. Finish it so the Assistant and your bots can use it.';
    default:
      return 'Not set up. Tell us about your work and the Assistant and your bots will answer for you.';
  }
}

export function ProfileEntry() {
  const [status, setStatus] = useState<ProfileStatus | null>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let cancelled = false;
    userProfileApi
      .get()
      .then((p) => {
        if (cancelled) return;
        if (p === MISSING) setHidden(true);
        else setStatus(p.status);
      })
      // A failed read still offers the page, which says what went wrong.
      .catch(() => {
        if (!cancelled) setStatus('none');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (hidden) return null;
  return (
    <Link
      href={businessRoutes.profile}
      data-testid="b-settings-profile"
      style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', color: 'inherit', textDecoration: 'none' }}
    >
      <div style={{ flex: 1, fontSize: 14 }}>
        Your profile
        <div style={{ fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}>
          {status ? profileStatusLine(status) : 'Who you are and what you look after.'}
        </div>
      </div>
      <IconChevronRight size={16} style={{ color: 'var(--dbx-text-tertiary)' }} />
    </Link>
  );
}

export default ProfileEntry;
