'use client';

// Settings → Profile. The permanent home for the profile: the SAME three-step
// flow the first-run modal runs, hosted on a page instead of in a dialog,
// plus the two things only a permanent home needs — a status badge and
// deletion.
//
// It renders ProfileWizard rather than a second form of its own. The two used
// to be separate implementations, and they drifted exactly as you would
// expect: this page accepted a profile with an EMPTY summary, offered a
// "Rewrite with AI" button as the way to fill it in afterwards, and never
// offered the calibration step at all — so a profile set up here was written
// from a job title alone.
//
// It exists so a `skipped` record is never a dead end — "Not now" has to be
// safe to click, and it only is if the person can come back.
//
// A 404 from the endpoint means VERSION SKEW and nothing else (there is no
// enable flag and no licence entitlement for this feature), so the message
// says that rather than "unavailable on your plan", which would imply an
// upgrade that does not exist.

import { useCallback, useEffect, useState } from 'react';
import {
  Alert, Badge, Button, Card, Group, Loader, Modal, Stack, Text, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconInfoCircle, IconTrash } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { ProfileWizard } from '@/components/onboarding/ProfileWizard';
import { MISSING, userProfileApi, type Profile } from '@/lib/user-profile-api';

export default function ProfileSettingsPage() {
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = await userProfileApi.get();
      if (p === MISSING) {
        setMissing(true);
        return;
      }
      setProfile(p);
    } catch (e) {
      notifications.show({ color: 'red', message: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = useCallback(async () => {
    setBusy(true);
    try {
      await userProfileApi.remove();
      setConfirmDelete(false);
      notifications.show({ color: 'green', message: 'Profile deleted.' });
      await load();
    } catch (e) {
      notifications.show({ color: 'red', message: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }, [load]);

  if (loading) {
    return (
      <Shell>
        <Group justify="center" py="xl">
          <Loader />
        </Group>
      </Shell>
    );
  }

  if (missing) {
    return (
      <Shell>
        <Stack gap="md">
          <Title order={2}>Profile</Title>
          <Alert variant="light" color="gray" icon={<IconInfoCircle size={18} />} data-testid="profile-missing">
            This deployment&apos;s API does not serve profiles yet. It will once the
            API has been updated to this release.
          </Alert>
        </Stack>
      </Shell>
    );
  }

  const deployment = profile?.scope === 'deployment';
  const hasProfile = profile != null && profile.status !== 'none';
  const accepted = profile?.status === 'accepted';

  return (
    <Shell>
      <Stack gap="lg">
        <Group justify="space-between" align="flex-start">
          <Stack gap={4}>
            <Title order={2}>{deployment ? "This deployment's profile" : 'Your profile'}</Title>
            <Text size="sm" c="dimmed">
              {deployment
                ? 'Authentication is off here, so everyone using this deployment shares this profile.'
                : 'What we know about your work, and what we use when we talk to you.'}
            </Text>
          </Stack>
          {hasProfile ? (
            <Badge variant="light" data-testid="profile-status">
              {profile.status}
            </Badge>
          ) : null}
        </Group>

        <Card withBorder radius="md" padding="lg">
          {profile ? (
            <ProfileWizard
              // Remounted per status so a delete, or a save that changes the
              // status, resets the flow rather than leaving the wizard on a
              // step that no longer exists.
              key={`${profile.subject}:${profile.status}`}
              profile={profile}
              // A settled profile opens on its summary: somebody coming back
              // to read what we think of them should not walk the form again.
              // An unfinished one opens at the start, which is where it is.
              initialStep={accepted ? 2 : 0}
              allowStepClick={accepted}
              allowRegenerate
              onFinished={(p) => {
                setProfile(p);
                notifications.show({ color: 'green', message: 'Profile saved.' });
              }}
            />
          ) : null}
        </Card>

        <Group justify="flex-start">
          <Button
            variant="subtle"
            color="red"
            leftSection={<IconTrash size={16} />}
            onClick={() => setConfirmDelete(true)}
            disabled={busy || !hasProfile}
            data-testid="profile-delete"
          >
            Delete my profile
          </Button>
        </Group>

        <Modal
          opened={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          title="Delete this profile?"
          centered
          data-testid="profile-delete-confirm"
        >
          <Stack gap="md">
            <Text size="sm">
              Your answers and the generated summary are deleted. Nothing else about
              your account changes, and you can set a profile up again at any time.
            </Text>
            <Group justify="flex-end">
              <Button variant="subtle" onClick={() => setConfirmDelete(false)} disabled={busy}>
                Keep it
              </Button>
              <Button color="red" onClick={() => void remove()} loading={busy} data-testid="profile-delete-confirmed">
                Delete
              </Button>
            </Group>
          </Stack>
        </Modal>
      </Stack>
    </Shell>
  );
}
