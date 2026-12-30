'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Alert, Loader, Stack, Text, Title } from '@mantine/core';
import { IconAlertCircle, IconLock, IconRocket } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import { listJobs, Job } from '@/lib/finetuning-api';
import { EmptyState, Th } from '@/components/common/UIComponents';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { StatusBadge } from '@/components/finetuning/StatusBadge';
import { FineTuningTable, Tr, Td } from '@/components/finetuning/Table';

const breadcrumb = [{ label: 'Fine-Tuning', href: '/finetuning' }, { label: 'Jobs' }];

// formatDuration renders the wall-clock duration of a job in human-
// readable form. Used both for in-flight (using "now") and completed
// jobs. Returns a short, fixed-precision string so the column width
// stays predictable in the table.
function formatDuration(start?: string, end?: string): string {
  if (!start) return '—';
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${(sec / 3600).toFixed(1)}h`;
}

export default function FineTuningJobsPage() {
  const { isAdmin, loading: roleLoading } = useRole();
  const [items, setItems] = useState<Job[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    listJobs()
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
        <Title order={3}>Fine-tuning jobs</Title>
        <Text size="sm" c="dimmed">
          Each job builds (or reuses) a dataset, runs training on the chosen provider, and
          registers the resulting tuned model in the project&apos;s LLM catalog.
        </Text>
        {error && (
          <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="jobs-error">
            {error}
          </Alert>
        )}
        {items === null && !error && <Loader />}
        {items !== null && items.length === 0 && (
          <div data-testid="jobs-empty">
            <EmptyState
              icon={<IconRocket size={32} />}
              title="No jobs yet"
              description={'Click "New fine-tuning job" above to launch the wizard.'}
            />
          </div>
        )}
        {items !== null && items.length > 0 && (
          <FineTuningTable
            testId="jobs-table"
            headers={
              <>
                <Th width="28%">Name</Th>
                <Th>Status</Th>
                <Th>Provider</Th>
                <Th>Base model</Th>
                <Th>Method</Th>
                <Th>Submitted</Th>
                <Th align="right">Duration</Th>
              </>
            }
          >
            {items.map((j) => (
              <Tr key={j.id}>
                <Td>
                  <Link
                    href={`/finetuning/jobs/${j.id}`}
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: 'var(--db-text-link)',
                      textDecoration: 'none',
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                  >
                    {j.name || j.id.slice(0, 8)}
                  </Link>
                </Td>
                <Td><StatusBadge status={j.status} /></Td>
                <Td><span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{j.provider}</span></Td>
                <Td><span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{j.base_model}</span></Td>
                <Td><span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{j.method}</span></Td>
                <Td>
                  <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
                    {new Date(j.submitted_at).toLocaleString()}
                  </span>
                </Td>
                <Td numeric>{formatDuration(j.started_at, j.completed_at)}</Td>
              </Tr>
            ))}
          </FineTuningTable>
        )}
      </Stack>
    </Shell>
  );
}
