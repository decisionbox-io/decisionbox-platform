'use client';

// ProfileSummaryCard renders the generated profile, editable. Shared by the
// onboarding modal's confirm step and the settings page, so the thing somebody
// confirms and the thing they later edit are literally the same component.
//
// When there is no model-written summary it does NOT show an error: generation
// fails soft by design, so the card shows the reason in plain words and offers
// the person's own answers as the profile, which they can accept as-is or
// write themselves.

import { Alert, Stack, TagsInput, Textarea } from '@mantine/core';
import { IconInfoCircle, IconRefresh } from '@tabler/icons-react';
import {
  staleMessage,
  unavailableMessage,
  type Derived,
  type ProfileScope,
} from '@/lib/user-profile-api';

export interface ProfileSummaryCardProps {
  derived?: Derived;
  scope: ProfileScope;
  summary: string;
  tags: string[];
  onSummaryChange: (v: string) => void;
  onTagsChange: (v: string[]) => void;
  // stale says the stored summary was written from answers that have since
  // changed. Surfaced rather than hidden: the alternative is presenting a
  // summary that no longer describes the answers on the same screen.
  stale?: boolean;
  // withheld distinguishes the two reasons a summary wants rewriting. Telling
  // somebody their answers changed when nothing they wrote has changed is a
  // warning about something that did not happen.
  withheld?: boolean;
  disabled?: boolean;
}

export function ProfileSummaryCard({
  derived,
  scope,
  summary,
  tags,
  onSummaryChange,
  onTagsChange,
  stale,
  withheld,
  disabled,
}: ProfileSummaryCardProps) {
  const unavailable = derived?.unavailable;
  const deployment = scope === 'deployment';

  return (
    <Stack gap="md">
      {unavailable ? (
        <Alert
          variant="light"
          color="yellow"
          icon={<IconInfoCircle size={18} />}
          data-testid="summary-unavailable"
        >
          {unavailableMessage(unavailable)}
        </Alert>
      ) : null}

      {stale ? (
        <Alert
          variant="light"
          color="blue"
          icon={<IconRefresh size={18} />}
          data-testid="summary-stale"
        >
          {staleMessage(withheld)}
        </Alert>
      ) : null}

      <Textarea
        label={deployment ? "This deployment's profile" : 'Your profile'}
        description={
          deployment
            ? 'Everyone using this deployment shares this profile. Edit anything that is wrong.'
            : 'Edit anything that is wrong — this is what we will use when we talk to you.'
        }
        value={summary}
        onChange={(e) => onSummaryChange(e.currentTarget.value)}
        minRows={5}
        autosize
        disabled={disabled}
        data-testid="summary-input"
      />

      <TagsInput
        label="Areas"
        description="Short labels we can group by. Add or remove any."
        value={tags}
        onChange={onTagsChange}
        disabled={disabled}
        data-testid="tags-input"
      />
    </Stack>
  );
}

export default ProfileSummaryCard;
