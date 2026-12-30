'use client';

// Executive summaries generated or opened in the range (#539): how many people
// opened each, how many read it, the average reading time, and who.

import { Fragment, useState } from 'react';
import Link from 'next/link';
import { Badge, Group, Table, Text, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import type { UsageSummaryRow } from '@/lib/usage-api';
import { formatDate, formatDuration, personLabel } from '@/components/usage/format';

export default function SummariesTable({
  summaries, personHref,
}: {
  summaries: UsageSummaryRow[];
  personHref: (sub: string) => string;
}) {
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div style={{ overflowX: 'auto' }}>
      <Table verticalSpacing="sm" fz="sm" data-testid="usage-summaries">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Summary</Table.Th>
            <Table.Th>Project</Table.Th>
            <Table.Th>Generated</Table.Th>
            <Table.Th style={{ textAlign: 'right' }}>Opened</Table.Th>
            <Table.Th style={{ textAlign: 'right' }}>Read</Table.Th>
            <Table.Th style={{ textAlign: 'right' }}>Average reading time</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {summaries.map((s) => {
            const expanded = open === s.discovery_id;
            const title = s.summary_found ? (s.title || 'Executive summary') : 'A summary that no longer exists';
            return (
              <Fragment key={s.discovery_id}>
                <Table.Tr>
                  <Table.Td>
                    <UnstyledButton
                      onClick={() => setOpen(expanded ? null : s.discovery_id)}
                      disabled={s.readers.length === 0}
                      aria-expanded={expanded}
                      aria-label={`Who opened ${title}`}
                    >
                      <Group gap={6} wrap="nowrap">
                        {s.readers.length > 0
                          ? (expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />)
                          : <span style={{ width: 14 }} />}
                        <Text size="sm" fw={500}>{title}</Text>
                      </Group>
                    </UnstyledButton>
                  </Table.Td>
                  <Table.Td>
                    {s.project_id && s.summary_found ? (
                      <Link
                        href={`/projects/${s.project_id}/discoveries/${s.discovery_id}/executive-summary${s.version ? `?version=${s.version}` : ''}`}
                        style={{ color: 'var(--db-text-link)', textDecoration: 'none' }}
                      >
                        {s.project_name || 'Project'}
                      </Link>
                    ) : (s.project_name || '—')}
                  </Table.Td>
                  <Table.Td style={{ whiteSpace: 'nowrap' }}>{formatDate(s.generated_at)}</Table.Td>
                  <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{s.opened}</Table.Td>
                  <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {s.opened === 0 ? <Badge color="gray" size="sm">Not opened yet</Badge> : s.read}
                  </Table.Td>
                  <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                    {s.read > 0 ? formatDuration(s.average_reading_seconds) : '—'}
                  </Table.Td>
                </Table.Tr>
                {expanded && (
                  <Table.Tr>
                    <Table.Td colSpan={6} style={{ background: 'var(--db-bg-muted)' }}>
                      <Table fz="sm" withRowBorders={false}>
                        <Table.Tbody>
                          {s.readers.map((r) => (
                            <Table.Tr key={r.sub}>
                              <Table.Td>
                                <Link href={personHref(r.sub)} style={{ color: 'var(--db-text-link)', textDecoration: 'none' }}>
                                  {personLabel(r.email, r.sub)}
                                </Link>
                              </Table.Td>
                              <Table.Td>{r.read ? <Badge color="green" size="sm">Read</Badge> : <Badge color="gray" size="sm">Opened</Badge>}</Table.Td>
                              <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatDuration(r.seconds)}</Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                    </Table.Td>
                  </Table.Tr>
                )}
              </Fragment>
            );
          })}
        </Table.Tbody>
      </Table>
    </div>
  );
}
