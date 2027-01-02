'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Badge, Button, Card, Grid, Group, Loader, Modal, NavLink, Select, Stack, Tabs, Text,
  TextInput, Textarea, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconLayoutColumns, IconListDetails, IconLock, IconPlus, IconShieldLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { usePermissions } from '@/components/PermissionProvider';
import RoleCompare from '@/components/roles/RoleCompare';
import RoleEditor from '@/components/roles/RoleEditor';
import { changedCount, differsFromDefault, groupCatalog, isLocked } from '@/components/roles/roleModel';
import { PermissionInfo, rbacApi, Role, SeenRole } from '@/lib/rbac-api';

// Roles & access: what each role may do. The actions, their areas and their
// descriptions all come from the server's catalog, so a new action shows up
// here without a dashboard change.
export default function RolesAccessPage() {
  const { loading: permLoading, can } = usePermissions();
  const canManage = can('roles.manage');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<PermissionInfo[]>([]);
  const [defaults, setDefaults] = useState<Record<string, string[]>>({});
  const [roles, setRoles] = useState<Role[]>([]);
  const [seen, setSeen] = useState<SeenRole[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  // Unsaved edits per role name. A role absent here shows its saved grants.
  // A Map, not an object: role names are free text, and a name such as
  // "constructor" or "__proto__" must not read or write an inherited key.
  const [drafts, setDrafts] = useState<Map<string, string[]>>(() => new Map());
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<string | null>('roles');
  const [query, setQuery] = useState('');

  // New-role modal.
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [startFrom, setStartFrom] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cat, rs, sr] = await Promise.all([
        rbacApi.getCatalog(),
        rbacApi.listRoles(),
        rbacApi.listSeenRoles().catch(() => [] as SeenRole[]),
      ]);
      setCatalog(cat.catalog);
      setDefaults(cat.defaults);
      setRoles(rs);
      setSeen(sr);
      setSelected((cur) => cur ?? rs[0]?.name ?? null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!permLoading && canManage) {
      void load();
    } else if (!permLoading) {
      setLoading(false);
    }
  }, [permLoading, canManage, load]);

  const groups = useMemo(() => groupCatalog(catalog), [catalog]);
  const draftOf = useCallback((name: string) => drafts.get(name), [drafts]);
  const grantsFor = useCallback((r: Role) => draftOf(r.name) ?? r.permissions, [draftOf]);
  const role = roles.find((r) => r.name === selected) ?? null;

  const unsavedFor = useCallback(
    (r: Role) => {
      const d = draftOf(r.name);
      return d ? changedCount(d, r.permissions, catalog) : 0;
    },
    [draftOf, catalog],
  );

  const setDraft = useCallback((r: Role, next: string[]) => {
    setDrafts((d) => {
      const copy = new Map(d);
      if (changedCount(next, r.permissions, catalog) === 0) {
        copy.delete(r.name);
      } else {
        copy.set(r.name, next);
      }
      return copy;
    });
  }, [catalog]);

  const toggle = useCallback((key: string, on: boolean) => {
    if (!role || isLocked(role.name, key)) return;
    const cur = grantsFor(role);
    setDraft(role, on ? Array.from(new Set([...cur, key])) : cur.filter((p) => p !== key));
  }, [role, grantsFor, setDraft]);

  const resetDefaults = useCallback(() => {
    if (!role || !defaults[role.name]) return;
    setDraft(role, [...defaults[role.name]]);
  }, [role, defaults, setDraft]);

  const discard = useCallback(() => {
    if (!role) return;
    setDraft(role, role.permissions);
  }, [role, setDraft]);

  const save = useCallback(async () => {
    const draft = role ? draftOf(role.name) : undefined;
    if (!role || !draft) return;
    setSaving(true);
    try {
      const updated = await rbacApi.updateRole(role.name, {
        description: role.description,
        permissions: draft,
      });
      setRoles((rs) => rs.map((r) => (r.name === role.name ? { ...r, ...updated, builtin: r.builtin } : r)));
      setDrafts((d) => {
        const copy = new Map(d);
        copy.delete(role.name);
        return copy;
      });
      notifications.show({ color: 'green', message: `Saved what ${role.name} can do. It applies within a few seconds.` });
    } catch (e) {
      notifications.show({ color: 'red', message: `Could not save ${role.name}: ${(e as Error).message}` });
    } finally {
      setSaving(false);
    }
  }, [role, draftOf]);

  const deleteRole = useCallback(async () => {
    if (!role || role.builtin) return;
    if (!window.confirm(`Delete the role "${role.name}"? People with only this role lose access.`)) return;
    try {
      await rbacApi.deleteRole(role.name);
      setRoles((rs) => rs.filter((r) => r.name !== role.name));
      setDrafts((d) => {
        const copy = new Map(d);
        copy.delete(role.name);
        return copy;
      });
      setSelected(roles.find((r) => r.name !== role.name)?.name ?? null);
      notifications.show({ color: 'green', message: `Role "${role.name}" deleted` });
    } catch (e) {
      notifications.show({ color: 'red', message: `Could not delete the role: ${(e as Error).message}` });
    }
  }, [role, roles]);

  const openNewRole = useCallback((name = '') => {
    setNewName(name);
    setNewDescription('');
    setStartFrom(null);
    setAddOpen(true);
  }, []);

  const createRole = useCallback(async () => {
    const name = newName.trim();
    if (!name) return;
    const from = roles.find((r) => r.name === startFrom);
    setCreating(true);
    try {
      const created = await rbacApi.createRole({
        name,
        description: newDescription.trim() || undefined,
        permissions: from ? [...grantsFor(from)] : [],
      });
      setRoles((rs) => [...rs, { ...created, builtin: false }]);
      setSelected(created.name);
      setTab('roles');
      setAddOpen(false);
      notifications.show({ color: 'green', message: `Role "${name}" created` });
    } catch (e) {
      notifications.show({ color: 'red', message: `Could not create the role: ${(e as Error).message}` });
    } finally {
      setCreating(false);
    }
  }, [newName, newDescription, startFrom, roles, grantsFor]);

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
          Changing roles needs the Manage roles permission.
        </Alert>
      </Shell>
    );
  }

  // Role strings the identity provider sent that are not registered yet.
  const knownNames = new Set(roles.map((r) => r.name));
  const unregistered = seen.filter((s) => !knownNames.has(s.role));

  return (
    <Shell>
      <Stack gap="lg">
        <Group justify="space-between" align="flex-end" wrap="wrap" gap="sm">
          <div>
            <Title order={2}>Roles &amp; access</Title>
            <Text c="dimmed" size="sm" maw={720}>
              Choose what each role can do. Built-in roles keep their names; custom roles match the role
              your identity provider sends. Which projects a role can open is set on each project&apos;s Access page.
            </Text>
          </div>
          <Button leftSection={<IconPlus size={16} />} onClick={() => openNewRole()}>New role</Button>
        </Group>

        {error && <Alert color="red" title="Could not load roles">{error}</Alert>}

        <Tabs value={tab} onChange={setTab} keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="roles" leftSection={<IconListDetails size={14} />}>Roles</Tabs.Tab>
            <Tabs.Tab value="compare" leftSection={<IconLayoutColumns size={14} />}>Compare roles</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="roles" pt="md">
            <Grid gutter="lg">
              <Grid.Col span={{ base: 12, md: 4 }}>
                <Stack gap="md">
                  <Card withBorder padding="xs">
                    {roles.map((r) => {
                      const grants = grantsFor(r);
                      const count = catalog.filter((p) => grants.includes(p.key)).length;
                      const unsaved = unsavedFor(r);
                      return (
                        <NavLink
                          key={r.name}
                          active={r.name === selected}
                          onClick={() => setSelected(r.name)}
                          label={(
                            <Group gap={6} wrap="nowrap">
                              <Text size="sm" fw={600}>{r.name}</Text>
                              {r.builtin && <IconLock size={12} aria-label="built-in" />}
                            </Group>
                          )}
                          description={`${count} of ${catalog.length} actions`}
                          rightSection={
                            unsaved > 0 ? (
                              <Badge size="xs" color="orange" variant="light">unsaved</Badge>
                            ) : differsFromDefault(r, grants, defaults) ? (
                              <Badge size="xs" color="gray" variant="light">customised</Badge>
                            ) : null
                          }
                        />
                      );
                    })}
                  </Card>

                  {unregistered.length > 0 && (
                    <Card withBorder>
                      <Text fw={600} size="sm">Roles seen on recent sign-ins</Text>
                      <Text c="dimmed" size="xs" mb="sm">
                        Your identity provider sent these roles, but they are not set up yet. Add one to give it actions
                        and project access.
                      </Text>
                      <Stack gap="xs">
                        {unregistered.map((s) => (
                          <Group key={s.role} justify="space-between" wrap="nowrap">
                            <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                              <Text ff="monospace" size="sm" truncate>{s.role}</Text>
                              <Badge size="xs" color="gray" style={{ flexShrink: 0 }}>seen {s.count}×</Badge>
                            </Group>
                            <Button variant="light" size="compact-xs" style={{ flexShrink: 0 }} onClick={() => openNewRole(s.role)}>Add</Button>
                          </Group>
                        ))}
                      </Stack>
                    </Card>
                  )}
                </Stack>
              </Grid.Col>

              <Grid.Col span={{ base: 12, md: 8 }}>
                {role ? (
                  <RoleEditor
                    role={role}
                    grants={grantsFor(role)}
                    groups={groups}
                    catalog={catalog}
                    defaults={role.builtin ? defaults[role.name] : undefined}
                    query={query}
                    onQueryChange={setQuery}
                    onToggle={toggle}
                    onResetDefaults={resetDefaults}
                    onDiscard={discard}
                    onSave={save}
                    onDelete={deleteRole}
                    unsavedCount={unsavedFor(role)}
                    saving={saving}
                  />
                ) : (
                  <Text c="dimmed">Pick a role to see what it can do.</Text>
                )}
              </Grid.Col>
            </Grid>
          </Tabs.Panel>

          <Tabs.Panel value="compare" pt="md">
            <RoleCompare
              roles={roles}
              grantsFor={grantsFor}
              groups={groups}
              onSelect={(name) => { setSelected(name); setTab('roles'); }}
            />
          </Tabs.Panel>
        </Tabs>
      </Stack>

      <Modal opened={addOpen} onClose={() => setAddOpen(false)} title="New role" centered>
        <Stack>
          <TextInput
            label="Role name"
            description="The exact role your identity provider sends."
            placeholder="e.g. finance-analyst"
            value={newName}
            onChange={(e) => setNewName(e.currentTarget.value)}
            required
            data-autofocus
          />
          <Textarea
            label="Description"
            placeholder="Who has this role"
            value={newDescription}
            onChange={(e) => setNewDescription(e.currentTarget.value)}
            autosize
            minRows={2}
          />
          <Select
            label="Start from"
            description="Copy what another role can do, then adjust it."
            placeholder="Nothing — start with no actions"
            data={roles.map((r) => ({ value: r.name, label: r.name }))}
            value={startFrom}
            onChange={setStartFrom}
            clearable
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button loading={creating} disabled={!newName.trim()} onClick={createRole}>Create role</Button>
          </Group>
        </Stack>
      </Modal>
    </Shell>
  );
}
