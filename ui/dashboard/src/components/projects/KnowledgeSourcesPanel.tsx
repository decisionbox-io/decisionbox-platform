'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionIcon, Alert, Badge, Box, Button, Card, Chip, Drawer, FileButton,
  Group, Loader, Modal, Progress, Stack, Switch, Table, Text, TextInput,
  Title, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconBrandGoogleDrive, IconCheck, IconDownload, IconEdit, IconEye, IconFile,
  IconFileTypeCsv, IconFileTypeDoc, IconFileTypeXls, IconFolder, IconLink,
  IconMarkdown, IconNote, IconPin, IconPinFilled,
  IconRefresh, IconRobot, IconTrash, IconUpload,
} from '@tabler/icons-react';
import {
  CreateNoteRequest, MAX_PINNED_NOTES_PER_PROJECT, Source, SourceDetailResponse,
  SourceStatus, SOURCE_TYPE_GDRIVE, SOURCE_TYPE_NOTE, UpdateNoteRequest, canSync,
  formatBytes, isGroupSource, sourcesApi, SUPPORTED_TYPES, SUPPORTED_DASHBOARD_TYPES_DISPLAY,
} from '@/lib/sources-api';
import { connectorsApi, summarizeSelections } from '@/lib/connectors-api';
import { useRole } from '@/lib/role';
import AddExternalSourceModal from '@/components/connectors/AddExternalSourceModal';
import NoteEditorModal from './NoteEditorModal';

const POLL_INTERVAL_MS = 3000;

// Statuses that mean "the worker still has work to do", so the list keeps
// polling. `syncing` is a group source whose children are still being ingested.
const IN_FLIGHT_STATUSES: readonly SourceStatus[] = ['pending', 'processing', 'syncing'];

const STATUS_COLOR: Record<SourceStatus, string> = {
  pending: 'gray',
  processing: 'blue',
  ready: 'green',
  failed: 'red',
  syncing: 'blue',
  partial: 'yellow',
};

type Filter = 'all' | 'documents' | 'notes' | 'drive';

function isNote(s: Source): boolean {
  return s.type === SOURCE_TYPE_NOTE;
}

function isInFlight(s: Source): boolean {
  return IN_FLIGHT_STATUSES.includes(s.status);
}

function typeIcon(type: string) {
  const props = { size: 18, stroke: 1.5 };
  switch (type) {
    case SOURCE_TYPE_NOTE: return <IconNote {...props} />;
    case SOURCE_TYPE_GDRIVE: return <IconBrandGoogleDrive {...props} />;
    case 'docx': return <IconFileTypeDoc {...props} />;
    case 'xlsx': return <IconFileTypeXls {...props} />;
    case 'csv': return <IconFileTypeCsv {...props} />;
    case 'md': return <IconMarkdown {...props} />;
    case 'url': return <IconLink {...props} />;
    default: return <IconFile {...props} />;
  }
}

// syncSummary renders a group source's last reconcile as a compact line, e.g.
// "3 added · 1 updated · 2 skipped".
function syncSummary(s: Source): string {
  const c = s.sync_counters;
  if (!c) return '—';
  const parts: string[] = [];
  if (c.added) parts.push(`${c.added} added`);
  if (c.updated) parts.push(`${c.updated} updated`);
  if (c.deleted) parts.push(`${c.deleted} deleted`);
  if (c.skipped) parts.push(`${c.skipped} skipped`);
  if (c.failed) parts.push(`${c.failed} failed`);
  return parts.length > 0 ? parts.join(' · ') : 'No changes';
}

function fileExt(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

export interface KnowledgeSourcesPanelProps {
  projectId: string;
  // page: full standalone with title; wizard: no title, no project subtitle
  // (the wizard provides its own step heading).
  variant: 'page' | 'wizard';
  // intro renders an optional caller-supplied paragraph between the
  // header and the upload card. Used by the standalone page to mention
  // the parent project; the wizard supplies its own copy.
  intro?: React.ReactNode;
  // onReadyChange is invoked when the count of "ready" sources changes.
  // The wizard uses this to gate "Next" until at least one source is
  // ready.
  onReadyChange?: (count: number) => void;
}

// KnowledgeSourcesPanel renders the full sources management UI: upload,
// URL ingest, list, status polling, preview drawer, delete confirm modal.
// It is shared between the standalone /projects/[id]/sources page and
// the pack-gen wizard.
export default function KnowledgeSourcesPanel({
  projectId, variant, intro, onReadyChange,
}: KnowledgeSourcesPanelProps) {
  const { isAdmin } = useRole();
  const [error, setError] = useState<string | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [usedBytes, setUsedBytes] = useState(0);
  const [maxBytes, setMaxBytes] = useState(0);

  const [filter, setFilter] = useState<Filter>('all');

  const [uploading, setUploading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [urlValue, setUrlValue] = useState('');
  const [urlSubmitting, setUrlSubmitting] = useState(false);

  const [detail, setDetail] = useState<SourceDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<Source | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Note editor: opened == true && editing == null → create; otherwise edit.
  const [noteEditorOpened, setNoteEditorOpened] = useState(false);
  const [noteBeingEdited, setNoteBeingEdited] = useState<Source | null>(null);

  const [driveModalOpened, setDriveModalOpened] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  // Connectors are off by default, so the Drive entry point stays hidden until
  // the backend confirms the routes are actually being served.
  const [driveAvailable, setDriveAvailable] = useState(false);

  const fileInputResetRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!isAdmin) {
      setDriveAvailable(false);
      return;
    }
    let cancelled = false;
    connectorsApi.available(projectId).then((ok) => {
      if (!cancelled) setDriveAvailable(ok);
    });
    return () => { cancelled = true; };
  }, [isAdmin, projectId]);

  const refreshList = async () => {
    setRefreshing(true);
    try {
      const resp = await sourcesApi.list(projectId);
      setSources(resp.sources || []);
      setUsedBytes(resp.used_bytes);
      setMaxBytes(resp.max_bytes);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    sourcesApi.list(projectId)
      .then((resp) => {
        if (cancelled) return;
        setSources(resp.sources || []);
        setUsedBytes(resp.used_bytes);
        setMaxBytes(resp.max_bytes);
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => { cancelled = true; };
  }, [projectId]);

  // Auto-poll while any source is pending, processing, or (for a group source)
  // still syncing its children.
  useEffect(() => {
    if (!sources.some(isInFlight)) return;
    const handle = setInterval(refreshList, POLL_INTERVAL_MS);
    return () => clearInterval(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, projectId]);

  // Notify parent of ready-count changes so the wizard can gate "Next".
  useEffect(() => {
    if (!onReadyChange) return;
    onReadyChange(sources.filter((s) => s.status === 'ready').length);
  }, [sources, onReadyChange]);

  const onSelectFile = async (file: File | null) => {
    if (!file) return;
    const ext = fileExt(file.name);
    if (!SUPPORTED_TYPES.includes(ext as typeof SUPPORTED_TYPES[number])) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Unsupported file type',
        message: `Only ${SUPPORTED_DASHBOARD_TYPES_DISPLAY} are supported. Selected: .${ext}`,
      });
      fileInputResetRef.current();
      return;
    }

    setUploading(true);
    try {
      const created = await sourcesApi.upload(projectId, file);
      notifications.show({
        color: 'green', icon: <IconCheck />, title: 'Upload accepted',
        message: `${file.name} queued for processing — refresh in a few seconds.`,
      });
      setSources((prev) => [created, ...prev]);
      setUsedBytes((b) => b + created.size_bytes);
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Upload failed',
        message: (e as Error).message,
      });
    } finally {
      setUploading(false);
      fileInputResetRef.current();
    }
  };

  const onAddURL = async () => {
    const url = urlValue.trim();
    if (!url) return;
    setUrlSubmitting(true);
    try {
      const created = await sourcesApi.uploadURL(projectId, { url });
      notifications.show({
        color: 'green', icon: <IconCheck />, title: 'URL added',
        message: `${url} fetched and queued for indexing.`,
      });
      setSources((prev) => [created, ...prev]);
      setUsedBytes((b) => b + created.size_bytes);
      setUrlValue('');
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'URL fetch failed',
        message: (e as Error).message,
      });
    } finally {
      setUrlSubmitting(false);
    }
  };

  const openDetail = async (src: Source) => {
    setDetail(null);
    setDetailLoading(true);
    try {
      const resp = await sourcesApi.get(projectId, src.id);
      setDetail(resp);
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Failed to load source',
        message: (e as Error).message,
      });
    } finally {
      setDetailLoading(false);
    }
  };

  // --- External-storage (Google Drive) flows ---

  const handleExternalCreated = (created: Source) => {
    setSources((prev) => [created, ...prev]);
    notifications.show({
      color: 'green', icon: <IconCheck />, title: 'Drive source added',
      message: `${created.name} is being indexed — this can take a few minutes for a large folder.`,
    });
  };

  // syncNow re-reconciles a group source. The backend rejects a sync that
  // overlaps a prior run with 409, which surfaces here verbatim.
  const syncNow = async (s: Source) => {
    setSyncingId(s.id);
    try {
      const updated = await sourcesApi.sync(projectId, s.id);
      setSources((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
      notifications.show({
        color: 'blue', icon: <IconRefresh />, title: 'Sync started',
        message: `${s.name} is being re-checked against Google Drive.`,
      });
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Sync failed',
        message: (e as Error).message,
      });
    } finally {
      setSyncingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await sourcesApi.delete(projectId, deleteTarget.id);
      notifications.show({
        color: 'green', icon: <IconCheck />, title: 'Source deleted',
        message: `${deleteTarget.name} has been removed.`,
      });
      setSources((prev) => prev.filter((s) => s.id !== deleteTarget.id));
      setUsedBytes((b) => Math.max(0, b - deleteTarget.size_bytes));
      setDeleteTarget(null);
      if (detail?.source.id === deleteTarget.id) setDetail(null);
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Delete failed',
        message: (e as Error).message,
      });
    } finally {
      setDeleting(false);
    }
  };

  // --- Note flows ---

  const pinnedNoteCount = useMemo(
    () => sources.filter((s) => isNote(s) && s.pinned).length,
    [sources],
  );

  const handleCreateNote = async (req: CreateNoteRequest) => {
    const created = await sourcesApi.createNote(projectId, req);
    setSources((prev) => [created, ...prev]);
    notifications.show({
      color: 'green', icon: <IconCheck />, title: 'Note added',
      message: `${created.name} queued for embedding.`,
    });
  };

  const handleUpdateNote = async (sourceId: string, req: UpdateNoteRequest) => {
    const updated = await sourcesApi.updateNote(projectId, sourceId, req);
    setSources((prev) => prev.map((s) => (s.id === sourceId ? updated : s)));
    notifications.show({
      color: 'green', icon: <IconCheck />, title: 'Note updated',
      message: `${updated.name} saved.`,
    });
  };

  const togglePinned = async (s: Source) => {
    try {
      const updated = await sourcesApi.updateNote(projectId, s.id, { pinned: !s.pinned });
      setSources((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Failed to update pin',
        message: (e as Error).message,
      });
    }
  };

  const retryFailed = async (s: Source) => {
    if (!isNote(s)) return; // documents have their own retry path (re-upload)
    try {
      // PATCH with no fields resets failed → pending and re-runs the worker.
      const updated = await sourcesApi.updateNote(projectId, s.id, {});
      setSources((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
      notifications.show({
        color: 'blue', icon: <IconRefresh />, title: 'Retrying',
        message: `${s.name} is being re-embedded.`,
      });
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Retry failed',
        message: (e as Error).message,
      });
    }
  };

  const usagePct = maxBytes > 0 ? (usedBytes / maxBytes) * 100 : 0;
  const usageColor = usagePct >= 90 ? 'red' : usagePct >= 70 ? 'yellow' : 'blue';

  const hasDriveSources = useMemo(() => sources.some(isGroupSource), [sources]);

  const visibleSources = useMemo(() => {
    if (filter === 'documents') return sources.filter((s) => !isNote(s) && !isGroupSource(s));
    if (filter === 'notes') return sources.filter(isNote);
    if (filter === 'drive') return sources.filter(isGroupSource);
    return sources;
  }, [filter, sources]);

  return (
    <Stack gap="md">
      {variant === 'page' && (
        <Box>
          <Title order={2}>Knowledge Sources</Title>
          {intro}
        </Box>
      )}

      {error && (
        <Alert color="red" icon={<IconAlertCircle />} title="Error">
          {error}
        </Alert>
      )}

      <Card withBorder padding="md">
        <Stack gap="sm">
          <Group justify="space-between" wrap="nowrap" align="flex-start">
            <Stack gap={4} style={{ flex: 1 }}>
              <Group gap="xs">
                <FileButton
                  resetRef={fileInputResetRef}
                  onChange={onSelectFile}
                  accept={SUPPORTED_TYPES.map((t) => `.${t}`).join(',')}
                  disabled={uploading}
                >
                  {(props) => (
                    <Button
                      {...props}
                      leftSection={<IconUpload size={16} />}
                      loading={uploading}
                    >
                      Upload file
                    </Button>
                  )}
                </FileButton>
                <Button
                  variant="default"
                  leftSection={<IconNote size={16} />}
                  onClick={() => { setNoteBeingEdited(null); setNoteEditorOpened(true); }}
                  data-testid="add-note-button"
                >
                  Add note
                </Button>
                {isAdmin && driveAvailable && (
                  <Button
                    variant="default"
                    leftSection={<IconBrandGoogleDrive size={16} />}
                    onClick={() => setDriveModalOpened(true)}
                    data-testid="add-drive-button"
                  >
                    Google Drive
                  </Button>
                )}
                <Tooltip label="Refresh list">
                  <ActionIcon
                    variant="subtle"
                    onClick={refreshList}
                    loading={refreshing}
                    aria-label="Refresh"
                  >
                    <IconRefresh size={16} />
                  </ActionIcon>
                </Tooltip>
              </Group>
              <Text size="xs" c="dimmed">
                Supported files: {SUPPORTED_DASHBOARD_TYPES_DISPLAY}. Notes: short inline guidance for the AI.
              </Text>
            </Stack>
            <Stack gap={4} style={{ minWidth: 220 }}>
              <Group justify="space-between" gap="xs">
                <Text size="xs" c="dimmed">Project storage</Text>
                <Text size="xs" fw={500}>
                  {formatBytes(usedBytes)} / {formatBytes(maxBytes)}
                </Text>
              </Group>
              <Progress value={usagePct} color={usageColor} size="sm" />
            </Stack>
          </Group>

          <Group gap="xs" align="flex-end">
            <TextInput
              label="Or fetch a website"
              placeholder="https://example.com"
              value={urlValue}
              onChange={(e) => setUrlValue(e.target.value)}
              style={{ flex: 1 }}
              leftSection={<IconLink size={14} />}
              size="xs"
            />
            <Button size="xs" variant="default" loading={urlSubmitting}
              onClick={onAddURL} disabled={!urlValue.trim()}>
              Add URL
            </Button>
          </Group>
        </Stack>
      </Card>

      <Group gap="xs">
        <Chip.Group multiple={false} value={filter} onChange={(v) => setFilter((v as Filter) || 'all')}>
          <Chip value="all" data-testid="filter-all">All</Chip>
          <Chip value="documents" data-testid="filter-documents">Documents</Chip>
          <Chip value="notes" data-testid="filter-notes">Notes</Chip>
          {hasDriveSources && (
            <Chip value="drive" data-testid="filter-drive">Google Drive</Chip>
          )}
        </Chip.Group>
        <Text size="xs" c="dimmed">
          Pinned: {pinnedNoteCount} / {MAX_PINNED_NOTES_PER_PROJECT}
        </Text>
      </Group>

      {visibleSources.length === 0 ? (
        <Card withBorder padding="xl">
          <Stack align="center" gap="xs">
            <IconFile size={32} stroke={1.5} color="var(--db-text-tertiary)" />
            <Text size="sm" c="dimmed">
              {filter === 'notes' ? 'No notes yet.'
                : filter === 'documents' ? 'No documents yet.'
                  : 'No sources yet.'}
            </Text>
            <Text size="xs" c="dimmed" ta="center">
              {filter === 'notes'
                ? 'Add a note to give the AI inline guidance — deprecated tables, glossary terms, anything operator-specific.'
                : 'Upload a Word doc, spreadsheet, text file — or paste a website URL — to give the AI more context about this project.'}
            </Text>
          </Stack>
        </Card>
      ) : (
        <Card withBorder padding={0}>
          <Table verticalSpacing="sm" horizontalSpacing="md" striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th></Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Size / chunks</Table.Th>
                <Table.Th>Created</Table.Th>
                <Table.Th></Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {visibleSources.map((s) => {
                const note = isNote(s);
                const group = isGroupSource(s);
                const rowTestId = group
                  ? 'source-row-drive'
                  : note ? 'source-row-note' : 'source-row-document';
                return (
                  <Table.Tr key={s.id} data-testid={rowTestId}>
                    <Table.Td>{typeIcon(s.type)}</Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap">
                        <Text size="sm" fw={500}>{s.name}</Text>
                        {group && (
                          <Tooltip label={`${summarizeSelections(s.selections)} picked in Google Drive`}>
                            <Badge color="blue" variant="light" leftSection={<IconBrandGoogleDrive size={10} />} data-testid="origin-gdrive-badge">
                              Google Drive
                            </Badge>
                          </Tooltip>
                        )}
                        {note && s.pinned && (
                          <Tooltip label="Pinned — always included in retrieval">
                            <Badge color="orange" variant="light" leftSection={<IconPinFilled size={10} />}>
                              pinned
                            </Badge>
                          </Tooltip>
                        )}
                        {s.origin === 'ask' && (
                          <Tooltip label="Created by applying an Ask proposal">
                            <Badge color="grape" variant="light" leftSection={<IconRobot size={10} />} data-testid="origin-ask-badge">
                              via Ask
                            </Badge>
                          </Tooltip>
                        )}
                        {s.category && (
                          <Badge color="gray" variant="light" data-testid="note-category-badge">
                            {s.category}
                          </Badge>
                        )}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap">
                        <Tooltip
                          label={s.error || (group ? syncSummary(s) : `Status: ${s.status}`)}
                          disabled={!s.error && !group}
                          multiline
                          w={300}
                        >
                          <Badge
                            color={STATUS_COLOR[s.status]}
                            variant="light"
                            leftSection={
                              isInFlight(s)
                                ? <Loader size={10} color={STATUS_COLOR[s.status]} />
                                : null
                            }
                          >
                            {s.status}
                          </Badge>
                        </Tooltip>
                        {s.status === 'failed' && note && (
                          <Tooltip label="Retry embedding">
                            <ActionIcon
                              size="xs"
                              variant="light"
                              color="blue"
                              onClick={() => retryFailed(s)}
                              aria-label="Retry"
                              data-testid="note-retry-button"
                            >
                              <IconRefresh size={12} />
                            </ActionIcon>
                          </Tooltip>
                        )}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c="dimmed" data-testid={group ? 'drive-file-count' : undefined}>
                        {group
                          // A group holds no bytes or chunks of its own — the files it
                          // expanded into do. Show the reconcile's file count instead.
                          ? `${s.file_count ?? 0} file${(s.file_count ?? 0) === 1 ? '' : 's'}`
                          : note
                            ? (s.status === 'ready' ? `${s.chunk_count} chunks` : '—')
                            : `${formatBytes(s.size_bytes)} · ${s.status === 'ready' ? s.chunk_count : '—'} chunks`}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="xs" c="dimmed">
                        {new Date(s.created_at).toLocaleString()}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap" justify="flex-end">
                        {/* Sources ingested from Drive outlive the feature being
                            turned off, but the sync route goes with it — so the
                            rows stay and the action does not. */}
                        {group && isAdmin && driveAvailable && (
                          <Tooltip label={canSync(s) ? 'Re-check Google Drive for changes' : 'A sync is already running'}>
                            <ActionIcon
                              variant="light"
                              color="blue"
                              onClick={() => syncNow(s)}
                              loading={syncingId === s.id}
                              disabled={!canSync(s)}
                              aria-label="Sync now"
                              data-testid="drive-sync-button"
                            >
                              <IconRefresh size={16} />
                            </ActionIcon>
                          </Tooltip>
                        )}
                        {note && (
                          <Tooltip label={s.pinned ? 'Unpin' : 'Pin'}>
                            <Switch
                              size="sm"
                              checked={!!s.pinned}
                              onChange={() => togglePinned(s)}
                              aria-label={s.pinned ? 'Unpin' : 'Pin'}
                              data-testid="row-pin-switch"
                              thumbIcon={s.pinned ? <IconPinFilled size={10} /> : <IconPin size={10} />}
                            />
                          </Tooltip>
                        )}
                        {note && (
                          <Tooltip label="Edit note">
                            <ActionIcon
                              variant="subtle"
                              onClick={() => { setNoteBeingEdited(s); setNoteEditorOpened(true); }}
                              aria-label="Edit note"
                              data-testid="note-edit-button"
                            >
                              <IconEdit size={16} />
                            </ActionIcon>
                          </Tooltip>
                        )}
                        {!note && (
                          <Tooltip label={group ? 'View selections and sync summary' : 'Preview extracted text'}>
                            <ActionIcon
                              variant="subtle"
                              onClick={() => openDetail(s)}
                              disabled={group ? isInFlight(s) : s.status !== 'ready'}
                              aria-label="Preview"
                            >
                              <IconEye size={16} />
                            </ActionIcon>
                          </Tooltip>
                        )}
                        {!note && !group && s.type !== 'url' && (
                          <Tooltip label="Download original">
                            <ActionIcon
                              component="a"
                              href={sourcesApi.blobURL(projectId, s.id)}
                              variant="subtle"
                              aria-label="Download"
                            >
                              <IconDownload size={16} />
                            </ActionIcon>
                          </Tooltip>
                        )}
                        <Tooltip label="Delete">
                          <ActionIcon
                            variant="subtle"
                            color="red"
                            onClick={() => setDeleteTarget(s)}
                            aria-label="Delete"
                          >
                            <IconTrash size={16} />
                          </ActionIcon>
                        </Tooltip>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Card>
      )}

      <Drawer
        opened={detail !== null || detailLoading}
        onClose={() => setDetail(null)}
        position="right"
        size="lg"
        title={detail ? <Text fw={600}>{detail.source.name}</Text> : 'Loading…'}
      >
        {detailLoading && !detail && (
          <Group justify="center" mt="xl"><Loader /></Group>
        )}
        {detail && (
          <Stack gap="md">
            <Group gap="md" wrap="wrap">
              <Badge color={STATUS_COLOR[detail.source.status]} variant="light">
                {detail.source.status}
              </Badge>
              <Text size="xs" c="dimmed">
                {isGroupSource(detail.source)
                  ? `${detail.source.file_count ?? 0} files · ${syncSummary(detail.source)}`
                  : `${formatBytes(detail.source.size_bytes)} · ${detail.source.chunk_count} chunks${
                    detail.source.page_count ? ` · ${detail.source.page_count} pages` : ''}`}
              </Text>
            </Group>

            {detail.source.error && (
              <Alert color="red" icon={<IconAlertCircle />} title="Processing failed">
                {detail.source.error}
              </Alert>
            )}

            {isGroupSource(detail.source) ? (
              <Stack gap="md">
                {detail.source.last_synced_at && (
                  <Text size="xs" c="dimmed">
                    Last synced {new Date(detail.source.last_synced_at).toLocaleString()}
                  </Text>
                )}

                <Box>
                  <Text size="xs" tt="uppercase" c="dimmed" fw={600} mb={4}>
                    Picked in Google Drive
                  </Text>
                  <Card withBorder padding="md" radius="sm">
                    <Stack gap={6}>
                      {(detail.source.selections || []).map((sel) => (
                        <Group key={sel.external_id} gap="xs" wrap="nowrap">
                          {sel.is_folder ? <IconFolder size={14} /> : <IconFile size={14} />}
                          <Text size="sm">{sel.name}</Text>
                        </Group>
                      ))}
                      {(detail.source.selections || []).length === 0 && (
                        <Text size="sm" c="dimmed">(no selections recorded)</Text>
                      )}
                    </Stack>
                  </Card>
                </Box>

                {(detail.source.last_sync_errors || []).length > 0 && (
                  <Box>
                    <Text size="xs" tt="uppercase" c="dimmed" fw={600} mb={4}>
                      Skipped or failed files
                    </Text>
                    <Card withBorder padding={0} radius="sm">
                      <Table verticalSpacing="xs" horizontalSpacing="sm" data-testid="sync-errors-table">
                        <Table.Tbody>
                          {(detail.source.last_sync_errors || []).map((e) => (
                            <Table.Tr key={e.external_id}>
                              <Table.Td><Text size="xs" fw={500}>{e.name}</Text></Table.Td>
                              <Table.Td><Text size="xs" c="dimmed">{e.reason}</Text></Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                    </Card>
                  </Box>
                )}

                <Text size="xs" c="dimmed">
                  Individual files ingested from this selection are indexed for retrieval and
                  cited in the agent&apos;s answers, but are not listed separately.
                </Text>
              </Stack>
            ) : (
              <Box>
                <Text size="xs" tt="uppercase" c="dimmed" fw={600} mb={4}>
                  Extracted text preview
                </Text>
                <Card withBorder padding="md" radius="sm">
                  <Text size="sm" style={{ whiteSpace: 'pre-wrap', fontFamily: 'var(--mantine-font-family-monospace)' }}>
                    {detail.preview || '(no preview available)'}
                  </Text>
                </Card>
                {detail.preview_truncated && (
                  <Text size="xs" c="dimmed" mt={4}>
                    Showing first {detail.preview_max_chars} characters of{' '}
                    {detail.source.char_count.toLocaleString()} total.
                  </Text>
                )}
              </Box>
            )}

            <Group>
              {!isGroupSource(detail.source) && detail.source.type !== 'url' && (
                <Button
                  component="a"
                  href={sourcesApi.blobURL(projectId, detail.source.id)}
                  variant="default"
                  leftSection={<IconDownload size={16} />}
                >
                  Download original
                </Button>
              )}
              <Button
                color="red"
                variant="subtle"
                leftSection={<IconTrash size={16} />}
                onClick={() => setDeleteTarget(detail.source)}
              >
                Delete
              </Button>
            </Group>
          </Stack>
        )}
      </Drawer>

      <NoteEditorModal
        opened={noteEditorOpened}
        onClose={() => setNoteEditorOpened(false)}
        editing={noteBeingEdited}
        pinnedNoteCount={pinnedNoteCount}
        pinnedCap={MAX_PINNED_NOTES_PER_PROJECT}
        onCreate={handleCreateNote}
        onUpdate={handleUpdateNote}
      />

      {isAdmin && driveAvailable && (
        <AddExternalSourceModal
          opened={driveModalOpened}
          onClose={() => setDriveModalOpened(false)}
          projectId={projectId}
          onCreated={handleExternalCreated}
        />
      )}

      <Modal
        opened={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="Delete source?"
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            This will permanently remove <strong>{deleteTarget?.name}</strong>,
            its extracted chunks, and its vectors from the search index.
          </Text>
          <Text size="xs" c="dimmed">
            {deleteTarget && isGroupSource(deleteTarget)
              ? 'Every file ingested from this Drive selection is removed too. Nothing is deleted in Google Drive itself, and the connection stays available for other sources. This cannot be undone.'
              : deleteTarget && isNote(deleteTarget)
                ? 'The note body will also be deleted. This cannot be undone.'
                : 'The original uploaded file will also be deleted from storage. This cannot be undone.'}
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button color="red" loading={deleting} onClick={confirmDelete}>
              Delete
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

