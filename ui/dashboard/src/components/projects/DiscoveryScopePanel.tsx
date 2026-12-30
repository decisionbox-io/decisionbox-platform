'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Group, Loader, Radio, Stack, Text,
  TextInput, Title, ScrollArea,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconCheck, IconFilter,
} from '@tabler/icons-react';
import {
  DiscoveryScope, ScopeMode, discoveryScopeApi, effectiveTables,
} from '@/lib/discovery-scope-api';

export interface DiscoveryScopePanelProps {
  projectId: string;
  // allTables is the warehouse-supplied list. The caller fetches it
  // (the schema-cache table list endpoint, asked for the warehouse's
  // own catalogue); the panel renders the union with whatever is
  // currently saved so a project with no live list can still see and
  // edit its existing selection.
  // An empty list does NOT disable save — the panel falls back to
  // the saved scope plus the current selection as the universe, so
  // allow / deny modes still work without a fetched warehouse list.
  // (Save IS gated separately when the user picks allow / deny but
  // selects no tables — the backend rejects that as a no-op
  // constraint.)
  allTables: string[];
  // unlistedDatasets names the datasets the enumeration could not read. The
  // server skips those and still succeeds on the strength of the others, so
  // allTables can be a PARTIAL catalogue — without this the panel would
  // present a short list as the whole warehouse, and call the skipped
  // dataset's saved tables gone.
  unlistedDatasets?: string[];
  // tablesLoading is true while the caller is enumerating the warehouse.
  // The listing is a live warehouse call, so on a large catalogue the
  // picker is empty for a noticeable while; without this it reads as
  // "this warehouse has no tables" rather than "still counting".
  tablesLoading?: boolean;
  // tablesError is the reason the warehouse listing failed, if it did.
  // It is what separates an unreachable warehouse from an empty one:
  // the scope can still be narrowed from the saved set, but nothing can
  // be added until the listing succeeds, and the operator has to be
  // told that rather than left looking at a short list.
  tablesError?: string | null;
  // canEdit gates the save button (member+).
  canEdit: boolean;
  // warehouseId scopes the get/put to one datasource (empty/undefined =
  // primary). The page sets it from its datasource selector on a
  // multi-warehouse project; a single-warehouse project leaves it undefined so
  // the calls are unchanged.
  warehouseId?: string;
  // plain uses the words of a new project's setup (the getting-started
  // design): for someone choosing tables for the first time, not an operator.
  plain?: boolean;
}

const WORDS = {
  technical: {
    modeLabel: 'Mode',
    modeHelp: 'None considers every table; allow keeps only the listed; deny drops the listed.',
    none: 'None — consider every table',
    allow: 'Allow only the listed tables',
    deny: 'Deny the listed tables',
    save: 'Save scope',
    preview: 'Effective table set',
    previewHelp:
      'The tables DecisionBox will index and work with once the schema index is next built with this scope. Row-level filters configured under the warehouse connection still apply after this filter (composition: scope first, row filter second).',
  },
  plain: {
    modeLabel: 'Tables',
    modeHelp: 'Your bots use every table unless you choose otherwise.',
    none: 'All tables',
    allow: 'Only the tables I choose',
    deny: 'All except the tables I choose',
    save: 'Save',
    preview: 'Tables your bots will use',
    previewHelp: 'This is the list your bots will learn from.',
  },
};

// DiscoveryScopePanel renders the scope page: mode selector, table
// picker, effective-set preview. The composition note at the bottom
// reminds the operator that row-level FilterField/Value still applies
// after this filter.
export default function DiscoveryScopePanel({
  projectId, allTables, unlistedDatasets, tablesLoading, tablesError, canEdit, warehouseId, plain = false,
}: DiscoveryScopePanelProps) {
  const w = plain ? WORDS.plain : WORDS.technical;
  const [scope, setScope] = useState<DiscoveryScope | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [mode, setMode] = useState<ScopeMode>('none');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');

  // Tracks the currently-selected datasource so an in-flight get/put that
  // resolves AFTER the user switched datasource can tell it's stale and not
  // clobber the newly selected datasource's state.
  const currentWh = useRef(warehouseId);
  useEffect(() => { currentWh.current = warehouseId; }, [warehouseId]);

  useEffect(() => {
    let cancelled = false;
    // Re-fetch when the selected datasource changes so the panel shows THAT
    // datasource's saved scope, not a stale one from the previous selection.
    setLoading(true);
    discoveryScopeApi.get(projectId, warehouseId)
      .then((s) => {
        if (cancelled) return;
        setError(null);
        setScope(s);
        setMode(s.mode);
        setSelected(new Set(s.tables));
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e.message);
        // A failed load for the newly selected datasource must NOT leave the
        // previous datasource's selections in state: once loading clears the
        // form would render for the new warehouseId with the old mode/tables,
        // and Save would PUT them to the wrong datasource. Reset to a clean,
        // non-dirty form so Save is disabled until a real load succeeds.
        setScope(null);
        setMode('none');
        setSelected(new Set());
      })
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [projectId, warehouseId]);

  // Union the warehouse-supplied list with the current selection AND the SAVED
  // scope, so saved tables remain visible and editable even when allTables is
  // empty (the warehouse listing failed, or the datasource is unreachable).
  //
  // The saved scope is in there as a floor: with no warehouse list the universe
  // is otherwise just the selection, so unticking an entry removed its row and
  // the edit could not be undone without reloading the page. Sorted and deduped
  // for stable order.
  const universe = useMemo(() => {
    const set = new Set<string>(allTables);
    for (const t of selected) set.add(t);
    for (const t of scope?.tables ?? []) set.add(t);
    return Array.from(set).sort();
  }, [allTables, selected, scope]);

  // allTables is the warehouse's actual answer. Mid-fetch, or after a failed
  // listing, it is empty for a reason that says nothing about the warehouse —
  // while a SUCCESSFUL empty listing is a real answer (an empty warehouse),
  // which is why this is not "allTables is non-empty".
  const haveWarehouseList = !tablesLoading && !tablesError;

  const warehouseTables = useMemo(() => new Set(allTables), [allTables]);
  // Two signals for "was this dataset read?", both needed: `unreadable` is
  // exact but absent from an API too old to send it, and presence in the answer
  // can't tell an empty readable dataset from an unread one.
  const unreadable = useMemo(() => unlistedDatasets ?? [], [unlistedDatasets]);
  const listedDatasets = useMemo(() => new Set(allTables.map(datasetOf)), [allTables]);

  // Whether a table sits in a schema the enumeration reported it couldn't read.
  // Matched two ways, because one qualified name can't be split reliably:
  // datasetOf covers the two- and three-part forms (BigQuery's cross-project
  // qualifier puts the data project first), and the prefix test additionally
  // catches a schema whose own name contains a dot, which datasetOf cannot see.
  // Either match counts, so this errs toward "unverified".
  // A name the catalogue actually returned is confirmed, and no inference about
  // schemas can unsay that — without this, an unreadable "sales" would call a
  // confirmed "sales.us.orders" unverified purely on the prefix.
  const inUnreadableSchema = (t: string) =>
    !warehouseTables.has(t)
    && unreadable.some((ds) => ds === datasetOf(t) || t.startsWith(`${ds}.`));

  // Scope entries the listing didn't report. They stay in the picker, checked,
  // so the next save doesn't discard them, and the label explains why an
  // allow-mode entry is absent from the effective-set preview below.
  //
  // Two things keep the claim to what was observed. The label says "not in the
  // warehouse listing", not "not in the warehouse", because a deployment-level
  // filter runs on the live listing too and an omitted table may simply be
  // hidden; what holds either way is that it won't be indexed. And the dataset
  // tests mean a table is only called absent when its own dataset was read —
  // otherwise a warehouse with one unreadable schema would label all of its
  // tables gone, which in deny mode reads as an invitation to drop an entry
  // that is still needed. Requiring both errs toward silence (an empty readable
  // dataset's entries go unflagged), which understates rather than misstates.
  const missingFromWarehouse = (t: string) =>
    haveWarehouseList && !inUnreadableSchema(t)
    && listedDatasets.has(datasetOf(t)) && !warehouseTables.has(t);

  const matchingTables = useMemo(() => {
    if (!filter.trim()) return universe;
    const q = filter.toLowerCase();
    return universe.filter((t) => t.toLowerCase().includes(q));
  }, [universe, filter]);

  // Render a bounded slice. The catalogue is now the whole warehouse, and the
  // feature's own use case is "5 000 tables, I care about 30" — so this list
  // went from the ~30 rows a scoped index held to every table in the
  // warehouse. Each toggle rebuilds the selection set and re-renders every
  // row, which at that size is seconds per click.
  //
  // A cap rather than virtualisation: no new dependency, and the way to reach
  // a table in a catalogue that size is the filter, not scrolling past
  // thousands of checkboxes. Search and selection still span the full
  // catalogue — only what is painted is limited — and everything already
  // ticked is kept visible regardless of where it falls, so a cap can never
  // hide part of the scope being edited.
  const visibleTables = useMemo(() => {
    if (matchingTables.length <= tableRenderCap) return matchingTables;
    const kept = matchingTables.filter((t) => selected.has(t));
    const rest = matchingTables.filter((t) => !selected.has(t));
    return [...kept, ...rest.slice(0, Math.max(0, tableRenderCap - kept.length))];
  }, [matchingTables, selected]);
  const hiddenCount = matchingTables.length - visibleTables.length;

  const preview = useMemo(
    () => effectiveTables(mode, Array.from(selected), allTables),
    [mode, selected, allTables],
  );
  // The preview is authoritative only against a COMPLETE answer: a schema the
  // enumeration couldn't read leaves part of the catalogue unknown, and a set
  // computed over the rest must not be presented as the result.
  //
  // Which schemas matter depends on the mode. Allow draws its effective set
  // from the selection, so an unread schema only counts when a SELECTED table
  // could be in it — otherwise the set is exact, and hedging it would
  // understate what we know. Deny and none draw from the whole catalogue, so
  // any unread schema leaves them unknown.
  const previewIsComplete = haveWarehouseList && (
    mode === 'allow'
      ? !Array.from(selected).some(inUnreadableSchema)
      : unreadable.length === 0
  );

  // Without a complete answer, allow mode can at least show what is selected —
  // labelled as a selection, not as an effective set. Deny / none depend on the
  // full list, so there is nothing honest to show.
  const listedPreview = previewIsComplete || mode !== 'allow'
    ? preview
    : Array.from(selected).sort();

  // An allow draft with nothing ticked is not a scope yet — the backend rejects
  // it, and Save is already disabled saying so. effectiveTables treats an empty
  // list as a pass-through, so the preview would otherwise show every table as
  // the effective set, contradicting the warning beside it.
  const previewIsDraft = mode === 'allow' && selected.size === 0;

  const dirty =
    !scope
      ? mode !== 'none' || selected.size !== 0
      : mode !== scope.mode
        || setsDiffer(selected, new Set(scope.tables));

  // Backend rejects allow / deny modes with an empty tables list —
  // that's a no-op pretending to be a constraint. Mirror the rule
  // here so Save is grayed out instead of showing a 400 after click.
  const emptyAllowDeny = mode !== 'none' && selected.size === 0;

  const save = async () => {
    // Capture the datasource this save targets. If the user switches datasource
    // before the PUT resolves, this save is stale: applying its response would
    // write datasource A's mode/tables onto the panel now showing datasource B
    // (and B's Save would then persist A's set). Bail out of any state write
    // when the selection has moved on.
    const savedFor = warehouseId;
    setSaving(true);
    setError(null);
    try {
      const got = await discoveryScopeApi.put(projectId, {
        mode,
        tables: Array.from(selected),
      }, warehouseId);
      if (savedFor !== currentWh.current) return;
      setScope(got);
      setMode(got.mode);
      setSelected(new Set(got.tables));
      notifications.show({
        color: 'green', icon: <IconCheck />, title: 'Discovery scope saved',
        message: 'If the project is already indexed, re-index to apply the new scope.',
      });
    } catch (e) {
      if (savedFor !== currentWh.current) return;
      const msg = (e as Error).message;
      setError(msg);
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Save failed', message: msg,
      });
    } finally {
      // Always clear the spinner — leaving it set after a switch would strand
      // the Save button in a loading state on the newly selected datasource.
      setSaving(false);
    }
  };

  if (loading) {
    return <Group justify="center" mt="xl"><Loader /></Group>;
  }

  return (
    <Stack gap="md">
      <Title order={2}>Discovery Scope</Title>
      <Text size="sm" c="dimmed">
        Restrict the tables DecisionBox works with. The scope is applied when the
        schema index is built, so only in-scope tables are indexed, described, and
        embedded — and everything downstream (Ask, pack generation, discovery)
        sees only those tables. Set it before the first index to skip the rest;
        changing it on an already-indexed project marks the project for
        re-indexing.
      </Text>

      {error && (
        <Alert color="red" icon={<IconAlertCircle />} title="Error">{error}</Alert>
      )}

      <Card withBorder padding="md">
        <Stack gap="sm">
          <Radio.Group
            value={mode}
            onChange={(v) => setMode(v as ScopeMode)}
            label={w.modeLabel}
            description={w.modeHelp}
          >
            <Group mt="xs">
              <Radio value="none" label={w.none} data-testid="mode-none" />
              <Radio value="allow" label={w.allow} data-testid="mode-allow" />
              <Radio value="deny" label={w.deny} data-testid="mode-deny" />
            </Group>
          </Radio.Group>

          {mode !== 'none' && (
            <>
              {tablesError && (
                <Alert
                  color="yellow"
                  variant="light"
                  icon={<IconAlertCircle />}
                  title="Couldn't list the warehouse's tables"
                  data-testid="scope-tables-error"
                >
                  {tablesError} Only the tables already in this scope are listed,
                  so you can remove tables but not add one until the listing
                  succeeds.
                </Alert>
              )}
              {/* A partial catalogue, not a failed one: the datasets that DID
                  list are below, so the picker is usable — it just isn't the
                  whole warehouse, and saying nothing would present it as such. */}
              {!tablesError && unreadable.length > 0 && (
                <Alert
                  color="yellow"
                  variant="light"
                  icon={<IconAlertCircle />}
                  title="Some schemas couldn't be read"
                  data-testid="scope-unlisted-datasets"
                >
                  No tables are listed from {[...unreadable].sort().join(', ')} —
                  check the data source&apos;s permissions on them. Tables there
                  can&apos;t be added to the scope until they list, and any
                  already in it are left alone.
                </Alert>
              )}
              <TextInput
                placeholder="Filter tables…"
                value={filter}
                onChange={(e) => setFilter(e.currentTarget.value)}
                leftSection={<IconFilter size={14} />}
              />
              <ScrollArea h={260}>
                <Stack gap={4}>
                  {/* Above the rows, and not gated on the list being empty: an
                      existing scope's saved entries are already rendered here
                      (the universe floor), and hiding the indicator behind them
                      left the picker looking complete while still showing only
                      the current scope — the very symptom this page is fixing. */}
                  {tablesLoading && (
                    <Group gap="xs" data-testid="scope-tables-loading">
                      <Loader size="xs" />
                      <Text size="xs" c="dimmed">Listing the warehouse&apos;s tables…</Text>
                    </Group>
                  )}
                  {visibleTables.map((t) => (
                    <Checkbox
                      key={t}
                      label={
                        missingFromWarehouse(t) ? (
                          <Group gap="xs" wrap="nowrap">
                            <span>{t}</span>
                            <Text size="xs" c="orange" span data-testid="scope-table-missing">
                              not in the warehouse listing
                            </Text>
                          </Group>
                        ) : t
                      }
                      checked={selected.has(t)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.currentTarget.checked) next.add(t); else next.delete(t);
                        setSelected(next);
                      }}
                      data-testid="scope-table-checkbox"
                    />
                  ))}
                  {visibleTables.length === 0 && !tablesLoading && (
                    <Text size="xs" c="dimmed">No tables match.</Text>
                  )}
                  {hiddenCount > 0 && (
                    <Text size="xs" c="dimmed" data-testid="scope-rows-capped">
                      {hiddenCount.toLocaleString()} more {hiddenCount === 1 ? 'table' : 'tables'} not
                      shown — narrow the filter to reach them. Everything you have
                      ticked is listed above.
                    </Text>
                  )}
                </Stack>
              </ScrollArea>
            </>
          )}

          <Group justify="flex-end" mt="xs">
            <Button
              onClick={save}
              loading={saving}
              disabled={!canEdit || !dirty || emptyAllowDeny}
              data-testid="scope-save-button"
            >
              {w.save}
            </Button>
          </Group>
          {emptyAllowDeny && (
            <Text size="xs" c="orange">
              Pick at least one table — {mode} mode requires a non-empty list.
              Switch to None to clear the scope.
            </Text>
          )}
          {!canEdit && (
            <Text size="xs" c="dimmed">Members and admins can edit the scope.</Text>
          )}
        </Stack>
      </Card>

      <Card withBorder padding="md" data-testid="effective-set-preview">
        <Stack gap="xs">
          <Group gap="xs">
            <Text size="sm" fw={600}>{w.preview}</Text>
            {!previewIsDraft && previewIsComplete && (
              <Badge variant="light">{preview.length} of {allTables.length}</Badge>
            )}
            {!previewIsDraft && !previewIsComplete && mode === 'allow' && (
              <Badge variant="light">{listedPreview.length} listed</Badge>
            )}
          </Group>
          <Text size="xs" c="dimmed">{w.previewHelp}</Text>
          {previewIsDraft && (
            <Text size="xs" c="dimmed" data-testid="scope-preview-draft">
              Tick at least one table to see the effective set.
            </Text>
          )}
          {!previewIsDraft && !previewIsComplete && (
            <Alert color="blue" variant="light" icon={<IconAlertCircle />} data-testid="scope-preview-incomplete">
              {tablesLoading
                ? 'Still listing the warehouse’s tables — the preview appears once they arrive.'
                : tablesError
                  // The real reason, not a guess at it. In None mode there is no
                  // picker, so this card is the only place the failure is
                  // reported — and "the data source may be unreachable" reads as
                  // a warehouse problem when it was, say, a gateway timeout.
                  ? `The warehouse table list couldn’t be loaded: ${tablesError}`
                  : `Part of the catalogue couldn’t be read (${[...unreadable].sort().join(', ')}), so this preview is incomplete.`}
              {' '}The effective set
              ({mode === 'allow' ? 'only the listed tables'
                : mode === 'deny' ? 'all tables minus the listed'
                  : 'every table'})
              is still applied when the schema index is built.
            </Alert>
          )}
          <ScrollArea h={200}>
            <Stack gap={2}>
              {!previewIsDraft && listedPreview.map((t) => (
                <Text key={t} size="xs" style={{ fontFamily: 'var(--mantine-font-family-monospace)' }}>{t}</Text>
              ))}
              {!previewIsDraft && previewIsComplete && listedPreview.length === 0 && (
                <Text size="xs" c="orange">
                  No tables from this data source would be considered.
                </Text>
              )}
            </Stack>
          </ScrollArea>
        </Stack>
      </Card>
    </Stack>
  );
}

// tableRenderCap bounds how many checkbox rows the picker paints at once. Not a
// limit on the scope, the search or the selection — only on the DOM: a
// 5 000-table warehouse is the case this feature exists for, and painting one
// row per table makes every toggle re-render all of them.
const tableRenderCap = 200;

// datasetOf returns the DATASET component of a qualified table name: the
// segment immediately before the table. "public.orders" yields "public", and
// "data-project.staging.events" — the three-part form BigQuery's RefQualifier
// produces for a cross-project data source — yields "staging", not
// "data-project.staging".
//
// That distinction is the whole point: the server reports unreadable datasets
// by their bare configured names, so a prefix-based reading would never match
// them on BigQuery and the preview would call itself complete over a dataset it
// never read. A name with no dot has no dataset to compare and yields "", which
// no listing reports, so such an entry is never declared missing.
//
// A schema name containing a literal dot (a quoted SQL identifier) cannot be
// read out of a qualified name by any rule: "metrics.archive.events" is equally
// schema "metrics.archive" table "events" and schema "metrics" table
// "archive.events". Resolving that needs the server to send the schema as its
// own field, not a cleverer split here.
function datasetOf(table: string): string {
  const parts = table.split('.');
  return parts.length < 2 ? '' : parts[parts.length - 2];
}

// setsDiffer returns true when the two sets contain different
// elements. Named for what it returns so the dirty-check call site
// reads naturally — `setEqual returns true on difference` was a
// footgun every reviewer flagged.
function setsDiffer<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return true;
  for (const x of a) if (!b.has(x)) return true;
  return false;
}
