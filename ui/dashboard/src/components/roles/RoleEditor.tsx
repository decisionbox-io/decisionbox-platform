'use client';

import {
  Badge, Button, Card, Group, Paper, Stack, Switch, Text, TextInput, Title, Tooltip,
} from '@mantine/core';
import { IconAlertTriangle, IconLock, IconRestore, IconSearch, IconTrash } from '@tabler/icons-react';
import { PermissionInfo, Role } from '@/lib/rbac-api';
import { ActionGroup, filterGroups, isLocked, missingRequirements } from './roleModel';

interface RoleEditorProps {
  role: Role;
  // The grants as currently edited (the saved grants when nothing changed).
  grants: string[];
  groups: ActionGroup[];
  catalog: PermissionInfo[];
  // The role's built-in defaults; undefined for a custom role.
  defaults?: string[];
  query: string;
  onQueryChange: (q: string) => void;
  onToggle: (key: string, on: boolean) => void;
  onResetDefaults: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onDelete: () => void;
  unsavedCount: number;
  saving: boolean;
}

// RoleEditor is the right-hand pane of the Roles & access screen: one role's
// actions, grouped by area, each a switch with what it lets the role do.
// Changes are staged and applied with Save, never per click.
export default function RoleEditor({
  role, grants, groups, catalog, defaults, query, onQueryChange, onToggle,
  onResetDefaults, onDiscard, onSave, onDelete, unsavedCount, saving,
}: RoleEditorProps) {
  const held = new Set(grants);
  const defaultSet = defaults ? new Set(defaults) : null;
  const visible = filterGroups(groups, query);
  const missing = missingRequirements(grants, catalog);
  const total = catalog.length;
  const granted = catalog.filter((p) => held.has(p.key)).length;
  const modified = !!defaultSet && catalog.some((p) => held.has(p.key) !== defaultSet.has(p.key));

  return (
    <Card withBorder padding="lg">
      <Stack gap="md">
        <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
          <div>
            <Group gap="xs">
              <Title order={3}>{role.name}</Title>
              {role.builtin ? (
                <Badge size="sm" color="gray" variant="light" leftSection={<IconLock size={10} />}>Built-in</Badge>
              ) : (
                <Badge size="sm" variant="light">Custom</Badge>
              )}
            </Group>
            <Text size="sm" c="dimmed" mt={4}>
              {role.description || (role.builtin
                ? 'Built-in role. Its name is fixed; what it can do is yours to change.'
                : 'Custom role, matched to the role your identity provider sends.')}
            </Text>
            <Text size="sm" mt={4}>
              Can do <b>{granted}</b> of {total} actions
            </Text>
          </div>
          <Group gap="xs">
            {role.builtin && modified && (
              <Button variant="default" size="xs" leftSection={<IconRestore size={14} />} onClick={onResetDefaults} disabled={saving}>
                Reset to defaults
              </Button>
            )}
            {!role.builtin && (
              <Button variant="subtle" color="red" size="xs" leftSection={<IconTrash size={14} />} onClick={onDelete}>
                Delete role
              </Button>
            )}
          </Group>
        </Group>

        <TextInput
          placeholder="Filter actions"
          aria-label="Filter actions"
          leftSection={<IconSearch size={14} />}
          value={query}
          onChange={(e) => onQueryChange(e.currentTarget.value)}
        />

        {visible.length === 0 && (
          <Text size="sm" c="dimmed">No action matches &ldquo;{query}&rdquo;.</Text>
        )}

        {visible.map((g) => {
          const on = g.items.filter((p) => held.has(p.key)).length;
          return (
            <section key={g.group} aria-label={g.group}>
              <Group justify="space-between" mb={6}>
                <Text size="xs" fw={700} tt="uppercase" c="dimmed">{g.group}</Text>
                <Text size="xs" c="dimmed">{on} of {g.items.length}</Text>
              </Group>
              <Paper withBorder radius="md">
                {g.items.map((p, i) => {
                  const locked = isLocked(role.name, p.key);
                  const changed = !!defaultSet && held.has(p.key) !== defaultSet.has(p.key);
                  const toggle = (
                    <Switch
                      aria-label={p.label}
                      checked={held.has(p.key)}
                      disabled={locked || saving}
                      onChange={(e) => onToggle(p.key, e.currentTarget.checked)}
                    />
                  );
                  return (
                    <Group
                      key={p.key}
                      justify="space-between"
                      wrap="nowrap"
                      gap="md"
                      px="md"
                      py="sm"
                      style={i > 0 ? { borderTop: '1px solid var(--mantine-color-default-border)' } : undefined}
                    >
                      <div style={{ minWidth: 0 }}>
                        <Group gap={6}>
                          <Text size="sm" fw={500}>{p.label}</Text>
                          {changed && <Badge size="xs" variant="dot" color="orange">Changed from default</Badge>}
                        </Group>
                        <Text size="xs" c="dimmed">{p.description}</Text>
                        {missing[p.key] && (
                          <Group gap={4} mt={2} wrap="nowrap">
                            <IconAlertTriangle size={12} color="var(--mantine-color-orange-6)" />
                            <Text size="xs" c="orange">
                              Also needs {missing[p.key].map((m) => m.label).join(', ')} to work.
                            </Text>
                          </Group>
                        )}
                      </div>
                      {locked ? (
                        <Tooltip label={`The ${role.name} role always keeps this, so someone can always change roles.`} withArrow>
                          <span>{toggle}</span>
                        </Tooltip>
                      ) : toggle}
                    </Group>
                  );
                })}
              </Paper>
            </section>
          );
        })}

        {unsavedCount > 0 && (
          <Paper
            withBorder
            shadow="md"
            p="sm"
            radius="md"
            style={{ position: 'sticky', bottom: 'var(--mantine-spacing-md)', zIndex: 2 }}
          >
            <Group justify="space-between" wrap="wrap" gap="sm">
              <Text size="sm" fw={500}>
                {unsavedCount} unsaved {unsavedCount === 1 ? 'change' : 'changes'} to {role.name}
              </Text>
              <Group gap="xs">
                <Button variant="default" size="xs" onClick={onDiscard} disabled={saving}>Discard</Button>
                <Button size="xs" onClick={onSave} loading={saving}>Save changes</Button>
              </Group>
            </Group>
          </Paper>
        )}
      </Stack>
    </Card>
  );
}
