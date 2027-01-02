'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Anchor, Button, Card, Code, Grid, Group, Loader, Stack, Tabs, Text, Title,
} from '@mantine/core';
import Link from 'next/link';
import {
  IconAlertCircle, IconLock, IconRefresh, IconSettings, IconX,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import {
  getJob, getJobLogs, getEvaluation, cancelJob, reEvaluate,
  Job, JobLogEntry, Evaluation,
} from '@/lib/finetuning-api';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { StatusBadge } from '@/components/finetuning/StatusBadge';
import { JobLogs } from '@/components/finetuning/JobLogs';
import { EvalSideBySide } from '@/components/finetuning/EvalSideBySide';
import { JobConfigEditModal } from '@/components/finetuning/JobConfigEditModal';

// Status is terminal (no need to poll) when one of these.
const TERMINAL: Set<string> = new Set(['succeeded', 'failed', 'cancelled']);

export default function JobDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  const [job, setJob] = useState<Job | null>(null);
  const [logs, setLogs] = useState<JobLogEntry[]>([]);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [configModalOpen, setConfigModalOpen] = useState(false);

  // Polling: 2 s while the job is non-terminal, matches the plan's
  // documented cadence. We never poll a terminal job — that would
  // hammer Mongo for no information change.
  useEffect(() => {
    if (!isAdmin || !id) return;
    let stopped = false;

    const reload = async () => {
      try {
        const [j, ls] = await Promise.all([getJob(id), getJobLogs(id, 200)]);
        if (stopped) return;
        setJob(j);
        setLogs(ls);
        // Clear any prior transient error: a successful reload means
        // the page should drop back out of the error-only view and
        // show fresh state. Without this, a single failed poll
        // (network blip, API restart) wedges the page on the error
        // screen until the user navigates away.
        setError(null);
        if (j.status === 'succeeded') {
          const ev = await getEvaluation(id);
          if (!stopped) setEvaluation(ev);
        }
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      }
    };

    reload();
    const interval = setInterval(async () => {
      if (job && TERMINAL.has(job.status)) return;
      await reload();
    }, 2000);
    return () => { stopped = true; clearInterval(interval); };
    // We intentionally depend on job?.status (the only field that
    // changes the polling decision) rather than the full job object —
    // pulling job in would re-create the interval every reload tick
    // and double-fire requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, isAdmin, job?.status]);

  const breadcrumb = [
    { label: 'Fine-Tuning', href: '/finetuning' },
    { label: 'Jobs', href: '/finetuning/jobs' },
    { label: job?.name || (id ?? '').slice(0, 8) },
  ];

  if (roleLoading) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;
  if (!isAdmin) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconLock size={16} />}>Admin role required.</Alert>
      </Shell>
    );
  }
  // Only block the page on error when we have nothing else to show
  // (no job loaded yet). Once we have a snapshot, surface the error
  // inline below so prior state stays visible during recovery — see
  // the inline alert further down in the render tree.
  if (error && !job) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert>
      </Shell>
    );
  }
  if (!job) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;

  const canCancel = !TERMINAL.has(job.status);

  const handleCancel = async () => {
    setBusy('cancel');
    try {
      const updated = await cancelJob(id);
      setJob(updated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleReEvaluate = async () => {
    setBusy('reeval');
    try {
      const ev = await reEvaluate(id);
      setEvaluation(ev);
    } catch (e) {
      setEvalError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Shell breadcrumb={breadcrumb}>
      <FineTuningTabs />
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <div>
            <Title order={3}>{job.name || job.id}</Title>
            <Text size="xs" c="dimmed">
              {job.provider} / {job.base_model} / {job.method}
            </Text>
          </div>
          <Group gap="xs">
            <StatusBadge status={job.status} />
            {job.status === 'queued' && (
              <Button
                variant="default"
                size="xs"
                leftSection={<IconSettings size={14} />}
                onClick={() => setConfigModalOpen(true)}
                data-testid="edit-config-button"
              >
                Edit configuration
              </Button>
            )}
            {canCancel && (
              <Button
                color="red"
                variant="light"
                size="xs"
                leftSection={<IconX size={14} />}
                loading={busy === 'cancel'}
                onClick={handleCancel}
                data-testid="cancel-job-button"
              >
                Cancel job
              </Button>
            )}
          </Group>
        </Group>

        {job.status_reason && (
          <Alert color={job.status === 'failed' ? 'red' : 'blue'} variant="light">
            {job.status_reason}
          </Alert>
        )}

        {error && (
          <Alert
            color="orange"
            variant="light"
            icon={<IconAlertCircle size={16} />}
            data-testid="job-refresh-error"
          >
            Live refresh failed: {error}. Showing last-known state; the next successful poll will clear this.
          </Alert>
        )}

        <Card withBorder radius="sm" p="md">
          <Grid>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Submitted</Text>
              <Text size="sm">{new Date(job.submitted_at).toLocaleString()}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Started</Text>
              <Text size="sm">{job.started_at ? new Date(job.started_at).toLocaleString() : '—'}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Completed</Text>
              <Text size="sm">{job.completed_at ? new Date(job.completed_at).toLocaleString() : '—'}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Submitted by</Text>
              <Text size="sm">{job.submitted_by || '—'}</Text>
            </Grid.Col>
            <Grid.Col span={6}>
              <Text size="xs" c="dimmed">Dataset</Text>
              {job.dataset_id ? (
                <Anchor component={Link} href={`/finetuning/datasets/${job.dataset_id}`} size="sm">
                  {job.dataset_id}
                </Anchor>
              ) : (
                <Text size="sm">building…</Text>
              )}
            </Grid.Col>
            <Grid.Col span={6}>
              <Text size="xs" c="dimmed">Result model</Text>
              {job.result_model_id ? (
                <Anchor
                  component={Link}
                  href={`/finetuning/models/${encodeURIComponent(job.result_model_id)}`}
                  size="sm"
                >
                  {job.result_model_id}
                </Anchor>
              ) : (
                <Text size="sm">—</Text>
              )}
            </Grid.Col>
          </Grid>
        </Card>

        <Tabs defaultValue="logs">
          <Tabs.List>
            <Tabs.Tab value="logs">Logs</Tabs.Tab>
            <Tabs.Tab value="evaluation">Evaluation</Tabs.Tab>
            <Tabs.Tab value="config">Configuration</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="logs" pt="md">
            <JobLogs logs={logs} />
          </Tabs.Panel>

          <Tabs.Panel value="evaluation" pt="md">
            {job.status !== 'succeeded' ? (
              <Text c="dimmed" data-testid="eval-not-ready">
                Evaluation runs once the job succeeds.
              </Text>
            ) : (
              <Stack gap="md">
                <Group justify="space-between">
                  <Text size="sm">
                    {evaluation
                      ? `Evaluated at ${new Date(evaluation.created_at).toLocaleString()}`
                      : 'No evaluation yet — click Run evaluation to generate one.'}
                  </Text>
                  <Button
                    size="xs"
                    variant="light"
                    leftSection={<IconRefresh size={14} />}
                    loading={busy === 'reeval'}
                    onClick={handleReEvaluate}
                    data-testid="reeval-button"
                  >
                    {evaluation ? 'Re-evaluate' : 'Run evaluation'}
                  </Button>
                </Group>
                {evalError && (
                  <Alert color="red" icon={<IconAlertCircle size={16} />}>
                    {evalError}
                  </Alert>
                )}
                {evaluation && <EvalSideBySide ev={evaluation} />}
              </Stack>
            )}
          </Tabs.Panel>

          <Tabs.Panel value="config" pt="md">
            <Card withBorder radius="sm" p="md">
              <Stack gap={4}>
                <Text size="xs"><b>Provider:</b> <Code>{job.provider}</Code></Text>
                <Text size="xs"><b>Base model:</b> <Code>{job.base_model}</Code></Text>
                <Text size="xs"><b>Method:</b> <Code>{job.method}</Code></Text>
                <Text size="xs"><b>Source signals:</b> {(job.source_signals ?? []).join(', ')}</Text>
                <Text size="xs"><b>Project scope:</b> {job.scope.project_ids.join(', ')}</Text>
                <Text size="xs"><b>Hyperparameters:</b></Text>
                <Code block>{JSON.stringify(job.hyperparameters, null, 2)}</Code>
                <Text size="xs"><b>Provider configuration:</b></Text>
                <Code block>{JSON.stringify(job.provider_config, null, 2)}</Code>
                {job.estimated_training_usd !== undefined && (
                  <Text size="xs">
                    <b>Estimated training cost:</b> ${job.estimated_training_usd.toFixed(2)}
                  </Text>
                )}
                {job.estimated_inference_usd_per_million && (
                  <Text size="xs">
                    <b>Estimated inference:</b>{' '}
                    ${job.estimated_inference_usd_per_million.input}/M input,{' '}
                    ${job.estimated_inference_usd_per_million.output}/M output
                  </Text>
                )}
              </Stack>
            </Card>
          </Tabs.Panel>
        </Tabs>
        <JobConfigEditModal
          job={job}
          opened={configModalOpen}
          onClose={() => setConfigModalOpen(false)}
          onSaved={(updated) => setJob(updated)}
        />
      </Stack>
    </Shell>
  );
}
