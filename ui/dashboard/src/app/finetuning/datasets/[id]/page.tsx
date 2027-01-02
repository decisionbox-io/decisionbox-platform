'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Anchor, Card, Code, Grid, Group, Loader, Stack, Tabs, Text, Title,
} from '@mantine/core';
import Link from 'next/link';
import { IconAlertCircle, IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import {
  getDataset, sampleDataset, Dataset, SampleExample, FineTuningApiError,
} from '@/lib/finetuning-api';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { StatusBadge } from '@/components/finetuning/StatusBadge';
import { DatasetSamplePreview } from '@/components/finetuning/DatasetSamplePreview';

export default function DatasetDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  const [dataset, setDataset] = useState<Dataset | null>(null);
  const [samples, setSamples] = useState<SampleExample[] | null>(null);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAdmin || !id) return;
    getDataset(id).then(setDataset).catch((e: Error) => setError(e.message));
    sampleDataset(id, 10)
      .then((r) => setSamples(r.examples ?? []))
      .catch((e: FineTuningApiError) => setSampleError(e.message));
  }, [id, isAdmin]);

  const breadcrumb = [
    { label: 'Fine-Tuning', href: '/finetuning' },
    { label: 'Datasets', href: '/finetuning/datasets' },
    { label: dataset?.name || (id ?? '').slice(0, 8) },
  ];

  if (roleLoading) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;
  if (!isAdmin) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconLock size={16} />}>Admin role required.</Alert>
      </Shell>
    );
  }
  if (error) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert>
      </Shell>
    );
  }
  if (!dataset) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;

  return (
    <Shell breadcrumb={breadcrumb}>
      <FineTuningTabs />
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <div>
            <Title order={3}>{dataset.name || dataset.id}</Title>
            <Text size="xs" c="dimmed">content_hash {dataset.content_hash.slice(0, 16)}…</Text>
          </div>
          <StatusBadge status={dataset.status} />
        </Group>

        <Card withBorder radius="sm" p="md">
          <Grid>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">SFT examples</Text>
              <Text fw={600}>{dataset.stats.sft_count.toLocaleString()}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">DPO pairs</Text>
              <Text fw={600}>{dataset.stats.dpo_count.toLocaleString()}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">KTO examples</Text>
              <Text fw={600}>{dataset.stats.kto_count.toLocaleString()}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Held out</Text>
              <Text fw={600}>{dataset.held_out_count}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Tokens</Text>
              <Text fw={600}>{dataset.stats.total_tokens.toLocaleString()}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Storage</Text>
              <Text fw={600}>{(dataset.storage_bytes / 1024 / 1024).toFixed(2)} MB</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Schema</Text>
              <Text fw={600}>{dataset.schema}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Created</Text>
              <Text fw={600}>{new Date(dataset.created_at).toLocaleString()}</Text>
            </Grid.Col>
          </Grid>
        </Card>

        <Tabs defaultValue="examples">
          <Tabs.List>
            <Tabs.Tab value="examples">Sample examples</Tabs.Tab>
            <Tabs.Tab value="metadata">Metadata</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="examples" pt="md">
            {sampleError && (
              <Alert color="red" icon={<IconAlertCircle size={16} />}>
                Sample preview failed: {sampleError}
              </Alert>
            )}
            {!sampleError && samples === null && <Loader />}
            {samples?.length === 0 && <Text c="dimmed">No examples available.</Text>}
            <Stack gap="xs">
              {samples?.map((ex, i) => (
                <DatasetSamplePreview key={i} ex={ex} index={i} />
              ))}
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="metadata" pt="md">
            <Card withBorder radius="sm" p="md">
              <Stack gap={4}>
                <Text size="xs"><b>Dataset ID:</b> <Code>{dataset.id}</Code></Text>
                <Text size="xs"><b>Content hash:</b> <Code>{dataset.content_hash}</Code></Text>
                <Text size="xs"><b>Storage ref:</b> <Code>{dataset.storage_ref}</Code></Text>
                <Text size="xs"><b>Builder image:</b> <Code>{dataset.builder_image}</Code></Text>
                <Text size="xs"><b>Source signals:</b> {dataset.source_signals.join(', ')}</Text>
                <Text size="xs"><b>Project scope:</b> {dataset.scope.project_ids.join(', ')}</Text>
                {dataset.built_by_job_id && (
                  <Text size="xs">
                    <b>Built by job:</b>{' '}
                    <Anchor component={Link} href={`/finetuning/jobs/${dataset.built_by_job_id}`}>
                      {dataset.built_by_job_id}
                    </Anchor>
                  </Text>
                )}
                <Text size="xs"><b>Created by:</b> {dataset.created_by}</Text>
              </Stack>
            </Card>
          </Tabs.Panel>
        </Tabs>
      </Stack>
    </Shell>
  );
}
