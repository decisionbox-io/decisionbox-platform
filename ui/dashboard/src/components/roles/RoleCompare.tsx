'use client';

import { Button, Card, Table, Text, Tooltip } from '@mantine/core';
import { IconCheck, IconMinus } from '@tabler/icons-react';
import { Role } from '@/lib/rbac-api';
import { ActionGroup } from './roleModel';

interface RoleCompareProps {
  roles: Role[];
  // Grants per role name as currently edited.
  grantsFor: (role: Role) => string[];
  groups: ActionGroup[];
  onSelect: (roleName: string) => void;
}

// RoleCompare is the side-by-side view: every action down the side, every role
// across the top. It is read-only — a role's column header opens it in the
// editor, where changes are made and saved.
export default function RoleCompare({ roles, grantsFor, groups, onSelect }: RoleCompareProps) {
  const held = new Map(roles.map((r) => [r.name, new Set(grantsFor(r))]));
  return (
    <Card withBorder padding={0}>
      <Table.ScrollContainer minWidth={240 + roles.length * 110}>
        <Table highlightOnHover stickyHeader>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Action</Table.Th>
              {roles.map((r) => (
                <Table.Th key={r.name} style={{ textAlign: 'center' }}>
                  <Tooltip label={`Edit ${r.name}`} withArrow>
                    <Button variant="subtle" size="compact-sm" onClick={() => onSelect(r.name)}>
                      {r.name}
                    </Button>
                  </Tooltip>
                </Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {groups.map((g) => [
              <Table.Tr key={`group-${g.group}`}>
                <Table.Td colSpan={roles.length + 1} bg="var(--mantine-color-default-hover)">
                  <Text size="xs" fw={700} tt="uppercase" c="dimmed">{g.group}</Text>
                </Table.Td>
              </Table.Tr>,
              ...g.items.map((p) => (
                <Table.Tr key={p.key}>
                  <Table.Td>
                    <Tooltip label={p.description} withArrow multiline w={280}>
                      <Text size="sm">{p.label}</Text>
                    </Tooltip>
                  </Table.Td>
                  {roles.map((r) => {
                    const on = held.get(r.name)?.has(p.key) ?? false;
                    return (
                      <Table.Td key={r.name} style={{ textAlign: 'center' }}>
                        {on ? (
                          <IconCheck size={16} color="var(--mantine-color-teal-6)" aria-label={`${r.name} can ${p.label}`} />
                        ) : (
                          <IconMinus size={16} color="var(--mantine-color-dimmed)" aria-label={`${r.name} cannot ${p.label}`} />
                        )}
                      </Table.Td>
                    );
                  })}
                </Table.Tr>
              )),
            ])}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Card>
  );
}
