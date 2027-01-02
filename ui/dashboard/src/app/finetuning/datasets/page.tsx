'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Alert, Loader, Stack, Text, Title } from '@mantine/core';
import { IconAlertCircle, IconDatabase, IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import { listDatasets, Dataset } from '@/lib/finetuning-api';
import { EmptyState, Th } from '@/components/common/UIComponents';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { StatusBadge } from '@/components/finetuning/StatusBadge';
import { FineTuningTable, Tr, Td } from '@/components/finetuning/Table';

const breadcrumb = [{ label: 'Fine-Tuning', href: '/finetuning' }, { label: 'Datasets' }];

export default function FineTuningDatasetsPage() {
  const { isAdmin, loading: roleLoading } = useRole();
  const [items, setItems] = useState<Dataset[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    listDatasets()
      .then((r) => setItems(r.data ?? []))
      .catch((e: Error) => setError(e.message));
  }, [isAdmin]);

  if (roleLoading) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;
  if (!isAdmin) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconLock size={16} />}>
          Fine-tuning requires the admin role.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell breadcrumb={breadcrumb}>
      <FineTuningTabs />
      <Stack gap="md">
        <Title order={3}>Datasets</Title>
        <Text size="sm" c="dimmed">
          Every dataset snapshot ever produced. Datasets are content-addressed; re-running the
          wizard with the same scope + signals returns the cached snapshot.
        </Text>
        {error && (
          <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="datasets-error">
            {error}
          </Alert>
        )}
        {items === null && !error && <Loader />}
        {items !== null && items.length === 0 && (
          <div data-testid="datasets-empty">
            <EmptyState
              icon={<IconDatabase size={32} />}
              title="No datasets yet"
              description="Start a fine-tuning job to build your first snapshot."
            />
          </div>
        )}
        {items !== null && items.length > 0 && (
          <FineTuningTable
            testId="datasets-table"
            headers={
              <>
                <Th width="30%">Name</Th>
                <Th>Status</Th>
                <Th>Scope</Th>
                <Th>Signals</Th>
                <Th align="right">Examples</Th>
                <Th align="right">Held-out</Th>
                <Th>Created</Th>
              </>
            }
          >
            {items.map((d) => (
              <Tr key={d.id}>
                <Td>
                  <Link
                    href={`/finetuning/datasets/${d.id}`}
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: 'var(--db-text-link)',
                      textDecoration: 'none',
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                  >
                    {d.name || d.id.slice(0, 8)}
                  </Link>
                </Td>
                <Td><StatusBadge status={d.status} /></Td>
                <Td>
                  <span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>
                    {d.scope.project_ids?.length === 1
                      ? (d.scope.project_ids[0] ?? '').slice(0, 8)
                      : `${d.scope.project_ids?.length ?? 0} projects`}
                  </span>
                </Td>
                <Td>
                  <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
                    {(d.source_signals ?? []).join(', ')}
                  </span>
                </Td>
                <Td numeric>
                  {(d.stats.sft_count + d.stats.dpo_count + d.stats.kto_count).toLocaleString()}
                </Td>
                <Td numeric>{d.held_out_count}</Td>
                <Td>
                  <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
                    {new Date(d.created_at).toLocaleString()}
                  </span>
                </Td>
              </Tr>
            ))}
          </FineTuningTable>
        )}
      </Stack>
    </Shell>
  );
}
