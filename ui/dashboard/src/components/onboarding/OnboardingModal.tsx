'use client';

// OnboardingModal is the first-run HOST for ProfileWizard — the modal chrome,
// the title, and the one thing that is genuinely modal-only: dismissing.
//
// The flow itself lives in ProfileWizard, because Settings → Profile runs the
// same three steps and two copies of them is how they drifted apart: the
// settings page grew a flow that accepted a profile with an empty summary and
// never offered step 2 at all.
//
// It is a dismissible MODAL and not a page with a redirect, deliberately:
// "never blocking the product" is a requirement, and an interception is the
// one shape that blocks it.
//
// Every exit except Finish writes `skipped` — the X, Escape and "Not now"
// alike. That is what makes "is not asked again on every visit" true. Closing
// the TAB mid-flow writes nothing, so the draft stays `pending` and the next
// visit offers to finish it with the answers still in the fields.
//
// The no-auth deployment gets DIFFERENT copy, not softer copy, driven by the
// server's `scope`. A UI must not promise a personal profile it cannot keep,
// and on a deployment with authentication off every visitor shares one record.

import { useCallback, useMemo } from 'react';
import { Modal } from '@mantine/core';
import { userProfileApi, type CalibrationSet, type Profile } from '@/lib/user-profile-api';
import { ProfileWizard } from './ProfileWizard';

export interface OnboardingModalProps {
  opened: boolean;
  profile: Profile;
  projectId?: string;
  // calibrationOnly turns this into the deferred step-2 offer: a profile that
  // was accepted when the deployment had nothing to calibrate against, now
  // being offered the step it was owed.
  calibrationOnly?: CalibrationSet;
  onFinished: (p: Profile) => void;
  onDismissed: (p?: Profile) => void;
}

export function OnboardingModal({
  opened,
  profile,
  projectId,
  calibrationOnly,
  onFinished,
  onDismissed,
}: OnboardingModalProps) {
  const deployment = profile.scope === 'deployment';

  const title = useMemo(() => {
    if (calibrationOnly) return 'One more thing';
    if (profile.status === 'pending') return 'Finish setting up your profile';
    return deployment ? 'Set up this deployment' : 'Welcome to DecisionBox';
  }, [calibrationOnly, profile.status, deployment]);

  // dismiss writes `skipped`, which is what stops the modal reappearing on
  // every visit. A failure still closes it: refusing to go away would be worse
  // than asking again tomorrow.
  const dismiss = useCallback(async () => {
    if (calibrationOnly) {
      // The deferred offer is not onboarding: writing `skipped` here would
      // un-accept an accepted profile, which the server refuses anyway.
      onDismissed();
      return;
    }
    try {
      const p = await userProfileApi.skip();
      onDismissed(p);
    } catch {
      onDismissed();
    }
  }, [calibrationOnly, onDismissed]);

  return (
    <Modal
      opened={opened}
      onClose={() => void dismiss()}
      title={title}
      // xl, not lg: the stepper's third description ("Review and save") was
      // clipped against the scrollbar at lg, and step 2 puts a three-way
      // control to the right of a finding that can run to two lines.
      size="xl"
      centered
      closeOnClickOutside={false}
      closeButtonProps={{ 'aria-label': 'Close onboarding' }}
      data-testid="onboarding-modal"
    >
      <ProfileWizard
        profile={profile}
        projectId={projectId}
        calibrationOnly={calibrationOnly}
        onFinished={onFinished}
        secondary={{
          label: 'Not now',
          onClick: () => void dismiss(),
          testId: 'onboarding-not-now',
        }}
      />
    </Modal>
  );
}

export default OnboardingModal;
