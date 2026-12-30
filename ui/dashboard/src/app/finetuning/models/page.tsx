'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Alert, Loader, Stack, Text, Title } from '@mantine/core';
import { IconAlertCircle, IconBrain, IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import { listModels, TunedModel } from '@/lib/finetuning-api';
import { EmptyState, Th } from '@/components/common/UIComponents';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { FineTuningTable, Tr, Td } from '@/components/finetuning/Table';

const breadcrumb = [{ label: 'Fine-Tuning', href: '/finetuning' }, { label: 'Models' }];

export default function FineTuningModelsPage() {
  const { isAdmin, loading: roleLoading } = useRole();
  const [items, setItems] = useState<TunedModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    listModels()
      .then((rows) => setItems(rows))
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
        <Title order={3}>Tuned models</Title>
        <Text size="sm" c="dimmed">
          Every successfully tuned model is registered in the project LLM catalog. Open a model to
          see eval metrics and assign it as the project&apos;s primary LLM.
        </Text>
        {error && (
          <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="models-error">
            {error}
          </Alert>
        )}
        {items === null && !error && <Loader />}
        {items !== null && items.length === 0 && (
          <div data-testid="models-empty">
            <EmptyState
              icon={<IconBrain size={32} />}
              title="No tuned models yet"
              description="Successful jobs register their result model here automatically."
            />
          </div>
        )}
        {items !== null && items.length > 0 && (
          <FineTuningTable
            testId="models-table"
            headers={
              <>
                <Th width="45%">Model</Th>
                <Th>Provider</Th>
                <Th>Base model</Th>
                <Th>Scope</Th>
                <Th>Source job</Th>
              </>
            }
          >
            {items.map((m) => (
              <Tr key={m.id}>
                <Td>
                  <Link
                    href={`/finetuning/models/${encodeURIComponent(m.id)}`}
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: 'var(--db-text-link)',
                      textDecoration: 'none',
                      wordBreak: 'break-all',
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                  >
                    {m.display_name || m.id}
                  </Link>
                </Td>
                <Td><span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{m.provider}</span></Td>
                <Td><span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{m.base_model}</span></Td>
                <Td>
                  <span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>
                    {m.project_ids?.length === 1
                      ? (m.project_ids[0] ?? '').slice(0, 8)
                      : `${m.project_ids?.length ?? 0} projects`}
                  </span>
                </Td>
                <Td>
                  <Link
                    href={`/finetuning/jobs/${m.job_id}`}
                    style={{
                      fontSize: 12,
                      color: 'var(--db-text-link)',
                      textDecoration: 'none',
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                  >
                    {m.job_id.slice(0, 8)}
                  </Link>
                </Td>
              </Tr>
            ))}
          </FineTuningTable>
        )}
      </Stack>
    </Shell>
  );
}
