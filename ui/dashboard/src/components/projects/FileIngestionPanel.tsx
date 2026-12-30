'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, FileButton, Group, List, Loader, Stack, Table, Text } from '@mantine/core';
import { usePermissions } from '@/components/PermissionProvider';
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconCircleX,
  IconDatabaseImport,
  IconSparkles,
  IconUpload,
} from '@tabler/icons-react';
import {
  CheckResult,
  IngestionLoad,
  IngestionResult,
  IngestionSession,
  IngestionState,
  PROCESSING_STATES,
  ingestionApi,
} from '@/lib/ingestion-api';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';

// FileIngestionPanel is the shared "upload files → build a warehouse" surface.
// It renders in two places via `variant`:
//   - 'page'   : the project's Data Sources → Files view (standalone), which
//                offers a "Run discovery" shortcut once the warehouse is ready.
//   - 'wizard' : a step inside the generate-pack wizard, where reaching the
//                ready state hands control back to the wizard (which continues
//                to schema-indexing + pack generation) — so no discovery CTA.
// The panel is header-less; the container renders its own title.
export interface FileIngestionPanelProps {
  projectId: string;
  variant: 'page' | 'wizard';
  // Fired whenever the session's ready-ness changes, so a hosting wizard can
  // unlock its Next / auto-advance once the warehouse is built + reconciled.
  onReadyChange?: (ready: boolean) => void;
  // Fired on every session refresh so a container can react to state changes
  // (e.g. re-fetch the project once its warehouse has been wired).
  onSessionChange?: (session: IngestionSession | null) => void;
  intro?: string;
}

const STATE_LABEL: Record<IngestionState, string> = {
  uploading: 'Waiting for files',
  queued: 'Queued',
  reading: 'Reading your files',
  loading: 'Copying the warehouse',
  verifying: 'Checking against your totals',
  indexing: 'Indexing the warehouse',
  ready: 'Ready',
  failed: 'Failed',
};

function isProcessing(state: IngestionState | undefined): boolean {
  return state !== undefined && PROCESSING_STATES.includes(state);
}

function fmtNumber(n: number): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export default function FileIngestionPanel({
  projectId,
  variant,
  onReadyChange,
  onSessionChange,
  intro,
}: FileIngestionPanelProps) {
  // Loading files changes the project (project.edit); starting a run from
  // here is running discovery (discovery.run). A reader sees the files and
  // the state, not controls the API would refuse.
  const { can } = usePermissions();
  const mayLoad = can('project.edit', 'member');
  const mayDiscover = can('discovery.run', 'member');
  const [session, setSession] = useState<IngestionSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discoverStarted, setDiscoverStarted] = useState(false);
  const [history, setHistory] = useState<IngestionLoad[]>([]);
  // Executive Summaries is a separate plan-gated feature. The post-discovery
  // "View report" link is always shown; when the deployment isn't entitled it
  // routes to the feature's upgrade page instead of the unregistered report
  // route. Availability comes from the shared capability map.
  const { enabled: execSummaryEnabled } = useFeatureEnabled('executive-summary');
  const resetRef = useRef<() => void>(null);

  // Centralize session updates so onSessionChange / onReadyChange fire from a
  // single place regardless of which handler produced the new session.
  const applySession = useCallback(
    (s: IngestionSession | null) => {
      setSession(s);
      onSessionChange?.(s);
      onReadyChange?.(s?.state === 'ready');
    },
    [onSessionChange, onReadyChange],
  );

  // Every change to the session — an upload, a removal, a run — answers with
  // a snapshot of the whole session. Sent
  // concurrently, a slower one can land last with an older snapshot and undo a
  // newer change on screen while the server keeps it. So they go one at a
  // time: each starts once the previous has answered, and responses arrive in
  // the order the writes committed.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const serialize = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(fn, fn);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const refresh = useCallback(async () => {
    try {
      applySession(await ingestionApi.get(projectId));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [projectId, applySession]);

  useEffect(() => {
    let cancelled = false;
    ingestionApi
      .get(projectId)
      .then((s) => {
        if (cancelled) return;
        applySession(s);
      })
      .catch((e) => !cancelled && setError((e as Error).message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // applySession is stable per the callbacks it closes over; re-running only
    // on projectId change is intentional (avoid a refetch loop on every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // The load history, refreshed whenever a run ends.
  useEffect(() => {
    if (!session || isProcessing(session.state)) return;
    let cancelled = false;
    ingestionApi
      .loads(projectId)
      .then((l) => !cancelled && setHistory(l ?? []))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId, session?.state, session?.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll while the worker is actively processing.
  useEffect(() => {
    if (!isProcessing(session?.state)) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [session?.state, refresh]);

  // A discovery run belongs to a specific built warehouse. Once the session
  // leaves ready (a new upload/remove/rerun rebuilds it), clear the flag so the
  // card offers "Run discovery" again for the updated warehouse.
  useEffect(() => {
    if (session?.state !== 'ready') setDiscoverStarted(false);
  }, [session?.state]);

  const handleUpload = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      // Reflect each successful upload immediately so a later failure in the
      // batch still leaves the already-persisted files visible.
      for (const f of files) {
        applySession(await serialize(() => ingestionApi.uploadFile(projectId, f)));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUploading(false);
      resetRef.current?.();
    }
  };

  const handleRemove = async (fileId: string) => {
    setError(null);
    try {
      applySession(await serialize(() => ingestionApi.removeFile(projectId, fileId)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRun = async (rebuild = false) => {
    setBusy(true);
    setError(null);
    try {
      applySession(await serialize(() => ingestionApi.run(projectId, { rebuild })));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async () => {
    setBusy(true);
    setError(null);
    try {
      applySession(await serialize(() => ingestionApi.undo(projectId)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDiscover = async () => {
    setBusy(true);
    setError(null);
    try {
      await ingestionApi.discover(projectId);
      setDiscoverStarted(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <Group justify="center" my="xl">
        <Loader />
      </Group>
    );
  }

  const files = session?.files ?? [];
  const hasWarehouse = history.some((l) => l.status === 'ready');
  const waiting = files.filter((f) => !f.load_id && ['csv', 'xlsx', 'xlsm', 'xls'].includes(f.type));
  const processing = isProcessing(session?.state);
  const ready = session?.state === 'ready';

  return (
    <Stack gap="md">
      {intro && (
        <Text c="dimmed" size="sm">
          {intro}
        </Text>
      )}

      {error && (
        <Alert color="red" icon={<IconAlertTriangle size={16} />} onClose={() => setError(null)} withCloseButton>
          {error}
        </Alert>
      )}

      {session && (
        <Group gap="xs">
          <Text size="sm" fw={600}>
            Status:
          </Text>
          <Badge
            color={session.state === 'failed' ? 'red' : ready ? 'green' : 'blue'}
            variant="light"
            leftSection={processing ? <Loader size={10} /> : undefined}
          >
            {STATE_LABEL[session.state]}
          </Badge>
          {session.rows_loaded > 0 && (
            <Text size="sm" c="dimmed">
              {fmtNumber(session.rows_loaded)} rows loaded
            </Text>
          )}
        </Group>
      )}

      {session?.state === 'failed' && session.error && (
        <Alert color="red" icon={<IconAlertTriangle size={16} />}>
          {session.error}
        </Alert>
      )}

      {/* Upload */}
      <Card withBorder padding="md">
        <Group justify="space-between" align="center">
          <div>
            <Text fw={600}>Files</Text>
            <Text size="xs" c="dimmed">
              xlsx, xlsm, xls, csv (data) · pdf, docx, pptx, md, txt (context)
            </Text>
          </div>
          {mayLoad && (
            <FileButton onChange={handleUpload} multiple resetRef={resetRef}>
              {(props) => (
                <Button {...props} leftSection={<IconUpload size={16} />} loading={uploading} variant="light">
                  Add files
                </Button>
              )}
            </FileButton>
          )}
        </Group>

        {files.length > 0 && (
          <Table mt="md" verticalSpacing="xs" highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {files.map((f) => (
                <Table.Tr key={f.id}>
                  <Table.Td>
                    <Text size="sm">{f.name}</Text>
                    {/* What the file checks found, e.g. macros that were not run. */}
                    {(f.notes ?? []).map((n) => (
                      <Text key={n} size="xs" c="dimmed">
                        {n}
                      </Text>
                    ))}
                  </Table.Td>
                  <Table.Td>{f.type}</Table.Td>
                  <Table.Td>
                    <Badge size="sm" color={f.status === 'failed' ? 'red' : 'gray'} variant="light">
                      {f.status}
                    </Badge>
                    {f.error && (
                      <Text size="xs" c="red">
                        {f.error}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {!processing && mayLoad && (
                      <Button size="compact-xs" variant="subtle" color="red" onClick={() => handleRemove(f.id)}>
                        Remove
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}

        {mayLoad && (
        <Group mt="md">
          <Button
            leftSection={<IconDatabaseImport size={16} />}
            onClick={() => handleRun(false)}
            loading={busy && !processing}
            disabled={files.length === 0 || processing || (hasWarehouse && waiting.length === 0)}
          >
            {hasWarehouse ? `Load ${waiting.length === 1 ? 'the new file' : 'new files'}` : 'Build warehouse'}
          </Button>
          {hasWarehouse && (
            <Button variant="light" onClick={() => handleRun(true)} disabled={processing || busy}>
              Rebuild from all files
            </Button>
          )}
          {session?.undo_load_id && !processing && (
            <Button variant="subtle" color="gray" onClick={handleUndo} disabled={busy}>
              Undo the last load
            </Button>
          )}
        </Group>
        )}
      </Card>

      {session?.result && <ResultCard result={session.result} failed={session.state === 'failed'} />}

      {history.length > 1 && <HistoryCard history={history} />}

      {/* Discover — page variant only. In the wizard the ready state hands
          control back to the pack-generation flow instead. */}
      {variant === 'page' && ready && (
        <Card withBorder padding="md">
          <Group justify="space-between" align="center">
            <div>
              <Text fw={600}>Warehouse ready</Text>
              <Text size="xs" c="dimmed">
                Run discovery to generate insights, recommendations and the executive summary.
              </Text>
            </div>
            {discoverStarted ? (
              // Always show the report link; when Executive Summaries isn't on
              // this plan it routes to the upgrade page rather than 404ing.
              <Button
                component="a"
                href={execSummaryEnabled
                  ? `/projects/${projectId}/exec-summaries`
                  : `/projects/${projectId}/features/executive-summary`}
                variant="light"
              >
                View report
              </Button>
            ) : (
              mayDiscover && (
                <Button leftSection={<IconSparkles size={16} />} onClick={handleDiscover} loading={busy}>
                  Run discovery
                </Button>
              )
            )}
          </Group>
        </Card>
      )}
    </Stack>
  );
}

// ResultCard shows what the last load built: the model's summary, the tables,
// every check against the files' own totals and the assumptions it made. On a
// failed load it shows the same, so the user sees what did not tie.
function ResultCard({ result, failed }: { result: IngestionResult; failed: boolean }) {
  const tables = result.tables ?? [];
  const checks = result.checks ?? [];
  const assumptions = result.assumptions ?? [];
  const reviewProblems = result.review && !result.review.ok ? result.review.problems ?? [] : [];
  return (
    <Card withBorder padding="md">
      <Text fw={600}>{failed ? 'What the last attempt built' : 'What was built'}</Text>
      {result.verdict && (
        <Group gap="xs" mt={4}>
          <Badge variant="light">{VERDICT_LABEL[result.verdict.kind] ?? result.verdict.kind}</Badge>
          <Text size="sm">{result.verdict.explanation}</Text>
        </Group>
      )}
      {result.summary && (
        <Text size="sm" mt={4}>
          {result.summary}
        </Text>
      )}

      {tables.length > 0 && (
        <Table mt="sm" verticalSpacing={4}>
          <Table.Tbody>
            {tables.map((t) => (
              <Table.Tr key={t.name}>
                <Table.Td>
                  <Text size="sm" ff="monospace">
                    {t.name}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Text size="xs" c="dimmed">
                    {t.description}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Text size="xs" c="dimmed" ta="right">
                    {fmtNumber(t.rows)} rows
                  </Text>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}

      {checks.length > 0 && (
        <>
          <Text fw={600} size="sm" mt="md">
            Checked against your files&apos; own totals
          </Text>
          <Table mt={4} verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Total</Table.Th>
                <Table.Th>Your file</Table.Th>
                <Table.Th>Loaded</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {checks.map((c, i) => (
                <CheckRow key={i} check={c} />
              ))}
            </Table.Tbody>
          </Table>
        </>
      )}

      {(result.no_totals ?? []).map((n) => (
        <Text key={n} size="xs" c="dimmed" mt={4}>
          No totals in the files to check: {n}
        </Text>
      ))}

      {reviewProblems.length > 0 && (
        <>
          <Text fw={600} size="sm" mt="md">
            The review found
          </Text>
          <List size="sm" mt={4}>
            {reviewProblems.map((p) => (
              <List.Item key={p}>{p}</List.Item>
            ))}
          </List>
        </>
      )}

      {assumptions.length > 0 && (
        <>
          <Text fw={600} size="sm" mt="md">
            What we assumed
          </Text>
          <List size="sm" mt={4}>
            {assumptions.map((a) => (
              <List.Item key={a}>{a}</List.Item>
            ))}
          </List>
        </>
      )}
    </Card>
  );
}

function CheckRow({ check }: { check: CheckResult }) {
  const where = check.sheet ? `${check.file} · ${check.sheet}!${check.cell}` : `${check.file} · ${check.cell}`;
  return (
    <Table.Tr>
      <Table.Td>
        <Text size="sm">{check.description}</Text>
        <Text size="xs" c="dimmed">
          {where}
        </Text>
        {!check.ok && check.problem && (
          <Text size="xs" c="red">
            {check.problem}
          </Text>
        )}
      </Table.Td>
      <Table.Td>{fmtFigure(check.expected)}</Table.Td>
      <Table.Td>{fmtFigure(check.actual)}</Table.Td>
      <Table.Td>
        {check.ok ? (
          <Badge color="green" variant="light" leftSection={<IconCircleCheck size={12} />}>
            ties
          </Badge>
        ) : (
          <Badge color="red" variant="light" leftSection={<IconCircleX size={12} />}>
            does not tie
          </Badge>
        )}
      </Table.Td>
    </Table.Tr>
  );
}

// fmtFigure shows an exact decimal string readably without losing it to a
// float: grouping only, at most a few decimals.
function fmtFigure(v: string): string {
  if (!v) return '—';
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: 4 }) : v;
}

const VERDICT_LABEL: Record<string, string> = {
  append: 'Appended',
  replace_slice: 'Replaced a part',
  add_tables: 'Added tables',
  rebuild: 'Rebuilt',
};

const LOAD_STATUS: Record<IngestionLoad['status'], { label: string; color: string }> = {
  running: { label: 'running', color: 'blue' },
  ready: { label: 'live', color: 'green' },
  failed: { label: 'not loaded', color: 'red' },
  undone: { label: 'undone', color: 'gray' },
};

// HistoryCard lists every load, newest first: when, what it was given, what
// it did. Only the newest load that went live is live; older ones were
// replaced by it.
function HistoryCard({ history }: { history: IngestionLoad[] }) {
  const liveId = history.find((l) => l.status === 'ready')?.id;
  return (
    <Card withBorder padding="md">
      <Text fw={600} mb="xs">
        Load history
      </Text>
      <Table verticalSpacing={4}>
        <Table.Tbody>
          {history.map((l) => {
            const st = l.status === 'ready' && l.id !== liveId ? { label: 'replaced', color: 'gray' } : LOAD_STATUS[l.status];
            const added = (l.files ?? []).filter((f) => f.new).map((f) => f.name);
            return (
              <Table.Tr key={l.id}>
                <Table.Td>
                  <Text size="xs" c="dimmed">
                    {new Date(l.started_at).toLocaleString()}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Text size="sm">
                    {l.result?.verdict?.explanation ||
                      (l.action === 'rebuild' ? 'Rebuilt from all files' : added.length ? `Loaded ${added.join(', ')}` : 'Load')}
                  </Text>
                  {l.status === 'failed' && l.error && (
                    <Text size="xs" c="red" lineClamp={2}>
                      {l.error}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td style={{ width: 1, whiteSpace: 'nowrap' }}>
                  {/* The column is 1px wide so it shrinks to the pill. A Badge clips
                      its label, so its minimum width is only its padding: without
                      a max-content minimum the pill shrinks to an empty capsule. */}
                  <Badge size="sm" variant="light" color={st.color} style={{ minWidth: 'max-content' }}>
                    {st.label}
                  </Badge>
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Card>
  );
}
