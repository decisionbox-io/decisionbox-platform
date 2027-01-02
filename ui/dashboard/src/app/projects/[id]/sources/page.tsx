'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Alert, Group, Loader, Stack, Text } from '@mantine/core';
import { IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import KnowledgeSourcesPanel from '@/components/projects/KnowledgeSourcesPanel';
import { api, Project } from '@/lib/api';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';

export default function KnowledgeSourcesPage() {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  // Plan/license gate — show the upgrade page instead of mounting the panel
  // (whose fetch would dead-end at the unregistered route) when not entitled.
  const { enabled: sourcesEnabled, loading: capsLoading } = useFeatureEnabled('knowledge-sources');
  // Every panel route needs the knowledge.upload permission (member by
  // default); a role without it gets 403 from all of them (so the capability
  // probe still reports the route present/entitled). Show an access-denied
  // state rather than a panel that only 403s.
  const { can, loading: roleLoading } = usePermissions();
  const mayContribute = can('knowledge.upload', 'member');

  useEffect(() => {
    let cancelled = false;
    api.getProject(id)
      .then((p) => { if (!cancelled) setProject(p); })
      .catch(() => {})
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [id]);

  if (loading || capsLoading || roleLoading) {
    return <Shell><Group justify="center" mt="xl"><Loader /></Group></Shell>;
  }

  if (!sourcesEnabled) {
    return (
      <Shell>
        <FeatureUpgrade featureKey="knowledge-sources" />
      </Shell>
    );
  }

  if (!mayContribute) {
    return (
      <Shell>
        <Alert color="red" icon={<IconLock size={16} />}>
          Access denied. Your role cannot add to the knowledge base.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="md">
        <KnowledgeSourcesPanel
          projectId={id}
          variant="page"
          intro={(
            <Text c="dimmed" size="sm">
              Attach company docs, glossaries, runbooks, or website URLs to
              {' '}<strong>{project?.name}</strong>. The AI uses them as additional
              context during discovery, insight generation, recommendations, and Ask.
            </Text>
          )}
        />
      </Stack>
    </Shell>
  );
}
