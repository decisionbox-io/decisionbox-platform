'use client';

// ProfileWizard is THE three-step profile flow. One copy, two hosts:
//
//   1. Who you are            → PUT  /me/profile/answers
//   2. Calibrate on real work → GET  /me/profile/calibration, PUT the picks
//   3. Confirm                → POST /me/profile/draft, then /accept
//
// The first-run modal wraps it in a <Modal> and adds "Not now"; Settings →
// Profile renders it on the page and adds Delete. The state and what each
// button writes, in which order, live in useProfileFlow — shared with the
// business view's own presentation — because the two hosts having their own
// copy is how they drifted apart: the settings
// page grew a flow that accepted a profile with an empty summary and never
// offered step 2 at all.
//
// What the hosts are allowed to differ on is deliberately small: where it
// opens, whether the steps can be clicked, whether a rewrite is offered, and
// what the secondary button does.

import {
  Alert, Button, Group, Loader, SegmentedControl, Select, Stack, Stepper,
  Text, TextInput, Textarea, Autocomplete, TagsInput,
} from '@mantine/core';
import { IconAlertTriangle, IconRefresh } from '@tabler/icons-react';
import {
  DEFAULT_LANGUAGE,
  DETAIL_LEVEL_OPTIONS,
  FUNCTION_SUGGESTIONS,
  languageOptionsFor,
  shownDerived,
  type CalibrationSet,
  type DetailLevel,
  type Profile,
  type Stated,
} from '@/lib/user-profile-api';
import { CalibrationStep } from './CalibrationStep';
import { ProfileSummaryCard } from './ProfileSummaryCard';
import { useProfileFlow } from './useProfileFlow';

export interface ProfileWizardProps {
  profile: Profile;
  projectId?: string;
  // calibrationOnly turns this into the deferred step-2 offer: a profile that
  // was accepted when the deployment had nothing to calibrate against, now
  // being offered the step it was owed.
  calibrationOnly?: CalibrationSet;
  onFinished: (p: Profile) => void;
  // Where to open. A settled profile revisited from Settings opens on its
  // summary — somebody coming back to read what we think of them should not
  // have to walk the form again.
  initialStep?: number;
  // The host's own exit, beside Continue. The modal's "Not now" writes
  // `skipped`; the page has none, because leaving a page is already an exit.
  secondary?: { label: string; onClick: () => void; testId?: string };
  // Jump between steps instead of walking them. Only meaningful once there is
  // a profile to jump around in.
  allowStepClick?: boolean;
  // Offer "Rewrite with AI" on the summary step. The first run has nothing to
  // rewrite — the summary it shows was just written.
  allowRegenerate?: boolean;
}

export function ProfileWizard({
  profile,
  projectId,
  calibrationOnly,
  onFinished,
  initialStep,
  secondary,
  allowStepClick,
  allowRegenerate,
}: ProfileWizardProps) {
  const deployment = profile.scope === 'deployment';
  const {
    step, setStep, busy, error, stated, setStated, calibration, picks, setPicks,
    derivedProfile, summary, setSummary, tags, setTags,
    goToCalibration, goToConfirm, finishCalibrationOnly, finish, regenerate, jumpTo,
  } = useProfileFlow({ profile, projectId, calibrationOnly, initialStep, onFinished });

  const field = <K extends keyof Stated>(key: K) => ({
    value: (stated[key] ?? '') as string,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setStated((s) => ({ ...s, [key]: e.currentTarget.value })),
  });

  const secondaryButton = secondary ? (
    <Button
      variant="subtle"
      onClick={secondary.onClick}
      disabled={busy}
      data-testid={secondary.testId}
    >
      {secondary.label}
    </Button>
  ) : <span />;

  return (
    <Stack gap="lg">
      {error ? (
        <Alert variant="light" color="red" icon={<IconAlertTriangle size={18} />} data-testid="onboarding-error">
          {error}
        </Alert>
      ) : null}

      {calibrationOnly ? (
        <Stack gap="md">
          <Text size="sm">
            There is finished analysis here now. Tell us which of it is yours and we
            will sharpen your profile.
          </Text>
          <CalibrationStep set={calibrationOnly} picks={picks} onChange={setPicks} />
          <Group justify="space-between">
            {secondaryButton}
            <Button onClick={() => void finishCalibrationOnly()} loading={busy} data-testid="onboarding-finish">
              Save
            </Button>
          </Group>
        </Stack>
      ) : (
        <>
          <Stepper
            active={step}
            size="sm"
            // A first run walks the steps in order — there is nothing ahead
            // to look at yet. A settled profile being revisited has all three
            // behind it, so all three are reachable.
            allowNextStepsSelect={Boolean(allowStepClick)}
            onStepClick={allowStepClick ? (n) => void jumpTo(n) : undefined}
          >
            <Stepper.Step label="About you" description={deployment ? 'This deployment' : 'Your work'} />
            <Stepper.Step label="Your area" description="Real findings" />
            <Stepper.Step label="Confirm" description="Review and save" />
          </Stepper>

          {step === 0 ? (
            <Stack gap="md">
              {/* Lead with the human sentence. The authentication caveat is
                  true and has to be said, but opening on it is what made
                  this screen read as a systems form. */}
              <Stack gap={2}>
                <Text size="sm">
                  {deployment
                    ? 'Tell us what this deployment is used for and we will lead with what matters. Every field is optional.'
                    : 'A couple of questions so we lead with what matters to you. Every field is optional, and you can change all of it later.'}
                </Text>
                {deployment ? (
                  <Text size="xs" c="dimmed">
                    Authentication is off here, so everyone using this deployment shares one profile.
                  </Text>
                ) : null}
              </Stack>
              <TextInput
                label={deployment ? 'Whose work is this for' : 'Your role or title'}
                placeholder={deployment ? 'Supply chain team' : 'Head of Supply Chain'}
                data-testid="role-title"
                {...field('role_title')}
              />
              <Autocomplete
                label="Business function"
                description="Type anything — these are only suggestions."
                placeholder="Commercial"
                data={FUNCTION_SUGGESTIONS}
                value={stated.function ?? ''}
                onChange={(v) => setStated((s) => ({ ...s, function: v }))}
                data-testid="function"
              />
              {/* Placeholders, because three empty boxes in a row with no
                  example is a question nobody knows the shape of the answer
                  to. Comma-separated: Mantine splits a pasted list on the
                  commas, so one paste fills the field. */}
              <TagsInput
                label="Areas you work in"
                description="Type or paste a few, separated by commas."
                placeholder={deployment ? 'churn, pricing, logistics' : 'churn, pricing'}
                value={stated.areas ?? []}
                onChange={(v) => setStated((s) => ({ ...s, areas: v }))}
                data-testid="areas"
              />
              <TagsInput
                label="Decisions you make"
                placeholder="which plans to retire, where to put the budget"
                value={stated.decisions ?? []}
                onChange={(v) => setStated((s) => ({ ...s, decisions: v }))}
                data-testid="decisions"
              />
              <TagsInput
                label="Numbers you watch"
                placeholder="churn rate, ARPU, margin"
                value={stated.metrics ?? []}
                onChange={(v) => setStated((s) => ({ ...s, metrics: v }))}
                data-testid="metrics"
              />
              <Textarea
                label="What do you want out of DecisionBox?"
                placeholder="Fewer surprises in the weekly review."
                autosize
                minRows={2}
                data-testid="goals"
                {...field('goals')}
              />
              <Stack gap={4}>
                <Text size="sm" fw={500}>
                  How much detail do you want?
                </Text>
                <SegmentedControl
                  data={DETAIL_LEVEL_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                  value={stated.detail_level ?? 'standard'}
                  onChange={(v) => setStated((s) => ({ ...s, detail_level: v as DetailLevel }))}
                  data-testid="detail-level"
                />
                <Text size="xs" c="dimmed">
                  {DETAIL_LEVEL_OPTIONS.find((o) => o.value === (stated.detail_level ?? 'standard'))?.hint}
                </Text>
              </Stack>
              <Stack gap={4}>
                {/* A Select, not a SegmentedControl: this is the same
                    twenty-language list a project's output-language setting
                    offers, and twenty choices in a horizontal control is a
                    row nobody can read. Searchable for the same reason.
                    The label is the component's own, so it is bound to the
                    input rather than sitting next to it. */}
                <Select
                  label="Language"
                  data={languageOptionsFor(stated.language)}
                  value={stated.language ?? DEFAULT_LANGUAGE}
                  onChange={(v) => setStated((s) => ({ ...s, language: v ?? DEFAULT_LANGUAGE }))}
                  searchable
                  allowDeselect={false}
                  comboboxProps={{ withinPortal: true }}
                  data-testid="language"
                />
              </Stack>
              <Group justify="space-between">
                {secondaryButton}
                <Button onClick={() => void goToCalibration()} loading={busy} data-testid="onboarding-next">
                  Continue
                </Button>
              </Group>
            </Stack>
          ) : null}

          {step === 1 ? (
            <Stack gap="md">
              {calibration ? (
                <CalibrationStep set={calibration} picks={picks} onChange={setPicks} />
              ) : (
                <Group justify="center">
                  <Loader size="sm" />
                </Group>
              )}
              <Group justify="space-between">
                <Button variant="subtle" onClick={() => setStep(0)} disabled={busy}>
                  Back
                </Button>
                <Button onClick={() => void goToConfirm()} loading={busy} data-testid="onboarding-next">
                  Continue
                </Button>
              </Group>
            </Stack>
          ) : null}

          {step === 2 ? (
            <Stack gap="md">
              {allowRegenerate ? (
                <Group justify="flex-end">
                  <Button
                    variant="light"
                    size="xs"
                    leftSection={<IconRefresh size={14} />}
                    onClick={() => void regenerate()}
                    loading={busy}
                    data-testid="profile-regenerate"
                  >
                    Rewrite with AI
                  </Button>
                </Group>
              ) : null}
              <ProfileSummaryCard
                derived={shownDerived(derivedProfile)}
                scope={profile.scope}
                summary={summary}
                tags={tags}
                onSummaryChange={setSummary}
                onTagsChange={setTags}
                stale={derivedProfile.stale}
                withheld={derivedProfile.summary_withheld}
                disabled={busy}
              />
              <Group justify="space-between">
                {step === 2 && !secondary ? (
                  <Button variant="subtle" onClick={() => void jumpTo(1)} disabled={busy}>
                    Back
                  </Button>
                ) : secondaryButton}
                <Button onClick={() => void finish()} loading={busy} data-testid="onboarding-finish">
                  Save my profile
                </Button>
              </Group>
            </Stack>
          ) : null}
        </>
      )}
    </Stack>
  );
}

export default ProfileWizard;
