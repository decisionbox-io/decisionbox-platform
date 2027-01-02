'use client';

// "One more thing" on the business view's Home (#555): a profile accepted
// before there was any finished analysis is offered step 2 alone once this
// project has some. Asked for only while it is owed — the calibration call
// builds a set with a metered model call the first time. "Not now" writes
// nothing: it is offered again next visit, as in the full view.
//
// A person with no profile at all is asked by the banner across the top of
// every screen (ProfileBanner) instead.
//
// Renders nothing on an API without profiles, and on any failure: a prompt
// is never worth an error on Home.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { SurfaceCard } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { MISSING, userProfileApi } from '@/lib/user-profile-api';

export function ProfilePrompt({ projectId }: { projectId: string }) {
  const [offered, setOffered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const p = await userProfileApi.get();
        if (cancelled || p === MISSING) return;
        if (p.status === 'accepted' && p.onboarding?.calibration_offer_pending) {
          const set = await userProfileApi.calibration(projectId);
          if (!cancelled && set.available) setOffered(true);
        }
      } catch {
        // Not offered this time; the next visit asks again.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (!offered) return null;
  return (
    <SurfaceCard testId="b-profile-prompt">
      <div>
        <div>
          <div style={{ fontSize: 15, lineHeight: '22px', fontWeight: 600 }}>One more thing</div>
          <p style={{ margin: '4px 0 0', fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
            There is finished analysis here now. Tell us which of it is yours and we will sharpen your profile.
          </p>
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <Link href={businessRoutes.profileCalibrate} data-testid="b-profile-prompt-open" className="dbx-b-btn dbx-b-btn-primary">
              Have a look
            </Link>
            <button
              type="button"
              data-testid="b-profile-prompt-later"
              onClick={() => setOffered(false)}
              className="dbx-b-btn dbx-b-btn-outline"
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </SurfaceCard>
  );
}

export default ProfilePrompt;
