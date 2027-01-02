'use client';

// OnboardingGate decides whether to show the onboarding modal at all, and is
// mounted once in the root layout beside <ChatDrawer/> so no page has to know
// about it.
//
// It costs one GET /api/v1/me/profile per page load — the same shape and cost
// the user menu already pays for /api/v1/me.
//
// It renders NOTHING in three cases, and the three are different:
//
//   - the endpoint 404s          → version skew (an older API, or a cloud
//                                  image built before the plugin shipped).
//                                  Not "the feature is off": there is no off.
//   - status "accepted"          → done.
//   - status "skipped"           → dismissed. This is what makes "is not asked
//                                  again on every visit" true, and it is why
//                                  every exit from the modal writes `skipped`.
//
// It OPENS on "none" and on "pending". Pending is a resumed draft: closing the
// tab mid-flow leaves one, and the next visit offers to finish it with the
// answers already in the fields. That is bounded, because one click on
// "Not now" ends it for good.
//
// It also handles the deferred calibration offer: a profile accepted on a
// deployment that had no completed run carries `calibration_offer_pending`, and
// the first time that person opens a project which now HAS one, step 2 alone is
// offered. Bounded to that state deliberately — spending a request on the
// calibration endpoint from every page load would be a waste on every
// deployment where the answer is "nothing yet".

import { useCallback, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  MISSING,
  userProfileApi,
  type CalibrationSet,
  type Profile,
} from '@/lib/user-profile-api';
import { isBusinessPath } from '@/lib/business/routes';
import { OnboardingModal } from './OnboardingModal';

// projectIdFromPath pulls the project id out of /projects/{id}/... so the
// deferred offer can name the project the person is actually looking at.
export function projectIdFromPath(pathname: string | null): string | undefined {
  if (!pathname) return undefined;
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  return m ? m[1] : undefined;
}

export function OnboardingGate() {
  const pathname = usePathname();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [open, setOpen] = useState(false);
  // deferredOffer is the step-2-only flow. Null means "not offering it".
  const [deferredOffer, setDeferredOffer] = useState<CalibrationSet | null>(null);
  const [checked, setChecked] = useState(false);

  const load = useCallback(async () => {
    try {
      const p = await userProfileApi.get();
      if (p === MISSING) {
        setProfile(null);
        return;
      }
      setProfile(p);
      if (p.status === 'none' || p.status === 'pending') {
        setOpen(true);
      }
    } catch {
      // A transient failure must not wall the product. Render nothing; the
      // next page load asks again.
      setProfile(null);
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The deferred offer, once, when all three conditions hold: the profile is
  // accepted, it still owes step 2, and the person is looking at a project.
  const projectId = projectIdFromPath(pathname);
  const business = isBusinessPath(pathname ?? '');
  useEffect(() => {
    if (!checked || !profile || open || deferredOffer || business) return;
    if (profile.status !== 'accepted') return;
    if (!profile.onboarding?.calibration_offer_pending) return;
    if (!projectId) return;
    let cancelled = false;
    void (async () => {
      try {
        const set = await userProfileApi.calibration(projectId);
        if (!cancelled && set.available) {
          setDeferredOffer(set);
          setOpen(true);
        }
      } catch {
        // Silently not offered. It will be offered again on the next visit,
        // which is the right outcome for a transient failure.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [checked, profile, open, deferredOffer, projectId, business]);

  // The business view asks with a card on its Home instead (ProfilePrompt):
  // its own look, and never a dialog in the way.
  if (!open || !profile || business) return null;

  return (
    <OnboardingModal
      opened={open}
      profile={profile}
      projectId={projectId}
      calibrationOnly={deferredOffer ?? undefined}
      onFinished={(p) => {
        setProfile(p);
        setOpen(false);
        setDeferredOffer(null);
      }}
      onDismissed={(p) => {
        if (p) setProfile(p);
        setOpen(false);
        setDeferredOffer(null);
      }}
    />
  );
}

export default OnboardingGate;
