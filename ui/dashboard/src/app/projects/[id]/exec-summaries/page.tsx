'use client';

/**
 * Project-level Executive Summary history page.
 *
 *   /projects/{id}/exec-summaries
 *
 * Lists every executive summary version across the project's
 * discoveries, newest first, with a status badge and a deep-link
 * into the per-discovery newspaper page.
 */

import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { Alert, Badge, Group, Loader, Stack, Table, Text } from '@mantine/core';
import { IconAlertTriangle, IconNews } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { execSummaryApi, type VersionInfo } from '@/lib/exec-summary-api';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';

export default function ExecSummariesPage(): React.JSX.Element {
  const { id: projectId } = useParams<{ id: string }>();
  const [rows, setRows] = useState<VersionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Plan/license gate — render the upgrade page instead of dead-ending at the
  // unregistered route's 404 when the deployment isn't entitled.
  const { enabled: execEnabled, loading: capsLoading } = useFeatureEnabled('executive-summary');
  // Reading them is the execsummary.view permission.
  const { can, loading: permsLoading } = usePermissions();
  const mayView = can('execsummary.view', 'viewer');

  useEffect(() => {
    if (capsLoading || !execEnabled || permsLoading || !mayView) return;
    let cancelled = false;
    execSummaryApi
      .listByProject(projectId, 200)
      .then((r) => {
        if (cancelled) return;
        setRows(r);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setRows([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, execEnabled, capsLoading, permsLoading, mayView]);

  const breadcrumb = useMemo(() => [{ label: 'Executive Summaries' }], []);

  if (!capsLoading && !execEnabled) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <FeatureUpgrade featureKey="executive-summary" />
      </Shell>
    );
  }

  if (!permsLoading && !mayView) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconAlertTriangle size={16} />} data-testid="exec-summaries-no-access">
          Your role cannot view executive summaries.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell breadcrumb={breadcrumb}>
      <Stack gap="md">
        <Group gap="sm" align="center">
          <IconNews size={20} color="var(--db-text-link)" />
          <Text fw={600} size="lg">
            Executive Summaries
          </Text>
        </Group>
        <Text size="sm" c="dimmed" style={{ maxWidth: 720 }}>
          Executive summary reports generated for each discovery. Pick a row to read the
          full report; every quantitative claim cites the source insight or recommendation.
          The most recent versions appear first.
        </Text>

        {error && (
          <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Failed to load history">
            {error}
          </Alert>
        )}

        {rows === null && (
          <Group justify="center" my="lg">
            <Loader size="sm" />
          </Group>
        )}

        {rows !== null && rows.length === 0 && !error && (
          <Alert color="gray" icon={<IconNews size={16} />} title="No executive summaries yet">
            Reports are generated automatically when a discovery completes and the executive-summary
            plugin is enabled. If no reports appear after the next discovery, ensure
            <code style={inlineCodeStyle}>EXEC_SUMMARY_ENABLED=true</code> is set in your deployment.
          </Alert>
        )}

        {rows !== null && rows.length > 0 && (
          <Table striped highlightOnHover withTableBorder layout="auto" style={{ width: '100%', tableLayout: 'fixed' }}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th style={{ width: '28%' }}>Discovery date</Table.Th>
                <Table.Th style={{ width: '8%' }}>Version</Table.Th>
                <Table.Th style={{ width: '14%' }}>Status</Table.Th>
                <Table.Th style={{ width: '12%' }}>Language</Table.Th>
                <Table.Th style={{ width: '24%' }}>Generated</Table.Th>
                <Table.Th style={{ width: '14%' }}>By</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((v) => (
                <Table.Tr key={v.id}>
                  <Table.Td>
                    <Link
                      href={`/projects/${projectId}/discoveries/${v.discovery_id}/executive-summary?version=${v.version}`}
                      style={{ color: 'var(--db-text-link)', textDecoration: 'none', fontWeight: 500 }}
                    >
                      {formatDiscoveryDate(v.discovery_id)}
                    </Link>
                  </Table.Td>
                  <Table.Td>v{v.version}</Table.Td>
                  <Table.Td>
                    <StatusBadge status={v.status} />
                  </Table.Td>
                  <Table.Td>{v.language}</Table.Td>
                  <Table.Td>{new Date(v.generated_at).toLocaleString()}</Table.Td>
                  <Table.Td>
                    <Text size="sm" c="dimmed">
                      {v.generated_by}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>
    </Shell>
  );
}

// formatDiscoveryDate derives the discovery's creation time from
// its Mongo ObjectID. The first 4 bytes (8 hex chars) of an ObjectID
// are the Unix epoch seconds the document was created — see
// https://www.mongodb.com/docs/manual/reference/method/ObjectId/.
// Reading the date from the ID itself avoids a per-row join against
// the discoveries collection just to populate this column.
function formatDiscoveryDate(discoveryId: string): string {
  if (!discoveryId || discoveryId.length < 8) return '—';
  const seconds = parseInt(discoveryId.slice(0, 8), 16);
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  return new Date(seconds * 1000).toLocaleString();
}

function StatusBadge({ status }: { status: VersionInfo['status'] }) {
  switch (status) {
    case 'ready':
      return <Badge color="green" variant="light">Ready</Badge>;
    case 'generating':
      return <Badge color="blue" variant="light">Compiling</Badge>;
    case 'failed':
      return <Badge color="red" variant="light">Failed</Badge>;
    default:
      return <Badge color="gray" variant="light">{status}</Badge>;
  }
}

const inlineCodeStyle: React.CSSProperties = {
  background: 'var(--db-bg-muted)',
  padding: '0 6px',
  borderRadius: 4,
  fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  fontSize: 12,
  margin: '0 4px',
};
