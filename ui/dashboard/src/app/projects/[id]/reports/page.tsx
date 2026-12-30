'use client';

/**
 * Project Reports library.
 *
 *   /projects/{id}/reports
 *
 * Lists the documents this project's Ask sessions have produced, newest
 * first. Each row expands to its version history: every version stays
 * downloadable, so a figure someone has already shared never changes under
 * them.
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Collapse,
  Group,
  Loader,
  Menu,
  Stack,
  Table,
  Text,
  Tooltip,
} from '@mantine/core';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronRight,
  IconDownload,
  IconFileAnalytics,
  IconRefresh,
  IconTrash,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import {
  FORMAT_LABELS,
  REPORT_FORMATS,
  describeMetrics,
  downloadURL,
  formatBytes,
  reportsApi,
  type Report,
  type ReportFormat,
} from '@/lib/reports-api';

const PAGE_SIZE = 50;

export default function ReportsPage(): React.JSX.Element {
  const { id: projectId } = useParams<{ id: string }>();
  const [rows, setRows] = useState<Report[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const { enabled, loading: capsLoading } = useFeatureEnabled('reports');

  const load = useCallback(async () => {
    try {
      const page = await reportsApi.list(projectId, { limit: PAGE_SIZE });
      setRows(page.reports);
      setTotal(page.total);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRows([]);
    }
  }, [projectId]);

  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    try {
      const page = await reportsApi.list(projectId, { limit: PAGE_SIZE, offset: rows?.length ?? 0 });
      setRows((current) => [...(current ?? []), ...page.reports]);
      setTotal(page.total);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  }, [projectId, rows]);

  // The list is loaded whatever the capability says. An operator who switches
  // Reports off stops new documents being produced; the ones people have
  // already been sent stay readable, and the API deliberately keeps serving
  // them — the dashboard must not be the thing that strands them.
  useEffect(() => {
    if (capsLoading) return;
    void load();
  }, [capsLoading, load]);

  const regenerate = async (report: Report, format?: ReportFormat) => {
    setBusy(report.id);
    try {
      await reportsApi.regenerate(projectId, report.id, format);
      await load();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (report: Report) => {
    if (!window.confirm(`Delete “${report.title}” and all of its versions? This cannot be undone.`)) return;
    setBusy(report.id);
    try {
      await reportsApi.remove(projectId, report.id);
      await load();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const breadcrumb = useMemo(() => [{ label: 'Reports' }], []);

  // Only show the upgrade page when there is nothing to strand: a deployment
  // that has never had Reports gets the pitch, one that has had it switched off
  // keeps its library.
  if (!capsLoading && !enabled && rows !== null && rows.length === 0) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <FeatureUpgrade featureKey="reports" />
      </Shell>
    );
  }

  return (
    <Shell breadcrumb={breadcrumb}>
      <Stack gap="md">
        <Group gap="sm" align="center">
          <IconFileAnalytics size={20} color="var(--db-text-link)" />
          <Text fw={600} size="lg">
            Reports
          </Text>
        </Group>
        <Text size="sm" c="dimmed" style={{ maxWidth: 760 }}>
          Documents built from what your Ask conversations established. Every figure comes from a
          query the session ran, and the data is frozen at the moment the report was generated —
          editing a report never changes its numbers. Ask in a conversation to create one.
        </Text>

        {!capsLoading && !enabled && (
          <Alert color="yellow" icon={<IconAlertTriangle size={16} />} title="New reports are switched off">
            Reports you already have stay here and can still be downloaded. Producing a new one — or
            regenerating an existing one — needs the feature enabled on this deployment.
          </Alert>
        )}

        {error && (
          <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Something went wrong">
            {error}
          </Alert>
        )}

        {rows === null && (
          <Group justify="center" my="lg">
            <Loader size="sm" />
          </Group>
        )}

        {rows !== null && rows.length === 0 && !error && (
          <Alert color="gray" icon={<IconFileAnalytics size={16} />} title="No reports yet">
            Ask a data question in{' '}
            <Link href={`/projects/${projectId}/ask`} style={{ color: 'var(--db-text-link)' }}>
              Ask
            </Link>
            , then ask for a report — “generate a PDF about this”. It will appear here.
          </Alert>
        )}

        {rows !== null && rows.length > 0 && (
          <Table striped highlightOnHover withTableBorder layout="fixed" style={{ width: '100%' }}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th style={{ width: '4%' }} />
                <Table.Th style={{ width: '34%' }}>Title</Table.Th>
                <Table.Th style={{ width: '10%' }}>Format</Table.Th>
                <Table.Th style={{ width: '9%' }}>Versions</Table.Th>
                <Table.Th style={{ width: '17%' }}>Figures as of</Table.Th>
                <Table.Th style={{ width: '26%' }}>Latest</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((report) => {
                const latest = report.versions[report.versions.length - 1];
                const open = expanded === report.id;
                return (
                  // The fragment carries the key: each report renders two rows
                  // (the summary and its collapsible version list), and React
                  // needs the key on the outermost element of the iteration.
                  <Fragment key={report.id}>
                    <Table.Tr>
                      <Table.Td>
                        <ActionIcon
                          variant="subtle"
                          aria-label={open ? 'Hide versions' : 'Show versions'}
                          onClick={() => setExpanded(open ? null : report.id)}
                        >
                          {open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
                        </ActionIcon>
                      </Table.Td>
                      <Table.Td>
                        <Text fw={500} size="sm" truncate>
                          {report.title}
                        </Text>
                        {latest?.violations && latest.violations.length > 0 && (
                          <Tooltip
                            multiline
                            w={320}
                            label={latest.violations.map((v) => v.detail || v.type).join('; ')}
                          >
                            <Badge color="yellow" variant="light" size="xs" mt={4}>
                              Layout warning
                            </Badge>
                          </Tooltip>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Badge variant="light">{FORMAT_LABELS[report.format] ?? report.format}</Badge>
                      </Table.Td>
                      <Table.Td>{report.versions.length}</Table.Td>
                      <Table.Td>
                        <Text size="sm">{new Date(report.data_as_of).toLocaleString()}</Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4} wrap="nowrap">
                          <Button
                            component="a"
                            href={downloadURL(projectId, report.id)}
                            size="compact-sm"
                            variant="light"
                            leftSection={<IconDownload size={14} />}
                          >
                            Download
                          </Button>
                          {enabled && (
                          <Menu position="bottom-end" withinPortal>
                            <Menu.Target>
                              <Tooltip label="Produce another version">
                                <ActionIcon variant="subtle" loading={busy === report.id} aria-label="Regenerate">
                                  <IconRefresh size={16} />
                                </ActionIcon>
                              </Tooltip>
                            </Menu.Target>
                            <Menu.Dropdown>
                              <Menu.Label>Regenerate as</Menu.Label>
                              {REPORT_FORMATS.map((f) => (
                                <Menu.Item key={f} onClick={() => void regenerate(report, f)}>
                                  {FORMAT_LABELS[f]}
                                </Menu.Item>
                              ))}
                            </Menu.Dropdown>
                          </Menu>
                          )}
                          <Tooltip label="Delete report">
                            <ActionIcon
                              variant="subtle"
                              color="red"
                              loading={busy === report.id}
                              aria-label="Delete"
                              onClick={() => void remove(report)}
                            >
                              <IconTrash size={16} />
                            </ActionIcon>
                          </Tooltip>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                    <Table.Tr>
                      <Table.Td colSpan={6} p={0} style={{ border: 'none' }}>
                        <Collapse in={open}>
                          <Stack gap={4} p="sm" pl="xl">
                            {[...report.versions].reverse().map((v) => (
                              <Group key={v.version} gap="sm" wrap="nowrap">
                                <Badge size="sm" variant="outline">
                                  v{v.version}
                                </Badge>
                                <Badge size="sm" variant="light">
                                  {FORMAT_LABELS[v.format] ?? v.format}
                                </Badge>
                                <Text size="xs" c="dimmed" style={{ minWidth: 220 }}>
                                  {describeMetrics(v)}
                                </Text>
                                <Text size="xs" c="dimmed" style={{ minWidth: 70 }}>
                                  {formatBytes(v.size_bytes)}
                                </Text>
                                <Text size="xs" c="dimmed" style={{ flex: 1 }}>
                                  {new Date(v.created_at).toLocaleString()}
                                </Text>
                                <Button
                                  component="a"
                                  href={downloadURL(projectId, report.id, v.version)}
                                  size="compact-xs"
                                  variant="subtle"
                                  leftSection={<IconDownload size={12} />}
                                >
                                  Download
                                </Button>
                              </Group>
                            ))}
                          </Stack>
                        </Collapse>
                      </Table.Td>
                    </Table.Tr>
                  </Fragment>
                );
              })}
            </Table.Tbody>
          </Table>
        )}

        {rows !== null && rows.length < total && (
          <Group justify="center">
            <Button variant="subtle" loading={loadingMore} onClick={() => void loadMore()}>
              Show older reports ({rows.length} of {total})
            </Button>
          </Group>
        )}
      </Stack>
    </Shell>
  );
}
