'use client';

// Gate for the entire /finetuning/* section (datasets, jobs, models, new).
// Fine-Tuning is a deployment-scoped, admin-only feature; the top-level
// /finetuning route server-redirects to /finetuning/datasets, so guarding here
// in one layout covers every entry (nav click, direct URL, bookmark) without
// repeating the check in four pages. When available it just renders the pages
// (which draw their own Shell); otherwise it shows the upgrade / access-denied
// state in the Shell.

import type { ReactNode } from 'react';
import { Alert, Group, Loader } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { useRole } from '@/lib/role';

export default function FineTuningLayout({ children }: { children: ReactNode }) {
  const { enabled, loading } = useFeatureEnabled('fine-tuning');
  const { isAdmin, loading: roleLoading } = useRole();

  if (loading || roleLoading) {
    return (
      <Shell>
        <Group justify="center" mt="xl">
          <Loader />
        </Group>
      </Shell>
    );
  }
  if (!isAdmin) {
    return (
      <Shell>
        <Alert color="red" icon={<IconLock size={16} />}>
          Access denied. Fine-Tuning requires the admin role.
        </Alert>
      </Shell>
    );
  }
  if (!enabled) {
    return (
      <Shell>
        <FeatureUpgrade featureKey="fine-tuning" />
      </Shell>
    );
  }
  return <>{children}</>;
}
