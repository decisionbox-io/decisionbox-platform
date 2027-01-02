'use client';

import { useState } from 'react';
import {
  Alert, Badge, Button, Card, Code, Group, ScrollArea,
  SegmentedControl, Stack, Table, Text, TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle, IconDownload, IconLifebuoy,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import {
  diagnosticsApi, GenerateResponse, Scope, statusColor,
} from '@/lib/diagnostics-api';

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function DiagnosticsPage() {
  const [scope, setScope] = useState<Scope>('global');
  const [projectId, setProjectId] = useState('');
  const [runId, setRunId] = useState('');
  const [generating, setGenerating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [result, setResult] = useState<GenerateResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const generate = async () => {
    setGenerating(true);
    setError(null);
    setResult(null);
    try {
      const req =
        scope === 'project'
          ? { scope, project_id: projectId.trim() }
          : scope === 'run'
            ? { scope, run_id: runId.trim() }
            : { scope };
      const res = await diagnosticsApi.generate(req);
      setResult(res);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setGenerating(false);
    }
  };

  const download = async () => {
    if (!result) return;
    setDownloading(true);
    try {
      const blob = await diagnosticsApi.download(result.bundle_id);
      downloadBlob(blob, result.filename);
    } catch (e) {
      notifications.show({ color: 'red', title: 'Download failed', message: (e as Error).message });
    } finally {
      setDownloading(false);
    }
  };

  const canGenerate =
    !generating &&
    (scope === 'global' ||
      (scope === 'project' && projectId.trim() !== '') ||
      (scope === 'run' && runId.trim() !== ''));

  // Access is enforced server-side by SUPPORT_BUNDLE_MIN_ROLE (default admin):
  // a caller below the configured role gets a 403 from the generate call,
  // surfaced in the error alert. The page is not hard-gated client-side so a
  // deployment that lowers the minimum role can use it from the dashboard.
  return (
    <Shell>
      <Stack gap="lg">
        <Group gap="sm" align="center">
          <IconLifebuoy size={22} />
          <div>
            <Text size="xl" fw={600}>Support / Diagnostics</Text>
            <Text size="sm" c="dimmed">
              Generate a redacted, downloadable diagnostics bundle for DecisionBox support.
              No secrets or raw warehouse rows are included.
            </Text>
          </div>
        </Group>

        <Card withBorder>
          <Stack gap="md">
            <div>
              <Text fw={500} mb={4}>Scope</Text>
              <SegmentedControl
                value={scope}
                onChange={(v) => setScope(v as Scope)}
                data={[
                  { label: 'Deployment', value: 'global' },
                  { label: 'Project', value: 'project' },
                  { label: 'Run', value: 'run' },
                ]}
              />
            </div>

            {scope === 'project' && (
              <TextInput
                label="Project ID"
                placeholder="e.g. 665f1c…"
                value={projectId}
                onChange={(e) => setProjectId(e.currentTarget.value)}
              />
            )}
            {scope === 'run' && (
              <TextInput
                label="Discovery Run ID"
                placeholder="e.g. run 665f1c…"
                value={runId}
                onChange={(e) => setRunId(e.currentTarget.value)}
              />
            )}

            <Group>
              <Button onClick={generate} loading={generating} disabled={!canGenerate}>
                Generate
              </Button>
              {result && (
                <Button
                  variant="light"
                  leftSection={<IconDownload size={16} />}
                  onClick={download}
                  loading={downloading}
                >
                  Download bundle
                </Button>
              )}
            </Group>

            {error && (
              <Alert icon={<IconAlertTriangle size={16} />} color="red">
                {error}
              </Alert>
            )}
          </Stack>
        </Card>

        {result && (
          <>
            <Card withBorder>
              <Group justify="space-between" mb="xs">
                <Text fw={600}>Verdict (best-effort hints)</Text>
                <Badge color="gray" variant="light">
                  {result.manifest.redaction.total} redactions
                </Badge>
              </Group>
              <ScrollArea.Autosize mah={360}>
                <Code block style={{ whiteSpace: 'pre-wrap' }}>{result.verdict}</Code>
              </ScrollArea.Autosize>
            </Card>

            <Card withBorder>
              <Text fw={600} mb="xs">Collector status</Text>
              <Table striped withTableBorder>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Collector</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Note</Table.Th>
                    <Table.Th>Duration</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {result.manifest.collectors.map((c) => (
                    <Table.Tr key={c.name}>
                      <Table.Td><Code>{c.name}</Code></Table.Td>
                      <Table.Td><Badge color={statusColor(c.status)} variant="light">{c.status}</Badge></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{c.note}</Text></Table.Td>
                      <Table.Td><Text size="sm">{c.duration_ms} ms</Text></Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>

            <Card withBorder>
              <Text fw={600} mb="xs">Redaction report</Text>
              <Text size="sm" c="dimmed" mb="xs">
                Review what was masked before sending the bundle to DecisionBox.
              </Text>
              <ScrollArea.Autosize mah={280}>
                <Code block style={{ whiteSpace: 'pre-wrap' }}>{result.redaction_report}</Code>
              </ScrollArea.Autosize>
            </Card>
          </>
        )}
      </Stack>
    </Shell>
  );
}
