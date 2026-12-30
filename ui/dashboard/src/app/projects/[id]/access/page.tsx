'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Badge, Button, Card, Group, Loader, MultiSelect, Stack, Text, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconShieldLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { usePermissions } from '@/components/PermissionProvider';
import { rbacApi } from '@/lib/rbac-api';

// Project access editor (advanced RBAC, #321): restrict a sensitive project
// (e.g. HR data) to specific roles. Empty selection = open to every role.
export default function ProjectAccessPage() {
  const params = useParams<{ id: string }>();
  const projectId = params?.id;
  const { loading: permLoading, can } = usePermissions();
  const canManage = can('roles.manage');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [roleOptions, setRoleOptions] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const [roles, allowed] = await Promise.all([
        rbacApi.listRoles(),
        rbacApi.getProjectAccess(projectId),
      ]);
      setRoleOptions(roles.map((r) => r.name));
      setSelected(allowed);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!permLoading && canManage) {
      void load();
    } else if (!permLoading) {
      setLoading(false);
    }
  }, [permLoading, canManage, load]);

  const save = useCallback(async () => {
    if (!projectId) return;
    setSaving(true);
    try {
      const { allowed_roles } = await rbacApi.setProjectAccess(projectId, selected);
      setSelected(allowed_roles ?? []);
      notifications.show({ color: 'green', message: 'Project access updated' });
    } catch (e) {
      notifications.show({ color: 'red', message: `Failed to save: ${(e as Error).message}` });
    } finally {
      setSaving(false);
    }
  }, [projectId, selected]);

  if (permLoading || loading) {
    return (
      <Shell>
        <Group justify="center" mt="xl"><Loader /></Group>
      </Shell>
    );
  }

  if (!canManage) {
    return (
      <Shell>
        <Alert color="yellow" icon={<IconShieldLock size={16} />} title="Access denied" mt="md">
          Managing project access requires the <code>roles.manage</code> permission.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="lg" maw={640}>
        <div>
          <Title order={2}>Project access</Title>
          <Text c="dimmed" size="sm">
            Restrict who can access this project by role. Leave empty to keep the project open to
            every role (the default).
          </Text>
        </div>

        {/* A failed load must NOT render an editable form: `selected` would be
            an empty [] and clicking Save would clear a restricted project's ACL
            (open it to all roles). Show the error and stop. */}
        {error ? (
          <Alert color="red" title="Failed to load">{error}</Alert>
        ) : (
        <Card withBorder>
          <Stack>
            <MultiSelect
              label="Roles allowed to access this project"
              description="Only these roles (plus administrators) will see and use the project."
              placeholder={selected.length === 0 ? 'Open to all roles' : undefined}
              data={roleOptions}
              value={selected}
              onChange={setSelected}
              searchable
              clearable
            />
            {selected.length === 0 ? (
              <Badge color="gray" variant="light" w="fit-content">Open to all roles</Badge>
            ) : (
              <Badge color="blue" variant="light" w="fit-content">
                Restricted to {selected.length} role{selected.length === 1 ? '' : 's'}
              </Badge>
            )}
            <Group justify="flex-end">
              <Button loading={saving} onClick={save}>Save access</Button>
            </Group>
          </Stack>
        </Card>
        )}
      </Stack>
    </Shell>
  );
}
