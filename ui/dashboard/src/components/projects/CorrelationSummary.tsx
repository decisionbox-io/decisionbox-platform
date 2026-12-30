'use client';

import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Group, Text } from '@mantine/core';
import { IconLink, IconLinkOff, IconListCheck } from '@tabler/icons-react';
import { warehousesApi, AnchorReport, BindingGrain, BindingsResponse } from '@/lib/warehouses-api';
import CorrelationModal from '@/components/projects/CorrelationModal';

// CorrelationSummary tells the user what an enrichment-only datasource can be
// correlated with the project's anchoring datasources on.
//
// Such a source is worth exactly what it can be joined to, and whether a usable
// key exists is a fact about this customer's own configuration — so it belongs
// beside the datasource, before anyone relies on it, rather than being
// discovered part-way through a discovery run that produced less than it looked
// like it did.
//
// The CARD carries the verdict and nothing else. Curating a pairing — confirm,
// reject, declare one detection cannot find — happens in a modal, the way pack
// generation and datasource editing already do on this page: an Alert is a
// notification primitive, and a list of actions nested inside one is fighting
// the component. What must not need a click is the ceiling itself, and
// particularly the aggregate-only warning, which is the case a customer is
// least likely to notice on their own.
//
// It renders nothing at all for a datasource that can carry the project on its
// own, and nothing on a failed read: this is context, and a broken panel would
// be worse than an absent one on a page whose job is managing connections.
export default function CorrelationSummary({
  projectId, warehouseId, revision, canEdit = false,
}: { projectId: string; warehouseId: string; revision: number; canEdit?: boolean }) {
  const [info, setInfo] = useState<BindingsResponse | null>(null);
  const [open, setOpen] = useState(false);

  // `revision` is in the dependencies because an edit changes what the server
  // would answer without changing the datasource id: editing a connection
  // marks the schema index stale, and the server then reports the answer as
  // not known rather than describing the configuration that was replaced.
  // Keying only on the id would leave the previous verdict on screen — a
  // confident transaction-grain claim for a connection that no longer exists
  // as described, which is the exact wrongness the server refuses to produce.
  const load = useCallback(() => warehousesApi.bindings(projectId, warehouseId), [projectId, warehouseId]);

  useEffect(() => {
    let live = true;
    setInfo(null);
    load()
      .then((r) => { if (live) setInfo(r); })
      .catch(() => { /* context only — never break the page over it */ });
    return () => { live = false; };
  }, [load, revision]);

  // A decision changes what the report says, so the card re-reads rather than
  // patching what it has: the server merges detection with the decisions, and
  // guessing the merged answer here would be a second implementation of it.
  const reload = useCallback(() => {
    load().then(setInfo).catch(() => { /* leave the last good answer on screen */ });
  }, [load]);

  if (!info || !info.applicable) return null;

  const anchors = info.anchors || [];
  // Aggregate-only is the case the customer most needs to hear and is least
  // likely to notice: everything still works, it just answers a materially
  // weaker question. It gets the warning colour; a real key gets none.
  //
  // Judged on the BEST anchor, not on all of them agreeing. A project whose
  // anchors report aggregate and none has aggregate as its ceiling and belongs
  // under the warning — asking whether every anchor says the same thing left
  // that case blue, which reads as "a real key was found".
  const best = finestGrain(anchors);
  const aggregateOnly = info.indexed && best === 'aggregate';
  const noKey = info.indexed && best === 'none';
  const colour = aggregateOnly || noKey ? 'yellow' : info.indexed ? 'blue' : 'gray';

  return (
    <>
      <Alert
        mt="sm"
        variant="light"
        color={colour}
        icon={noKey ? <IconLinkOff size={16} /> : <IconLink size={16} />}
        title={info.indexed ? correlationTitle(anchors) : 'Correlation not known yet'}
      >
        <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
          <Text size="sm">{info.message}</Text>
          {/* A button, not a text link. The one action on this card is the
              one that changes what the agent is told about a correlation, and
              as a link in the corner of a tinted alert it read as part of the
              notice and went unnoticed with it. */}
          {anchors.length > 0 && (
            <Button
              size="xs"
              variant="default"
              leftSection={<IconListCheck size={14} />}
              onClick={() => setOpen(true)}
              style={{ flexShrink: 0 }}
            >
              Review correlation
            </Button>
          )}
        </Group>
      </Alert>
      {open && (
        <CorrelationModal
          opened
          onClose={() => setOpen(false)}
          projectId={projectId}
          warehouseId={warehouseId}
          info={info}
          canEdit={canEdit}
          onChanged={reload}
        />
      )}
    </>
  );
}

// GRAIN_ORDER is finest first, matching the server's own ranking. An anchor
// that has not been indexed has no grain to rank: nothing is known about it,
// which is not a verdict.
const GRAIN_ORDER: BindingGrain[] = ['transaction', 'record', 'customer', 'campaign', 'page', 'aggregate', 'none'];

function finestGrain(anchors: AnchorReport[]): BindingGrain | undefined {
  let best: BindingGrain | undefined;
  for (const a of anchors) {
    if (!a.indexed || !a.report.grain) continue;
    if (best === undefined || GRAIN_ORDER.indexOf(a.report.grain) < GRAIN_ORDER.indexOf(best)) {
      best = a.report.grain;
    }
  }
  return best;
}

// correlationTitle names what the report is about. One anchor is named
// outright; several are counted, because a title listing four warehouses
// wraps onto three lines and the modal names them all anyway.
function correlationTitle(anchors: { anchor_id: string; anchor_label?: string }[]): string {
  if (anchors.length === 1) {
    return `Correlation with ${anchors[0].anchor_label || anchors[0].anchor_id || 'the anchoring data source'}`;
  }
  return `Correlation with ${anchors.length} data sources`;
}
