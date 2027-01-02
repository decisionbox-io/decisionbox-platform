'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Badge, Button, Divider, Group, Modal, Select, Stack, Table, Text, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconCheck, IconPlus, IconTrash, IconX } from '@tabler/icons-react';
import {
  warehousesApi, AnchorReport, BindingCandidate, BindingColumn, BindingGrain,
  BindingReport, BindingsResponse, BindingFields, BindingOverride,
} from '@/lib/warehouses-api';

// CorrelationModal is where a pairing is curated.
//
// Detection matches NAMES. `transactionId ↔ orders.order_id` is a pairing the
// two systems are conventionally configured to share, not a fact about the
// values in them — and the customer is the only party who can settle it. Until
// they could, the report ended by telling them to "confirm before relying on
// them" and named no way to do it.
//
// Rejecting is the one that changes an answer, and the reason this exists: the
// same field name-matches a column in two warehouses whose id-spaces collide,
// at most one is the real key, and nothing computed from names can tell which.
//
// One section per anchoring datasource, because a decision is per anchor for
// exactly that reason.
export default function CorrelationModal({
  opened, onClose, projectId, warehouseId, info, canEdit, onChanged,
}: {
  opened: boolean;
  onClose: () => void;
  projectId: string;
  warehouseId: string;
  info: BindingsResponse;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const anchors = info.anchors || [];
  return (
    // Wider than xl: every row carries two qualified names and an arrow, and at
    // 900px a pairing like landingPagePlusQueryString ↔ public.customers.landing_page
    // wraps in a column that is only holding one line of text.
    <Modal opened={opened} onClose={onClose} size="90%" title={`Correlation — ${info.datasource_label || info.datasource_id}`}>
      <Stack gap="lg">
        <Text size="sm" c="dimmed">
          Pairings are matched by name, not by value. Two systems can agree on a name and disagree on
          everything else — a prefixed order reference, a different tenant&apos;s identifiers, an id recorded
          on one side only. Confirm the ones you have checked, and reject the ones that do not hold:
          a rejected pairing stops being used to correlate these data sources.
        </Text>
        {anchors.map((anchor, i) => (
          <div key={anchor.anchor_id}>
            {i > 0 && <Divider mb="lg" />}
            <AnchorSection
              projectId={projectId}
              warehouseId={warehouseId}
              anchor={anchor}
              canEdit={canEdit}
              onChanged={onChanged}
            />
          </div>
        ))}
      </Stack>
    </Modal>
  );
}

function AnchorSection({
  projectId, warehouseId, anchor, canEdit, onChanged,
}: {
  projectId: string;
  warehouseId: string;
  anchor: AnchorReport;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState('');
  const [adding, setAdding] = useState(false);
  const name = anchor.anchor_label || anchor.anchor_id;

  const decide = useCallback(async (key: string, run: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await run();
      onChanged();
    } catch (e) {
      notifications.show({ color: 'red', title: 'Could not record that', message: (e as Error).message });
    } finally {
      setBusy('');
    }
  }, [onChanged]);

  // A decision is recorded per source field, and an undecided row can show
  // several spellings of one key. Acting on the first alone would leave the
  // rest of the row it was pressed on exactly as it was.
  const decideEveryField = useCallback((c: BindingCandidate, state: 'confirmed' | 'rejected') => decide(
    candidateKey(c),
    () => Promise.all(c.source_fields.map((f) => warehousesApi.curateBinding(projectId, warehouseId, {
      anchor_id: anchor.anchor_id,
      source_field: f,
      anchor_columns: c.anchor_columns,
      state,
    }))),
  ), [decide, projectId, warehouseId, anchor.anchor_id]);

  // Clearing, not rejecting. A declared pairing cannot be rejected — detection
  // never proposed it, so a rejection against it would produce no candidate, no
  // rejection and no staleness: held, invisible and unreachable. And undoing a
  // rejection is withdrawing an opinion, not asserting the opposite one; storing
  // a confirmation instead would turn "I take that back" into "I certify this".
  const clearDecision = useCallback((c: BindingCandidate) => decide(
    candidateKey(c),
    () => warehousesApi.clearBinding(projectId, warehouseId, c.decision_id as string),
  ), [decide, projectId, warehouseId]);

  const rows = useMemo(() => orderRows(anchor.report), [anchor.report]);
  const stale = anchor.report.stale || [];

  return (
    <Stack gap="sm">
      <Group gap="xs">
        <Text fw={600}>{name}</Text>
        {!anchor.indexed && <Badge color="gray" variant="light" size="sm">Not indexed</Badge>}
      </Group>
      <Text size="sm">{anchor.message}</Text>

      {rows.length > 0 && (
        <Table striped withTableBorder>
          <Table.Thead>
            {/* The widths are declared because the pairing column will take
                every pixel it is offered — two qualified names and an arrow —
                and the state column was left narrow enough to truncate its own
                badge to "CONFIR…". 180 is sized for the longest of them,
                "Matched by name", which is also the one nobody has acted on. */}
            <Table.Tr>
              <Table.Th>Pairing</Table.Th>
              <Table.Th w={110}>Grain</Table.Th>
              <Table.Th w={180}>State</Table.Th>
              {canEdit && <Table.Th w={150} />}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map(({ candidate: c, state }) => (
              <Table.Tr key={candidateKey(c)}>
                <Table.Td><PairingCell candidate={c} struckOut={state === 'rejected'} /></Table.Td>
                <Table.Td><Text size="sm" c={state === 'rejected' ? 'dimmed' : undefined}>{c.grain}</Text></Table.Td>
                <Table.Td><StateCell candidate={c} state={state} /></Table.Td>
                {canEdit && (
                  <Table.Td>
                    <Group gap="xs" justify="flex-end" wrap="nowrap">
                      {state === 'unreviewed' && (
                        <Button
                          size="compact-xs" variant="light"
                          leftSection={<IconCheck size={12} />}
                          loading={busy === candidateKey(c)}
                          onClick={() => decideEveryField(c, 'confirmed')}
                        >
                          Confirm
                        </Button>
                      )}
                      {/* Undoing a confirmation is not rejecting it, and undoing
                          a rejection is not confirming it: each puts the pairing
                          back to matched-by-name. Somebody who pressed the wrong
                          row needs that, and would otherwise have to record a
                          claim they do not believe to get there. */}
                      {(state === 'confirmed' || state === 'rejected') && c.decision_id && (
                        <Button
                          size="compact-xs" variant="subtle"
                          loading={busy === candidateKey(c)}
                          onClick={() => clearDecision(c)}
                        >
                          Undo
                        </Button>
                      )}
                      {state === 'declared' && (
                        <Button
                          size="compact-xs" variant="light" color="red"
                          leftSection={<IconTrash size={12} />}
                          loading={busy === candidateKey(c)}
                          onClick={() => clearDecision(c)}
                        >
                          Remove
                        </Button>
                      )}
                      {(state === 'unreviewed' || state === 'confirmed') && (
                        <Button
                          size="compact-xs" variant="light" color="red"
                          leftSection={<IconX size={12} />}
                          loading={busy === candidateKey(c)}
                          onClick={() => decideEveryField(c, 'rejected')}
                        >
                          Reject
                        </Button>
                      )}
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}

      {stale.length > 0 && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />} title="Needs re-confirmation">
          <Stack gap={4}>
            <Text size="xs">
              These decisions name a field or column that is no longer in the index, so they no longer apply.
            </Text>
            {stale.map((o) => (
              <Group key={o.id} gap="xs" wrap="nowrap">
                <Text size="xs" c="dimmed" style={{ flex: 1 }}>{describeOverride(o)}</Text>
                {canEdit && (
                  <Button
                    size="compact-xs" variant="subtle" color="red"
                    loading={busy === o.id}
                    onClick={() => decide(o.id, () => warehousesApi.clearBinding(projectId, warehouseId, o.id))}
                  >
                    Discard
                  </Button>
                )}
              </Group>
            ))}
          </Stack>
        </Alert>
      )}

      {canEdit && anchor.indexed && (
        <>
          <Group>
            <Button
              size="compact-sm" variant="subtle" leftSection={<IconPlus size={14} />}
              onClick={() => setAdding((v) => !v)}
            >
              Add an exact pairing
            </Button>
          </Group>
          {/* Mounted on demand, not merely hidden. Mantine's Collapse renders
              its children whatever `in` says, so wrapping the form in one would
              fetch both sides' names on every page load — which is the cost
              this form exists behind a click to avoid. */}
          {adding && (
            <DeclareForm
              projectId={projectId}
              warehouseId={warehouseId}
              anchorId={anchor.anchor_id}
              onDone={() => { setAdding(false); onChanged(); }}
            />
          )}
        </>
      )}
    </Stack>
  );
}

// DeclareForm records a pairing detection cannot find: the conventional names
// it recognises are a curated list, and a real key nobody conventionally shares
// falls outside it. The author picks the grain because no family implies one.
//
// The pickers are loaded when the form opens rather than with the report: a
// property offers around two hundred dimensions and a warehouse every column of
// every table, and the report is rendered for every datasource on the page.
function DeclareForm({
  projectId, warehouseId, anchorId, onDone,
}: {
  projectId: string;
  warehouseId: string;
  anchorId: string;
  onDone: () => void;
}) {
  const [fields, setFields] = useState<BindingFields | null>(null);
  const [error, setError] = useState('');
  const [field, setField] = useState<string | null>(null);
  const [table, setTable] = useState<string | null>(null);
  const [column, setColumn] = useState<string | null>(null);
  const [grain, setGrain] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    warehousesApi.bindingFields(projectId, warehouseId, anchorId)
      .then((f) => { if (live) setFields(f); })
      .catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [projectId, warehouseId, anchorId]);

  if (error) return <Alert color="red" variant="light">{error}</Alert>;
  if (!fields) return <Text size="sm" c="dimmed">Loading the field names…</Text>;

  const tables = Object.keys(fields.anchor_columns).sort();
  const complete = Boolean(field && table && column && grain);

  const save = async () => {
    if (!complete) return;
    setSaving(true);
    try {
      await warehousesApi.curateBinding(projectId, warehouseId, {
        anchor_id: anchorId,
        source_field: field as string,
        anchor_columns: [{ table: table as string, name: column as string }],
        state: 'manual',
        grain: grain as BindingGrain,
      });
      onDone();
    } catch (e) {
      notifications.show({ color: 'red', title: 'Could not record that', message: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack gap="xs" mt="xs">
      <Group grow align="flex-end">
        <Select
          label="Field on this data source" searchable data={fields.source_fields}
          value={field} onChange={setField}
        />
        <Select
          label="Table" searchable data={tables}
          value={table} onChange={(v) => { setTable(v); setColumn(null); }}
        />
        <Select
          label="Column" searchable disabled={!table}
          data={table ? fields.anchor_columns[table] || [] : []}
          value={column} onChange={setColumn}
        />
      </Group>
      <Group grow align="flex-end">
        <Select
          label="Correlates at" data={DECLARABLE_GRAINS}
          description="How finely the two sides line up. Nothing can infer this for a pairing that was never proposed."
          value={grain} onChange={setGrain}
        />
        <Group justify="flex-end">
          <Button size="compact-sm" disabled={!complete} loading={saving} onClick={save}>
            Record pairing
          </Button>
        </Group>
      </Group>
    </Stack>
  );
}

// DECLARABLE_GRAINS omits 'none': saying "these cannot be correlated" is what
// clearing a decision means, not a pairing to record.
const DECLARABLE_GRAINS: { value: BindingGrain; label: string }[] = [
  { value: 'transaction', label: 'Transaction — one order or purchase' },
  { value: 'record', label: 'Record — an entity key' },
  { value: 'customer', label: 'Customer — a person or account' },
  { value: 'campaign', label: 'Campaign' },
  { value: 'page', label: 'Page or content' },
  { value: 'aggregate', label: 'Aggregate — totals only' },
];

function PairingCell({ candidate, struckOut }: { candidate: BindingCandidate; struckOut: boolean }) {
  return (
    <Stack gap={0}>
      <Text size="sm" c={struckOut ? 'dimmed' : undefined}>{describePairing(candidate)}</Text>
      <Text size="xs" c="dimmed">{candidate.family}</Text>
    </Stack>
  );
}

// The verdict, with who reached it on hover.
//
// The attribution was the badge's own text to begin with, which made the badge
// as wide as an email address; moving it to a line underneath made every
// decided row two lines tall and still wrapped the name. It is a footnote to
// the verdict, so it reads like one — and the tooltip has the room to say when
// as well as who, which the cell never did.
function StateCell({ candidate, state }: { candidate: BindingCandidate; state: RowState }) {
  const { colour, label } = STATE_BADGE[state];
  const who = attribution(candidate, label);
  const badge = (
    <Badge color={colour} variant="light" size="sm" style={who ? { cursor: 'help' } : undefined}>
      {label}
    </Badge>
  );
  return who ? <Tooltip label={who} withArrow>{badge}</Tooltip> : badge;
}

// A pairing nobody has decided has nobody to name, and no tooltip: an empty one
// on hover is worse than none at all.
function attribution(c: BindingCandidate, verdict: string): string | null {
  if (!c.decided_by) return null;
  return `${verdict} by ${c.decided_by}${decidedOn(c.decided_at)}`;
}

function decidedOn(at?: string): string {
  if (!at) return '';
  const on = new Date(at);
  return Number.isNaN(on.getTime()) ? '' : ` on ${on.toLocaleDateString()}`;
}

const STATE_BADGE: Record<RowState, { colour: string; label: string }> = {
  confirmed: { colour: 'green', label: 'Confirmed' },
  declared: { colour: 'grape', label: 'Declared' },
  unreviewed: { colour: 'gray', label: 'Matched by name' },
  rejected: { colour: 'red', label: 'Rejected' },
};

function describePairing(c: BindingCandidate): string {
  return `${c.source_fields.join(', ')} ↔ ${c.anchor_columns.map(columnName).join(', ')}`;
}

function describeOverride(o: BindingOverride): string {
  const cols = (o.anchor_columns || []).map(columnName).join(', ');
  return cols ? `${o.source_field} ↔ ${cols}` : o.source_field;
}

function columnName(col: BindingColumn): string {
  return `${col.table}.${col.name}`;
}

// ROW_ORDER runs the pairings waiting on a decision first, then the settled
// ones, then the ones struck out. Detection's own order is by grain, which says
// nothing about what anybody decided — and the rows that want something from
// the reader are the reason they opened this.
const ROW_ORDER = ['unreviewed', 'confirmed', 'declared', 'rejected'] as const;

type RowState = (typeof ROW_ORDER)[number];

interface Row {
  candidate: BindingCandidate;
  state: RowState;
}

// orderRows puts the rejected pairings in the table rather than in a list under
// it. A rejection is the same pairing carrying a different verdict: rendering
// it a second way put its grain, its state and the way back somewhere else, and
// left the table claiming to be the whole report when it was not.
function orderRows(report: BindingReport): Row[] {
  const rows: Row[] = [
    ...(report.candidates || []).map((c) => ({ candidate: c, state: keptState(c) })),
    ...(report.rejected || []).map((c) => ({ candidate: c, state: 'rejected' as RowState })),
  ];
  // Stable, so the server's finest-grain-first order stands within a state.
  return rows.sort((a, b) => ROW_ORDER.indexOf(a.state) - ROW_ORDER.indexOf(b.state));
}

// Manual first: a declaration is not a confirmation. One says detection's
// proposal holds; the other asserts a pairing detection never made — and only
// that one is removed rather than undone.
function keptState(c: BindingCandidate): RowState {
  if (c.manual) return 'declared';
  if (c.confirmed) return 'confirmed';
  return 'unreviewed';
}

// candidateKey identifies a row. A family groups the keys that correlate at one
// grain and can match on several of them, so family+grain is not an identity —
// and curation splits one family's candidate further, by what was decided about
// each spelling. The source fields are what differ in every one of those cases.
function candidateKey(c: BindingCandidate): string {
  return `${c.family}-${c.grain}-${c.source_fields.join(',')}`;
}
