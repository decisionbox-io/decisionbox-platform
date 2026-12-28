'use client';

/**
 * SchemaIndexPanel renders the per-project schema-indexing lifecycle.
 * Always shows:
 *   - a progress bar (fills during schema_discovery, resets for blurb
 *     generation, fills again for embedding)
 *   - a phase label
 *   - the Retry / Re-index actions appropriate to the current status
 *
 * Poll cadence: 2s while the worker is active (pending_indexing /
 * indexing), stops once status settles. On ready / failed / empty
 * states the bar still renders (full for ready, empty otherwise) so
 * the UI never collapses — users asked for "progress bar always, for
 * better ux".
 *
 * When `debugLogsEnabled` is true (the same localStorage toggle used
 * for the discovery debug tail), the panel also renders a tail of
 * recent agent stderr lines, polled from /schema-index/logs every 2 s.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Anchor, Button, Group, Modal, Progress, ScrollArea, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconCheck, IconPlayerStop, IconRefresh, IconRotateClockwise } from '@tabler/icons-react';
import { api, objectNoun, SchemaIndexLogLine, SchemaIndexRun, SchemaIndexStatus } from '@/lib/api';

interface Props {
  projectId: string;
  onStatusChange?: (status: SchemaIndexStatus) => void;
  /**
   * Optional override for the heading. Defaults to "Schema index".
   * Plugin overlays may wrap this component with a custom title.
   */
  title?: string;
  /**
   * When true, the panel renders nothing while `status === 'ready'`.
   * Polling continues internally so the panel re-appears the moment
   * the status flips to anything actionable (`needs_reindex`,
   * `indexing`, `failed`, `cancelled`). Used by surfaces where the
   * "Ready" steady state is visual noise — the badge / helper copy
   * already convey the "ready" signal.
   */
  hideWhenReady?: boolean;
  /**
   * The project's primary datasource id. The per-datasource roll-up links only
   * this datasource's line to the Data Warehouse settings history (that page
   * shows the primary's history); other datasources' lines render without a
   * link, since there's no settings surface to navigate them to. Defaults to
   * the reserved default for a legacy single-warehouse project.
   */
  primaryDatasourceId?: string;
}

const POLL_MS = 2000;
const LOG_LIMIT = 300; // recent lines on first open; then since-cursor

const PHASE_LABELS: Record<string, string> = {
  structure_fingerprint: 'Checking for schema changes',
  listing_tables: 'Listing tables',
  schema_discovery: 'Discovering table schemas',
  describing_tables: 'Generating blurbs',
  embedding: 'Building vector index',
};

export function SchemaIndexPanel({ projectId, onStatusChange, title, hideWhenReady = false, primaryDatasourceId }: Props) {
  const [status, setStatus] = useState<SchemaIndexStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // Whether a re-index was asked for FROM THIS PAGE, which is what turns the
  // ordinary button into the override once the run comes back having kept the
  // index. Deliberately in-memory and deliberately never cleared: the override
  // is an answer to "I just pressed Re-index and it says nothing changed", so it
  // belongs to that visit and goes when the page is reloaded. See the `ready`
  // branch of renderActions for the whole rule.
  const [askedHere, setAskedHere] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(`db:showDebugLogs:${projectId}`) === '1';
  });
  const [logs, setLogs] = useState<SchemaIndexLogLine[]>([]);
  const [runs, setRuns] = useState<SchemaIndexRun[] | null>(null);
  // Per-datasource cache availability for the roll-up rows, keyed by
  // datasource id. Undefined for a datasource the API would not answer about
  // (one removed from the project but still in the history, or an API older
  // than the field) — never read as "gone".
  const [cachedByDatasource, setCachedByDatasource] = useState<Record<string, boolean>>({});
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  // Bumped by Retry / Re-index to restart the status poll loop: those actions
  // move a settled project back to pending_indexing, and polling stops once
  // settled — so without a restart the banner would sit on "Queued" until a
  // manual reload (now that Re-index is reachable from the ready state).
  const [pollNonce, setPollNonce] = useState(0);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const logTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const sinceRef = useRef<string>(''); // RFC3339 cursor for incremental log tail

  // Poll schema-index status.
  useEffect(() => {
    alive.current = true;
    const poll = async () => {
      try {
        const s = await api.getSchemaIndexStatus(projectId);
        if (!alive.current) return;
        setStatus(s);
        onStatusChange?.(s);
        if (s.status === 'pending_indexing' || s.status === 'indexing') {
          pollTimer.current = setTimeout(poll, POLL_MS);
        }
      } catch (e: unknown) {
        if (!alive.current) return;
        setError(e instanceof Error ? e.message : String(e));
        pollTimer.current = setTimeout(poll, POLL_MS * 2);
      }
    };
    poll();
    return () => {
      alive.current = false;
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, [projectId, onStatusChange, pollNonce]);

  // Refresh on tab focus: the status poll stops once settled, so an out-of-band
  // clear/rebuild (from Settings or another tab) would otherwise leave this
  // now-visible banner showing stale Ready/run counts. Re-polling status on
  // focus (via pollNonce) updates the status, and the roll-up effect below
  // refetches the runs whenever that status actually changed.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = () => setPollNonce((n) => n + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Per-datasource roll-up — the durable record. Fetch the run history once the
  // run settles (ready / failed / cancelled / needs_reindex). Keyed on the
  // settled status AND the per-run signals updated_at (stamped on every ready
  // completion) + error (stamped on failures): a fast Retry/Re-index that the
  // 2s poll never catches mid-run can settle back to the SAME status string, so
  // status alone wouldn't refetch and the roll-up would show stale counts.
  // Skips while indexing so it never fetches mid-run. Best-effort.
  const settledStatus = status?.status;
  const settledUpdatedAt = status?.updated_at;
  const settledError = status?.error;
  useEffect(() => {
    if (!settledStatus || settledStatus === 'pending_indexing' || settledStatus === 'indexing') return;
    let alive = true;
    // latest=true → the API returns one (newest) run per datasource via
    // aggregation, so the roll-up can't drop a datasource whose latest run fell
    // outside a bounded history page.
    api
      .listSchemaIndexRuns(projectId, undefined, undefined, true)
      .then((res) => { if (alive) setRuns(res.runs || []); })
      .catch(() => { /* roll-up is best-effort */ });
    return () => { alive = false; };
  }, [projectId, settledStatus, settledUpdatedAt, settledError]);

  // Whether each datasource in the roll-up still has a usable cache.
  //
  // The project-wide flag cannot answer this: it is true as soon as ONE
  // datasource has matching rows, so a secondary whose own rows expired kept a
  // green check and a historical table count here — while discovery skips that
  // datasource with a warning and runs without it. There is no other surface
  // that would say so: the settings panel mounts the per-datasource history
  // for the primary only.
  //
  // One request per datasource, on the same trigger as the roll-up itself (a
  // settled status, not the 2s poll), and skipped entirely when the
  // project-wide answer is already false, because the banner is amber then and
  // the roll-up is suppressed.
  //
  // Keyed on the same settle signals the roll-up uses, not on the datasource
  // ids alone. A re-index that repopulates one datasource leaves the id set
  // and the project-wide flag unchanged — the flag was already true on the
  // strength of another datasource — so ids alone would keep showing "no
  // usable cached schema" for a datasource that has just been rebuilt, and go
  // on recommending a re-index that already happened.
  const runDatasourceIds = useMemo(
    () => [...new Set((runs ?? []).map((r) => r.datasource_id).filter(Boolean))].sort().join(','),
    [runs]
  );
  const projectCached = status?.cached;
  useEffect(() => {
    if (!runDatasourceIds || projectCached === false) {
      setCachedByDatasource({});
      return;
    }
    let alive = true;
    const ids = runDatasourceIds.split(',');
    Promise.all(
      ids.map((id) =>
        api
          .getSchemaIndexStatus(projectId, id)
          .then((s) => [id, s.cached] as const)
          .catch(() => [id, undefined] as const)
      )
    ).then((pairs) => {
      if (!alive) return;
      const next: Record<string, boolean> = {};
      for (const [id, cached] of pairs) {
        if (typeof cached === 'boolean') next[id] = cached;
      }
      setCachedByDatasource(next);
    });
    return () => { alive = false; };
  }, [projectId, runDatasourceIds, projectCached, settledStatus, settledUpdatedAt, settledError, pollNonce]);

  // The API already returns one newest run per datasource; dedup defensively in
  // case an older client/server returns a full list.
  const latestByDatasource = useMemo(() => {
    const seen = new Map<string, SchemaIndexRun>();
    for (const run of runs ?? []) {
      if (!seen.has(run.datasource_id)) seen.set(run.datasource_id, run);
    }
    return Array.from(seen.values());
  }, [runs]);

  // canForce says the override is worth OFFERING, which is when ANY datasource
  // of the last run kept its index and still has a cache.
  //
  // `some`, not `every`. Requiring all of them made the override permanently
  // unreachable for a realistic project: a primary whose index is reused beside
  // a secondary that consistently rebuilds — because it has a table nothing can
  // describe, say — still reaches `ready`, and ordinary re-indexing goes on
  // keeping the primary. An operator could then never regenerate the primary's
  // descriptions or pick up a new business definition from the dashboard at
  // all. Forcing rebuilds the whole project, which the dialog says.
  //
  // It is only half of what decides the button: the override replaces the
  // ordinary action only when the operator ALSO asked for the re-index from
  // this page (askedHere). canForce alone persists with the last run's outcome,
  // and a button flipped on that alone would still be the override a week
  // later, leaving someone checking for drift with no cheap way to ask.
  //
  // A datasource whose cached schema has gone SINCE its run does not count
  // towards it: that one rebuilds on the next ordinary re-index whatever its
  // last run did, so it is not something to force past — and the panel is
  // simultaneously telling the operator to re-index. Both cache signals are
  // read, because they do not overlap: `projectCached` is the PRIMARY's, and
  // the per-datasource map is deliberately emptied while it is false (the
  // banner speaks for the project then), so reading the map alone would miss
  // exactly the case the banner is about.
  const canForce = useMemo(
    () =>
      projectCached !== false &&
      latestByDatasource.some(
        (r) =>
          r.status === 'ready' &&
          r.outcome === 'reused' &&
          cachedByDatasource[r.datasource_id] !== false,
      ),
    [projectCached, latestByDatasource, cachedByDatasource],
  );

  // Sync showLogs when the settings page flips the localStorage key.
  // Uses a storage event + a focus refetch so both same-tab and
  // cross-tab updates show up without a hard reload.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const refresh = () => {
      setShowLogs(window.localStorage.getItem(`db:showDebugLogs:${projectId}`) === '1');
    };
    window.addEventListener('storage', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('storage', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [projectId]);

  // Poll the log tail when showLogs is on AND a run is active or just
  // finished. We keep tailing for ~30s after "ready" / "failed" so the
  // final lines remain visible without needing another click.
  useEffect(() => {
    if (!showLogs) {
      if (logTimer.current) clearTimeout(logTimer.current);
      return;
    }
    let cancelled = false;
    const pullLogs = async () => {
      try {
        const since = sinceRef.current;
        const rows = await api.listSchemaIndexLogs(projectId, since || undefined, since ? 500 : LOG_LIMIT);
        if (cancelled) return;
        if (rows.length > 0) {
          setLogs((prev) => {
            const next = [...prev, ...rows];
            // Hard cap client-side memory.
            if (next.length > 2000) return next.slice(next.length - 2000);
            return next;
          });
          sinceRef.current = rows[rows.length - 1].created_at;
        }
      } catch {
        // Transient — keep polling. Don't surface to UI; the status
        // banner will scream first if the API's actually down.
      } finally {
        if (!cancelled) logTimer.current = setTimeout(pullLogs, POLL_MS);
      }
    };
    // Reset cursor on first open so we load the most-recent tail.
    sinceRef.current = '';
    setLogs([]);
    pullLogs();
    return () => {
      cancelled = true;
      if (logTimer.current) clearTimeout(logTimer.current);
    };
  }, [showLogs, projectId]);

  // reenterPending optimistically reflects the pending_indexing transition the
  // Retry/Re-index POST just made server-side, then restarts the poll loop.
  // Forcing the settled→pending step client-side guarantees the roll-up sees a
  // status transition when the run later settles (→ ready/failed) and refetches
  // the new run record — even for a fast re-index the 2s poll never catches
  // mid-run, or a retry that re-fails with the identical error.
  const reenterPending = () => {
    const pending: SchemaIndexStatus = { status: 'pending_indexing' };
    setStatus(pending);
    onStatusChange?.(pending);
    setPollNonce((n) => n + 1);
  };

  const handleRetry = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.retrySchemaIndex(projectId);
      reenterPending();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setCancelModalOpen(false);
    setBusy(true);
    setError(null);
    try {
      await api.cancelSchemaIndex(projectId);
      // Don't bother re-polling immediately — the worker writes
      // the "cancelled" status transition asynchronously; the
      // 2-second status poll will pick it up.
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleReindex = async (force = false) => {
    // Two different actions behind one button, and the dialog has to describe
    // the one that will actually happen.
    //
    // An ordinary re-index asks the agent to bring the index up to date: it
    // reads the structure cheaply and, when nothing has moved, keeps what is
    // there. So it does NOT drop the index, does not necessarily spend tokens,
    // and does not necessarily discard manual edits — promising all three would
    // be wrong in exactly the case that is now the common one.
    //
    // "Re-index anyway" forces a rebuild, and there the old wording is the
    // accurate one: the index is dropped, the tokens are spent, and every
    // manual edit goes.
    // Manual schema edits are discarded by any REBUILD, so the warning belongs
    // on both branches — an ordinary re-index is not a promise that nothing
    // will change. Deleting a table in the schema editor removes its cache row,
    // which is itself enough to make the next ordinary run rebuild (and restore
    // that table), so the case where the ordinary dialog would be wrong is not
    // hypothetical. Best-effort: a failed count must not block the re-index.
    let warn = '';
    try {
      const { since_last_index: n } = await api.listSchemaEdits(projectId);
      if (n > 0) {
        const edits = `${n} manual schema edit${n === 1 ? '' : 's'}`;
        warn = force
          ? `\n\nHeads up: you have ${edits} since the last index. This re-discovers the schema from the warehouse, so all of them will be discarded. Review them in the schema editor first — they're saved in the edit history so you can re-apply.`
          : `\n\nHeads up: you have ${edits} since the last index. They are kept if the index is reused, but discarded if a rebuild turns out to be needed — and deleting a table in the schema editor is itself enough to require one. They're saved in the edit history so you can re-apply.`;
      }
    } catch { /* proceed without the warning if the count can't be fetched */ }

    if (force) {
      if (!confirm(`Rebuild the schema index anyway? The last run found no change and kept the existing index. This drops it and rebuilds from scratch, which costs time + LLM tokens.${warn}`)) {
        return;
      }
    } else if (!confirm(`Re-index schema? The warehouse is checked for structural changes first, and the existing index is kept when it is still correct — but that is not guaranteed: a rebuild also happens when the index was never recorded (including the first re-index after an upgrade), when a model has changed, or when part of the index is missing. A rebuild costs time + LLM tokens.${warn}`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.reindexSchema(projectId, force);
      setAskedHere(true);
      reenterPending();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Progress math — always computed, regardless of state, so the bar
  // is always visible (empty, filling, or full).
  const progress = status?.progress;
  const total = progress?.tables_total ?? 0;
  const done = progress?.tables_done ?? 0;
  const pct = (() => {
    if (status?.status === 'ready') return 100;
    if (total > 0) return Math.min(100, Math.round((done / total) * 100));
    return 0;
  })();
  // `ready` with the cache gone. Two independent lifetimes describing one
  // thing: `schema_index_status` is a stored word that never expires, the
  // cached rows are reaped — so the project page showed a green "Ready" over
  // an empty cache, and the schema editor it links to said "No indexed tables
  // for this data source yet" on the same visit. Only an explicit `false`
  // counts: an API older than the field omits it, and a missing field must
  // not invent a warning.
  const cacheGone = status?.status === 'ready' && status?.cached === false;
  const phaseLabel = (() => {
    if (cacheGone) return 'Ready, but there is no usable cached schema';
    if (status?.status === 'ready') return 'Ready';
    if (status?.status === 'failed') return 'Failed';
    if (status?.status === 'cancelled') return 'Cancelled';
    if (status?.status === 'needs_reindex') return 'Cache cleared — re-index required';
    if (status?.status === 'pending_indexing') return 'Queued';
    if (progress?.phase && PHASE_LABELS[progress.phase]) return PHASE_LABELS[progress.phase];
    return 'Not indexed';
  })();
  const bannerColor =
    cacheGone ? 'yellow'
      : status?.status === 'ready' ? 'green'
        : status?.status === 'failed' ? 'red'
          : status?.status === 'cancelled' ? 'orange'
            : status?.status === 'needs_reindex' ? 'orange'
              : status?.status === 'indexing' || status?.status === 'pending_indexing' ? 'blue'
                : 'yellow';
  const bannerIcon =
    cacheGone ? <IconAlertCircle size={16} />
      : status?.status === 'ready' ? <IconCheck size={16} />
        : status?.status === 'failed' ? <IconAlertCircle size={16} />
          : status?.status === 'cancelled' ? <IconPlayerStop size={16} />
            : status?.status === 'needs_reindex' ? <IconAlertCircle size={16} />
              : <IconRotateClockwise size={16} />;

  if (!status) {
    return hideWhenReady
      // When the caller opts in to hide-when-ready, also suppress
      // the brief "Loading schema index status..." flash on the
      // initial mount — for the project-home steady state the
      // panel is supposed to be invisible whenever there's
      // nothing actionable to surface, and the pre-poll moment
      // counts. Polling still kicks off the moment the component
      // mounts, so the panel re-appears the instant the first
      // poll returns a non-ready status.
      ? null
      : <Text size="sm" c="dimmed">Loading schema index status...</Text>;
  }

  // hideWhenReady is the opt-in for surfaces (project home, plugin
  // overlays) that convey "ready" through their own badge / helper
  // copy, so the verbose "Schema index: Ready · last built X · Re-index"
  // banner is redundant visual noise in steady state. Polling
  // continues (the useEffect above still runs), so the panel
  // re-appears the moment status changes to anything else
  // (`needs_reindex` after Settings → Clear cache, `indexing`
  // after a re-index kick-off, `failed` / `cancelled` recovery).
  //
  // Exempt when the cache behind that "ready" is gone: there IS something to
  // act on then, and hiding it is how an operator ends up with a project that
  // reads ready, offers no panel, and cannot explain either.
  if (hideWhenReady && status.status === 'ready' && !cacheGone) {
    return null;
  }

  const updatedDate = status.updated_at ? new Date(status.updated_at).toLocaleString() : null;

  const actions = (() => {
    if (status.status === 'failed') {
      return (
        <Group gap="xs">
          <Button size="xs" leftSection={<IconRotateClockwise size={14} />} onClick={handleRetry} loading={busy}>
            Retry indexing
          </Button>
          <Button size="xs" variant="subtle" onClick={() => handleReindex(true)} loading={busy}>
            Reset + rebuild
          </Button>
        </Group>
      );
    }
    if (status.status === '') {
      return (
        <Button size="xs" leftSection={<IconRotateClockwise size={14} />} onClick={() => handleReindex(false)} loading={busy}>
          Build schema index
        </Button>
      );
    }
    if (status.status === 'ready') {
      // One button, and which one is the answer to what just happened.
      //
      // The override REPLACES the ordinary action, rather than sitting beside
      // it, when the operator asked for a re-index here and it came back having
      // kept the index. That is the moment the word "anyway" means something:
      // they pressed Re-index, were told nothing changed, and the button now
      // offers the only thing left to ask for. Two buttons at that moment make
      // the operator choose between actions that differ by a word.
      //
      // And it reverts, because the replacement must not be STICKY. canForce is
      // derived from the last run's outcome, which persists — so a button that
      // stayed flipped would still be the override a week later, when the
      // question is "has anything changed?" rather than "rebuild it anyway".
      // Answering that would then cost a full rebuild and discard every manual
      // schema edit. Tying it to askedHere scopes the flip to the visit that
      // earned it: reload the page and the cheap action is back.
      const overrideInstead = askedHere && canForce;
      return (
        <Group gap="xs">
          {overrideInstead ? (
            <Button size="xs" variant="subtle" color="orange" onClick={() => handleReindex(true)} loading={busy}>
              Re-index anyway
            </Button>
          ) : (
            <Button size="xs" variant="subtle" leftSection={<IconRefresh size={14} />} onClick={() => handleReindex(false)} loading={busy}>
              Re-index
            </Button>
          )}
        </Group>
      );
    }
    if (status.status === 'indexing' || status.status === 'pending_indexing') {
      // Cancel is only meaningful once the worker has actually picked
      // up the project; the backend returns 409 for pending_indexing
      // (there's no subprocess yet to kill). Keeping the button enabled
      // only during `indexing` matches that contract.
      return (
        <Button
          size="xs"
          color="red"
          variant="light"
          leftSection={<IconPlayerStop size={14} />}
          onClick={() => setCancelModalOpen(true)}
          disabled={status.status !== 'indexing' || busy}
        >
          Cancel indexing
        </Button>
      );
    }
    if (status.status === 'cancelled') {
      return (
        <Group gap="xs">
          <Button size="xs" leftSection={<IconRefresh size={14} />} onClick={() => handleReindex(false)} loading={busy}>
            Re-index
          </Button>
        </Group>
      );
    }
    if (status.status === 'needs_reindex') {
      return (
        <Group gap="xs">
          <Button size="xs" leftSection={<IconRefresh size={14} />} onClick={() => handleReindex(false)} loading={busy}>
            Re-index now
          </Button>
        </Group>
      );
    }
    return null;
  })();

  return (
    <Stack gap="xs">
      <Alert color={bannerColor} icon={bannerIcon} variant="light">
        <Stack gap={6}>
          <Group justify="space-between" wrap="nowrap">
            <Text size="sm" fw={500}>
              {title || 'Schema index'}: {phaseLabel}
              {status.status === 'ready' && !cacheGone && updatedDate && (
                <Text component="span" size="xs" c="dimmed" ml="sm">last built {updatedDate}</Text>
              )}
            </Text>
            {actions}
          </Group>
          {/*
            Always-visible progress bar. During schema_discovery and
            embedding the underlying counters climb; during ready it
            locks at 100%; during empty/failed it shows 0% with the
            banner color signalling what state we're in.
          */}
          <Progress
            value={pct}
            animated={status.status === 'indexing' || status.status === 'pending_indexing'}
            color={bannerColor}
          />
          {(status.status === 'indexing' || status.status === 'pending_indexing') && (
            <Text size="xs" c="dimmed">
              {total > 0 ? `${done} of ${total} tables (${pct}%)` : 'Starting up…'}
              {' '}— you can close this tab, indexing continues in the background.
            </Text>
          )}
          {/* Persistent per-datasource roll-up — the durable record, visible
              even when ready (no more hide-on-ready). One line per datasource:
              its latest run's status, object count, time, and (for the primary,
              the one the settings history can show) a link into it. Only shown
              for ready/failed: on needs_reindex / cancelled the current index was
              deliberately cleared or aborted, so showing a prior success with a
              green check would read as current — the banner's CTA conveys the
              real state there instead. Same reasoning excludes cacheGone: the
              run those rows record really did index N tables, and none of them
              are in the cache now. */}
          {(status.status === 'failed' || (status.status === 'ready' && !cacheGone)) && latestByDatasource.length > 0 && (
            <Stack gap={2}>
              {latestByDatasource.map((run) => {
                // A datasource whose run succeeded but whose cache no longer
                // matches its configuration is not usable, and a run will
                // skip it. Its own line is the only place that can say so.
                const rowCacheGone = cachedByDatasource[run.datasource_id] === false;
                return (
                <Group key={run.datasource_id} gap={6} wrap="nowrap">
                  <Text size="xs" fw={500}>{run.datasource_name || run.datasource_id}</Text>
                  {run.status !== 'ready'
                    ? <IconAlertCircle size={12} color="var(--mantine-color-red-6)" />
                    : rowCacheGone
                      ? <IconAlertCircle size={12} color="var(--mantine-color-yellow-7)" />
                      : <IconCheck size={12} color="var(--mantine-color-green-6)" />}
                  <Text size="xs" c={run.status === 'ready' && rowCacheGone ? 'orange' : 'dimmed'}>
                    {run.status !== 'ready'
                      ? 'failed'
                      : rowCacheGone
                        ? 'no usable cached schema — re-index to rebuild it'
                        : `${run.objects_indexed} ${objectNoun(run.kind)}`}
                    {/* A reused index and a rebuilt one are otherwise identical
                        here — same green check, same object count, same
                        timestamp — so without this the operator cannot tell
                        that pressing Re-index did nothing, and would not know
                        to reach for "Re-index anyway".
                        Only on the healthy branch: a datasource whose cache has
                        gone is about to be rebuilt whatever its last run did,
                        and that line already says to re-index — "no change"
                        beside it would contradict it. */}
                    {run.status === 'ready' && !rowCacheGone && run.outcome === 'reused' ? ' · no change' : ''}
                    {run.finished_at && !(run.status === 'ready' && rowCacheGone)
                      ? ` · ${new Date(run.finished_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                      : ''}
                  </Text>
                  {run.datasource_id === (primaryDatasourceId ?? run.datasource_id) && (
                    <Anchor size="xs" href={`/projects/${projectId}/settings#warehouse`}>history</Anchor>
                  )}
                </Group>
                );
              })}
            </Stack>
          )}
          {(status.status === 'ready' || status.status === 'failed' || status.status === 'cancelled') &&
            ((progress?.input_tokens ?? 0) > 0 || (progress?.output_tokens ?? 0) > 0) && (
              <Text size="xs" c="dimmed">
                Blurb LLM tokens — In {progress?.input_tokens ?? 0} · Out {progress?.output_tokens ?? 0}
              </Text>
            )}
          {/* What the operator can do about it, without claiming more than the
              API said. `cached: false` has two causes and the dashboard cannot
              tell them apart: the rows were reaped or cleared, OR they were
              built for a warehouse configuration the project has since left —
              in which case they still exist and the schema editor can still
              show them. Saying they were "cleared or expired" would be the
              next contradictory status, right after a configuration edit.
              It also does not promise that the next run will heal the cache by
              itself: whether it can depends on the release, and a panel that
              over-promises is the same defect as one that over-reassures. */}
          {cacheGone && (
            <Text size="xs">
              The index is marked ready
              {updatedDate ? ` (last built ${updatedDate})` : ''}, but no cached schema matches this
              project&apos;s current data-source configuration — it expired, was cleared, or the
              configuration changed since it was built. Re-index to rebuild it.
            </Text>
          )}
          {status.status === 'failed' && status.error && (
            <Text size="xs" c="red">{status.error}</Text>
          )}
          {error && <Text size="xs" c="red">{error}</Text>}
        </Stack>
      </Alert>

      {showLogs && (
        <div
          style={{
            border: '1px solid var(--mantine-color-gray-3)',
            borderRadius: 4,
            background: 'var(--mantine-color-dark-9, #111)',
            color: '#d0d0d0',
          }}
        >
          <Group justify="space-between" p="xs" style={{ borderBottom: '1px solid var(--mantine-color-gray-3)' }}>
            <Text size="xs" c="dimmed">
              Agent log tail — latest {logs.length} lines {status.status === 'indexing' ? '· streaming' : ''}
            </Text>
            <Text size="xs" c="dimmed">Toggle via Project Settings → Advanced</Text>
          </Group>
          <ScrollArea h={280} offsetScrollbars type="always">
            <pre style={{
              margin: 0,
              padding: 10,
              fontSize: 11,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}>
              {logs.length === 0
                ? '(no log lines yet — the agent will start emitting when indexing begins)'
                : logs.map((l) => `${new Date(l.created_at).toLocaleTimeString()}  ${l.line}`).join('\n')}
            </pre>
          </ScrollArea>
        </div>
      )}

      <Modal
        opened={cancelModalOpen}
        onClose={() => setCancelModalOpen(false)}
        title="Cancel schema indexing?"
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            This stops the running agent subprocess. The partial progress is
            discarded and the project state switches to <b>Cancelled</b>. You
            can restart it any time via <b>Re-index</b>.
          </Text>
          <Text size="xs" c="dimmed">
            Cached table schemas from this run stay in Mongo — a restart will
            skip the slow catalog pass unless the warehouse config has changed.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="subtle" onClick={() => setCancelModalOpen(false)}>
              Keep running
            </Button>
            <Button color="red" leftSection={<IconPlayerStop size={14} />} onClick={handleCancel} loading={busy}>
              Yes, cancel
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
