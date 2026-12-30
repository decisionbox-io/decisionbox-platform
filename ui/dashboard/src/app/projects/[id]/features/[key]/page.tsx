'use client';

/**
 * Dynamic feature-upgrade route.
 *
 *   /projects/{id}/features/{key}
 *
 * Deep-linkable destination for a gated feature the deployment isn't entitled
 * to. The nav points non-entitled feature items here; the page renders the
 * registry-driven upgrade panel for {key}. Project-scoped so the shell keeps the
 * project nav and the panel can offer a "back to project" link.
 *
 * Two guards protect against mislabelling:
 *   - if the feature is actually available (a stale/bookmarked link after the
 *     plan changed), redirect to the real feature route rather than showing a
 *     false "not on your plan" page;
 *   - if it's an admin-only feature and the viewer isn't an admin, show an
 *     access-denied state (a role concern) rather than an upgrade page (a plan
 *     concern) — admin-only features aren't probed for non-admins, so `enabled`
 *     is false for them for a role reason, not a plan one.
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
  const { id, key } = useParams<{ id: string; key: string }>();
  const router = useRouter();
  const feature = useMemo(() => getFeature(key), [key]);
  const { enabled, loading } = useFeatureEnabled(key);
  const { isAdmin, loading: roleLoading } = useRole();
  const label = feature?.label ?? 'Upgrade';

  // Redirect to the real feature only once role is known and (for admin-only
  // features) the viewer is an admin — otherwise a non-admin would be bounced to
  // a page they can't use instead of seeing the access-denied state below.
  const willRedirect = !loading && !roleLoading && enabled && !!feature && (!feature.adminOnly || isAdmin);
  useEffect(() => {
    if (willRedirect && feature) {
      router.replace(feature.route(id));
    }
  }, [willRedirect, feature, id, router]);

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
