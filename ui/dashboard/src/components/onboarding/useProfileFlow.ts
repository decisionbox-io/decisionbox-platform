'use client';

// useProfileFlow is the three-step profile flow without its look: the state,
// and what each step's button writes and in which order.
//
//   1. Who you are            → PUT  /me/profile/answers
//   2. Calibrate on real work → GET  /me/profile/calibration, PUT the picks
//   3. Confirm                → POST /me/profile/draft, then /accept
//
// Two presentations run it: ProfileWizard in the full view (Mantine) and the
// business view's own (#555), which has no Mantine and its own light and dark.
// The writes live here, once, because two copies of them is how the full
// view's first-run modal and its settings page drifted apart before.

import { useCallback, useState } from 'react';
import {
  shownDerived,
  userProfileApi,
  type CalibrationSet,
  type Pick,
  type Profile,
  type Stated,
} from '@/lib/user-profile-api';

export interface ProfileFlowOptions {
  profile: Profile;
  projectId?: string;
  // calibrationOnly is the deferred step-2 offer: a profile that was accepted
  // when the deployment had nothing to calibrate against, now being offered
  // the step it was owed.
  calibrationOnly?: CalibrationSet;
  initialStep?: number;
  onFinished: (p: Profile) => void;
}

export function useProfileFlow({ profile, projectId, calibrationOnly, initialStep, onFinished }: ProfileFlowOptions) {
  const [step, setStep] = useState(calibrationOnly ? 1 : (initialStep ?? 0));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [stated, setStated] = useState<Stated>(() => ({ ...profile.stated }));
  const [calibration, setCalibration] = useState<CalibrationSet | null>(calibrationOnly ?? null);
  const [picks, setPicks] = useState<Pick[]>(() => profile.calibration?.picks ?? []);
  const [derivedProfile, setDerivedProfile] = useState<Profile>(profile);
  const [summary, setSummary] = useState(shownDerived(profile)?.summary ?? '');
  const [tags, setTags] = useState<string[]>(shownDerived(profile)?.tags ?? []);

  const generate = useCallback(async () => {
    // POST /draft always resolves: a failure arrives as derived.unavailable,
    // and the summary step explains it in the person's terms.
    const p = await userProfileApi.draft();
    setDerivedProfile(p);
    const shown = shownDerived(p);
    setSummary(shown?.summary ?? '');
    setTags(shown?.tags ?? []);
  }, []);

  // Building the calibration set costs one metered call for the example
  // questions and creates a draft, so it happens when somebody ASKS for step
  // 2 — never on mount. Loading it for anyone who merely opened their profile
  // would charge a tenant for a page view and leave a `pending` record that
  // pops the first-run prompt everywhere they go next.
  const loadCalibration = useCallback(async (): Promise<CalibrationSet> => {
    const set = await userProfileApi.calibration(projectId);
    setCalibration(set);
    if (set.picks?.length) setPicks(set.picks);
    return set;
  }, [projectId]);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  const goToCalibration = useCallback(
    () =>
      run(async () => {
        await userProfileApi.saveAnswers(stated);
        const set = await loadCalibration();
        // An unavailable step is skipped rather than shown empty — and the
        // flow still reaches step 3, which is the requirement.
        setStep(set.available ? 1 : 2);
        if (!set.available) await generate();
      }),
    [run, stated, loadCalibration, generate],
  );

  const goToConfirm = useCallback(
    () =>
      run(async () => {
        if (picks.length > 0) await userProfileApi.savePicks(picks);
        await generate();
        setStep(2);
      }),
    [run, picks, generate],
  );

  // finishCalibrationOnly is the deferred offer's only action: record the
  // picks against the already-accepted profile and regenerate the summary now
  // that there is real content behind it.
  const finishCalibrationOnly = useCallback(
    () =>
      run(async () => {
        if (picks.length > 0) await userProfileApi.savePicks(picks);
        await generate();
        onFinished(await userProfileApi.accept({}));
      }),
    [run, picks, generate, onFinished],
  );

  const finish = useCallback(
    () =>
      run(async () => {
        onFinished(await userProfileApi.accept({ summary, tags }));
      }),
    [run, summary, tags, onFinished],
  );

  const regenerate = useCallback(
    () =>
      run(async () => {
        // Answers first, so the rewrite is written from what is on screen
        // rather than from whatever was last saved.
        await userProfileApi.saveAnswers(stated);
        await generate();
      }),
    [run, stated, generate],
  );

  // Jumping to a step cannot run the writes the Continue buttons do, so the
  // one that needs something loaded fetches it on arrival instead.
  const jumpTo = useCallback(
    async (target: number) => {
      setError('');
      if (target === 1 && !calibration) {
        setBusy(true);
        try {
          await loadCalibration();
        } catch (e) {
          setError((e as Error).message);
          setBusy(false);
          return;
        }
        setBusy(false);
      }
      setStep(target);
    },
    [calibration, loadCalibration],
  );

  return {
    step,
    setStep,
    busy,
    error,
    stated,
    setStated,
    calibration,
    picks,
    setPicks,
    derivedProfile,
    summary,
    setSummary,
    tags,
    setTags,
    goToCalibration,
    goToConfirm,
    finishCalibrationOnly,
    finish,
    regenerate,
    jumpTo,
  };
}
