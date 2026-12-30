'use client';

// One row per person with activity in the range (#539), sortable, each row
// leading to that person's page.

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Table, Text, UnstyledButton, Group } from '@mantine/core';
import { IconChevronDown, IconChevronUp, IconSelector } from '@tabler/icons-react';
import type { UsagePerson } from '@/lib/usage-api';
import { formatDate, formatDuration, personLabel } from '@/components/usage/format';

type SortKey = 'email' | 'last_active_at' | 'seconds_active' | 'questions' | 'charts' | 'reports' | 'summaries_read';

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: 'email', label: 'Person' },
  { key: 'last_active_at', label: 'Last active' },
  { key: 'seconds_active', label: 'Time spent', numeric: true },
  { key: 'questions', label: 'Questions', numeric: true },
  { key: 'charts', label: 'Charts', numeric: true },
  { key: 'reports', label: 'Reports', numeric: true },
  { key: 'summaries_read', label: 'Summaries read', numeric: true },
];

function compare(a: UsagePerson, b: UsagePerson, key: SortKey): number {
  if (key === 'email') return personLabel(a.email, a.sub, a.known).localeCompare(personLabel(b.email, b.sub, b.known));
  if (key === 'last_active_at') return (a.last_active_at ?? '').localeCompare(b.last_active_at ?? '');
  return a[key] - b[key];
}

export default function PeopleTable({ people, personHref }: { people: UsagePerson[]; personHref: (sub: string) => string }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'seconds_active', desc: true });
  const rows = useMemo(
    () => [...people].sort((a, b) => (sort.desc ? -1 : 1) * compare(a, b, sort.key)),
    [people, sort],
  );

  return (
    <div style={{ overflowX: 'auto' }}>
      <Table highlightOnHover verticalSpacing="sm" fz="sm" data-testid="usage-people">
        <Table.Thead>
          <Table.Tr>
            {COLUMNS.map((c) => {
              const active = sort.key === c.key;
              const Icon = active ? (sort.desc ? IconChevronDown : IconChevronUp) : IconSelector;
              return (
                <Table.Th key={c.key} style={{ textAlign: c.numeric ? 'right' : 'left', whiteSpace: 'nowrap' }}>
                  <UnstyledButton
                    onClick={() => setSort({ key: c.key, desc: active ? !sort.desc : c.key !== 'email' })}
                    aria-label={`Sort by ${c.label}`}
                  >
                    <Group gap={4} wrap="nowrap" justify={c.numeric ? 'flex-end' : 'flex-start'}>
                      <Text size="xs" fw={600}>{c.label}</Text>
                      <Icon size={12} aria-hidden />
                    </Group>
                  </UnstyledButton>
                </Table.Th>
              );
            })}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((p) => (
            <Table.Tr key={p.sub}>
              <Table.Td>
                <Link href={personHref(p.sub)} style={{ color: 'var(--db-text-link)', textDecoration: 'none', fontWeight: 500 }}>
                  {personLabel(p.email, p.sub, p.known)}
                </Link>
              </Table.Td>
              <Table.Td style={{ whiteSpace: 'nowrap' }}>{formatDate(p.last_active_at)}</Table.Td>
              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatDuration(p.seconds_active)}</Table.Td>
              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{p.questions}</Table.Td>
              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{p.charts}</Table.Td>
              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{p.reports}</Table.Td>
              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                {p.summaries_read}
                {p.summaries_opened > p.summaries_read && (
                  <Text span size="xs" c="dimmed"> of {p.summaries_opened} opened</Text>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </div>
  );
}
