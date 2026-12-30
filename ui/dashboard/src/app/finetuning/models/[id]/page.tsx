'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Anchor, Button, Card, Code, Grid, Group, Loader, Select, Stack, Text, Title,
} from '@mantine/core';
import Link from 'next/link';
import { IconAlertCircle, IconLink, IconLock } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import { api, Project } from '@/lib/api';
import {
  listModels, useModelInProject as assignModelToProject, TunedModel,
} from '@/lib/finetuning-api';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';

export default function ModelDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  const [model, setModel] = useState<TunedModel | null>(null);
  // listLoaded distinguishes "still fetching" from "fetched and the
  // model isn't there" — without it, a deep-link to a deleted or
  // unknown model would render an infinite spinner because model
  // stays null forever. The plugin has no GET /models/{id} endpoint
  // (catalog is derived from succeeded Jobs), so we list-and-find.
  const [listLoaded, setListLoaded] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const decodedId = decodeURIComponent(id ?? '');

  useEffect(() => {
    if (!isAdmin) return;
    listModels()
      .then((all) => {
        const m = all.find((x) => x.id === decodedId) ?? null;
        setModel(m);
        if (m && m.project_ids.length === 1) setSelectedProject(m.project_ids[0]);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setListLoaded(true));
    api.listProjects().then((p) => setProjects(p ?? [])).catch(() => {});
  }, [isAdmin, decodedId]);

  const breadcrumb = [
    { label: 'Fine-Tuning', href: '/finetuning' },
    { label: 'Models', href: '/finetuning/models' },
    { label: model?.display_name || decodedId.slice(0, 16) },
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
  if (!model) {
    if (!listLoaded) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="yellow" icon={<IconAlertCircle size={16} />} data-testid="model-not-found">
          No tuned model with id <code>{decodedId}</code> is registered. It may have been
          deregistered, or the originating job hasn&apos;t succeeded yet.
        </Alert>
      </Shell>
    );
  }

  const handleUseInProject = async () => {
    if (!selectedProject) return;
    setBusy(true);
    setSuccessMsg(null);
    setError(null);
    try {
      const result = await assignModelToProject(decodedId, selectedProject);
      // Echo the backend's resolved values so the user sees that the
      // assignment matched the provider/base-model they expected. The
      // backend has already validated provider compatibility, so this
      // is a confirmation, not a re-fetch.
      setSuccessMsg(
        `Model registered as the project's primary LLM (provider: ${result.provider}, base model: ${result.base_model}).`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell breadcrumb={breadcrumb}>
      <FineTuningTabs />
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <div>
            <Title order={3}>{model.display_name}</Title>
            <Text size="xs" c="dimmed"><Code>{decodedId}</Code></Text>
          </div>
        </Group>

        <Card withBorder radius="sm" p="md">
          <Grid>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Provider</Text>
              <Text size="sm">{model.provider}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Base model</Text>
              <Text size="sm">{model.base_model}</Text>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Source job</Text>
              <Anchor component={Link} href={`/finetuning/jobs/${model.job_id}`} size="sm">
                {model.job_id.slice(0, 12)}
              </Anchor>
            </Grid.Col>
            <Grid.Col span={3}>
              <Text size="xs" c="dimmed">Project scope</Text>
              <Text size="sm">{model.project_ids.length} project(s)</Text>
            </Grid.Col>
            {model.input_price_per_million !== undefined && (
              <Grid.Col span={3}>
                <Text size="xs" c="dimmed">Input pricing</Text>
                <Text size="sm">${model.input_price_per_million}/M tokens</Text>
              </Grid.Col>
            )}
            {model.output_price_per_million !== undefined && (
              <Grid.Col span={3}>
                <Text size="xs" c="dimmed">Output pricing</Text>
                <Text size="sm">${model.output_price_per_million}/M tokens</Text>
              </Grid.Col>
            )}
          </Grid>
        </Card>

        <Card withBorder radius="sm" p="md">
          <Title order={5} mb="sm">Use in project</Title>
          <Text size="sm" c="dimmed" mb="md">
            Set this tuned model as the chosen project&apos;s primary LLM. The dashboard&apos;s project
            settings page will reflect the change immediately.
          </Text>
          <Group align="end" gap="sm">
            <Select
              label="Project"
              placeholder="Pick a project"
              data={projects
                .filter((p) => model.project_ids.length === 0 || model.project_ids.includes(p.id))
                .map((p) => ({ value: p.id, label: p.name }))}
              value={selectedProject}
              onChange={setSelectedProject}
              data-testid="use-in-project-select"
              style={{ flex: 1 }}
            />
            <Button
              leftSection={<IconLink size={14} />}
              disabled={!selectedProject}
              loading={busy}
              onClick={handleUseInProject}
              data-testid="use-in-project-button"
            >
              Use in project
            </Button>
          </Group>
          {successMsg && <Alert color="green" mt="sm">{successMsg}</Alert>}
        </Card>
      </Stack>
    </Shell>
  );
}
