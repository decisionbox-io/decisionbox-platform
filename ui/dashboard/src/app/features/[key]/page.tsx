'use client';

/**
 * Top-level (deployment-scoped) feature-upgrade route.
 *
 *   /features/{key}
 *
 * Destination for deployment-level gated features that don't hang off a project
 * (Fine-Tuning). The project-scoped counterpart is
 * /projects/{id}/features/{key}. Same guards: redirect to the real feature when
 * it's actually available, access-denied for admin-only features viewed by a
 * non-admin, otherwise the registry-driven upgrade panel.
 */

import { useEffect, useMemo } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Alert, Group, Loader } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { getFeature } from '@/lib/features';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { useRole } from '@/lib/role';

export default function FeatureUpgradeRoute(): React.JSX.Element {
  const { key } = useParams<{ key: string }>();
  const router = useRouter();
  const feature = useMemo(() => getFeature(key), [key]);
  const { enabled, loading } = useFeatureEnabled(key);
  const { isAdmin, loading: roleLoading } = useRole();
  const label = feature?.label ?? 'Upgrade';

  // Redirect only deployment-scoped features (a project-scoped key here has no
  // project id → feature.route() would build /projects/undefined/...), and only
  // once role is known and — for admin-only features — the viewer is an admin,
  // so a non-admin sees the access-denied state rather than being bounced.
  const willRedirect =
    !loading && !roleLoading && enabled && !!feature && !feature.projectScoped && (!feature.adminOnly || isAdmin);
  useEffect(() => {
    if (willRedirect && feature) {
      router.replace(feature.route());
    }
  }, [willRedirect, feature, router]);

  if (loading || roleLoading || willRedirect) {
    return (
      <Shell breadcrumb={[{ label }]}>
        <Group justify="center" mt="xl">
          <Loader />
        </Group>
      </Shell>
    );
  }

  if (feature?.adminOnly && !isAdmin) {
    return (
      <Shell breadcrumb={[{ label }]}>
        <Alert color="red" icon={<IconLock size={16} />}>
          Access denied. {label} requires the admin role.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell breadcrumb={[{ label }]}>
      <FeatureUpgrade featureKey={key} />
    </Shell>
  );
}
