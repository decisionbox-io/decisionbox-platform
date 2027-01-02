'use client';

// The Playbook's change history: a master list of revisions on the left, what
// the selected one actually changed on the right.
//
// Edits made by hand and changes approved in a chat appear in one list,
// because they are edits to the same thing and a history showing only one kind
// would be worse than none. It needs no endpoint of its own — GET
// /api/v1/domain-packs/{slug} already returns the whole pack, and the log
// lives on it; before and after are derived from the log plus the current
// pack (see lib/playbook-history).
//
// Undo, not rewind. An entry snapshots only the areas its revision touched, so
// "put this change back" is answerable and "make the Playbook look like it did
// at revision 7" is not: nothing records the areas revision 7 left alone.
// Undoing newest-first walks back through the history, and that is the only
// order allowed — stated in the page rather than left to be inferred from a
// disabled button.

import { useEffect, useMemo, useState } from 'react';
import {
  Alert, Badge, Button, Card, Code, Group, Loader, ScrollArea, Stack, Text,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconHistory, IconMessageCircle, IconPencil, IconRotate2,
} from '@tabler/icons-react';
import { api, DomainPack, PackAnalysisArea } from '@/lib/api';
import { packGenApi } from '@/lib/packgen-api';
import { usePermissions } from '@/components/PermissionProvider';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { diffLines } from '@/components/projects/AnalysisAreaProposalBody';
import { AreaChange, HistoryEntry, changeKind, collapseUnchanged, readHistory } from '@/lib/playbook-history';

export interface PlaybookHistoryProps {
  // packSlug is the Playbook bound to the selected datasource. Empty renders
  // an explanation rather than an empty list: a datasource with no Playbook
  // has no history to have.
  packSlug?: string;
  // projectId and datasourceId are what an undo is addressed to. Without a
  // projectId the history is read-only.
  projectId?: string;
  datasourceId?: string;
}

export default function PlaybookHistory({ packSlug, projectId, datasourceId }: PlaybookHistoryProps) {
  // Both of these are KEYED BY THE SLUG they belong to, which is what makes
  // switching data source safe. A read for the previous Playbook is not an
  // answer about this one — and neither is its failure, and neither is a
  // revision number picked from its list. Without the key, switching showed
  // "no changes recorded yet" for a Playbook that has changes, or opened the
  // revision with the same number in the other Playbook's log.
  const [loaded, setLoaded] = useState<{ slug: string; pack: DomainPack | null } | null>(null);
  const [selected, setSelected] = useState<{ slug: string; revision: number } | null>(null);
  const [undoing, setUndoing] = useState<number | null>(null);
  const [reloads, setReloads] = useState(0);
  const { can, resolved: permissionsResolved } = usePermissions();
  // The log is readable wherever the Playbook is — a hand edit records an
  // entry with no enterprise feature involved. The undo is a pack-gen route,
  // so with pack generation off there is nothing behind the button and it is
  // not offered. Undoing a revision changes the Playbook: playbook.edit.
  const { enabled: packGenEnabled } = useFeatureEnabled('pack-gen');
  const canUndo = !!projectId && packGenEnabled && permissionsResolved && can('playbook.edit', 'member');

  useEffect(() => {
    if (!packSlug) return;
    let live = true;
    api.getDomainPack(packSlug)
      .then(p => { if (live) setLoaded({ slug: packSlug, pack: p }); })
      .catch(() => { if (live) setLoaded({ slug: packSlug, pack: null }); });
    return () => { live = false; };
  }, [packSlug, reloads]);

  // undefined: not read yet, or read for another Playbook. null: read and
  // refused. Three states, because "no history" and "nothing was read" are
  // different sentences.
  const pack = loaded !== null && loaded.slug === packSlug ? loaded.pack : undefined;
  const entries = useMemo(() => readHistory(pack ?? null), [pack]);
  const current = entries.find(e =>
    selected !== null && selected.slug === packSlug && e.revision.revision === selected.revision)
    ?? entries[0] ?? null;

  const undo = async (entry: HistoryEntry) => {
    if (!projectId) return;
    const revision = entry.revision.revision;
    setUndoing(revision);
    try {
      const res = await packGenApi.revertRevision(projectId, {
        revision,
        datasource_id: datasourceId || undefined,
      });
      notifications.show({
        title: `Undid revision ${res.undid_revision}`,
        message: [
          res.restored_ids?.length ? `${res.restored_ids.length} area(s) put back` : '',
          res.removed_ids?.length ? `${res.removed_ids.length} area(s) removed` : '',
        ].filter(Boolean).join(' · ') + `. Recorded as revision ${res.new_revision}.`,
        color: 'green',
      });
      // Back to loading until the re-read lands. The log this component is
      // showing describes a Playbook that has just moved on: leaving it up
      // with a live Undo button lets the same revision be undone twice, and
      // the second click earns a 409 for something that worked.
      setLoaded(null);
      setSelected(null);
      setReloads(n => n + 1);
      // Nothing tells the Playbook page to re-read its prompts, and nothing
      // needs to: this is a route of its own, so going back unmounts this and
      // mounts that, which fetches. Measured in a browser — an edit typed into
      // the editor does not survive the round trip, let alone an undone one.
    } catch (e) {
      notifications.show({ title: 'Could not undo', message: (e as Error).message, color: 'red' });
      // And re-read, because the most likely refusal is a 409: somebody else
      // has changed this Playbook, which is exactly the case where what is on
      // screen is out of date and the button should no longer be live.
      setLoaded(null);
      setReloads(n => n + 1);
    } finally {
      setUndoing(null);
    }
  };

  if (!packSlug) {
    return (
      <Alert color="gray" icon={<IconAlertCircle size={16} />}>
        This data source has no Playbook yet, so there is nothing to have a history.
      </Alert>
    );
  }
  if (pack === null) {
    return (
      <Alert color="red" icon={<IconAlertCircle size={16} />}>
        The Playbook could not be loaded, so its history cannot be shown.
      </Alert>
    );
  }
  if (pack === undefined) {
    return <Group gap={8}><Loader size="sm" /><Text size="sm" c="dimmed">Loading the history…</Text></Group>;
  }
  if (entries.length === 0) {
    return (
      <Alert color="gray" icon={<IconHistory size={16} />}>
        No changes recorded yet. Edits to this Playbook — by hand, or approved in a chat — are logged here
        from now on. {pack.revision ? `It is at revision ${pack.revision}.` : ''}
      </Alert>
    );
  }

  return (
    <Group align="stretch" gap="lg" wrap="nowrap" style={{ flex: 1, minHeight: 0 }}>
      {/* LEFT — the revisions, newest first. */}
      <Card withBorder p={0} style={{ width: 320, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
        <Group justify="space-between" px="sm" py={8} style={{ flexShrink: 0 }}>
          <Text size="xs" fw={700} c="dimmed" tt="uppercase">Changes</Text>
          <Badge size="sm" variant="light" color="gray">revision {pack.revision || 0}</Badge>
        </Group>
        <ScrollArea style={{ flex: 1, minHeight: 0 }} type="auto">
          <Stack gap={0} p={4}>
            {entries.map(e => {
              const active = current?.revision.revision === e.revision.revision;
              const r = e.revision;
              return (
                <button
                  key={r.revision}
                  type="button"
                  onClick={() => setSelected({ slug: packSlug, revision: r.revision })}
                  data-testid={`revision-${r.revision}`}
                  style={{
                    textAlign: 'left', border: 'none', cursor: 'pointer', borderRadius: 6,
                    padding: '8px 10px', fontFamily: 'inherit',
                    background: active ? 'var(--db-bg-muted)' : 'transparent',
                  }}
                >
                  <Group gap={6} wrap="nowrap" mb={2}>
                    {r.origin === 'ask_session'
                      ? <IconMessageCircle size={13} style={{ flexShrink: 0 }} />
                      : <IconPencil size={13} style={{ flexShrink: 0 }} />}
                    <Text size="xs" fw={600} style={{ flex: 1, minWidth: 0 }}>r{r.revision}</Text>
                    <Badge size="xs" variant="light" color={kindColour(changeKind(e))}>{changeKind(e)}</Badge>
                  </Group>
                  <Text size="xs" lineClamp={2} style={{ wordBreak: 'break-word' }}>
                    {r.summary || (r.origin === 'ask_session' ? 'Change approved in a chat' : 'Edited by hand')}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {r.origin === 'ask_session' ? 'chat' : 'by hand'}
                    {r.actor_sub ? ` · ${r.actor_sub}` : ''}
                    {r.created_at ? ` · ${new Date(r.created_at).toLocaleString()}` : ''}
                  </Text>
                </button>
              );
            })}
          </Stack>
        </ScrollArea>
      </Card>

      {/* RIGHT — what the selected revision changed. */}
      <Card withBorder p="lg" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto' }}>
        {current && <RevisionDetail
          entry={current}
          canUndo={canUndo}
          undoing={undoing === current.revision.revision}
          busy={undoing !== null}
          onUndo={() => undo(current)}
        />}
      </Card>
    </Group>
  );
}

function kindColour(kind: string): string {
  switch (kind) {
    case 'added': return 'green';
    case 'removed': return 'red';
    case 'edited': return 'blue';
    default: return 'violet';
  }
}

// undoEffect says what the button will actually do. "Puts it back as it was" is
// false for a created area — undoing that removes it — and a destructive click
// should not be described by a sentence written for the other case.
function undoEffect(entry: HistoryEntry): string {
  switch (changeKind(entry)) {
    case 'added':
      return 'Removes the area again.';
    case 'removed':
      return 'Puts the area back.';
    case 'edited':
      return 'Puts these areas back as they were.';
    default:
      return 'Puts each area back as it was, removing any this revision created.';
  }
}

function RevisionDetail({ entry, canUndo, undoing, busy, onUndo }: {
  entry: HistoryEntry;
  canUndo: boolean;
  undoing: boolean;
  busy: boolean;
  onUndo: () => void;
}) {
  const r = entry.revision;
  return (
    <Stack gap="md" data-testid={`revision-detail-${r.revision}`}>
      <div>
        <Group gap={8} mb={4}>
          <Text fw={600}>Revision {r.revision}</Text>
          <Badge size="sm" variant="light" color={r.origin === 'ask_session' ? 'violet' : 'gray'}>
            {r.origin === 'ask_session' ? 'approved in a chat' : 'edited by hand'}
          </Badge>
        </Group>
        <Text size="sm">{r.summary || '(no summary recorded)'}</Text>
        <Text size="xs" c="dimmed" mt={2}>
          {r.actor_sub ? `by ${r.actor_sub}` : 'actor not recorded'}
          {r.created_at ? ` · ${new Date(r.created_at).toLocaleString()}` : ''}
        </Text>
        {r.session_id && (
          <Text size="xs" c="dimmed" mt={2} style={{ wordBreak: 'break-all' }}>
            conversation {r.session_id} · proposal {r.proposal_id}
          </Text>
        )}
      </div>

      {canUndo && (
        <Group gap={8} wrap="nowrap" align="flex-start">
          <Button
            size="xs"
            variant="default"
            color={entry.blocker ? undefined : 'red'}
            loading={undoing}
            disabled={busy || !!entry.blocker}
            leftSection={<IconRotate2 size={14} />}
            onClick={entry.blocker ? undefined : onUndo}
            data-testid={entry.blocker ? `undo-blocked-${r.revision}` : `undo-${r.revision}`}
            style={{ flexShrink: 0 }}
          >
            Undo this change
          </Button>
          {/* The reason is text, not a tooltip: a tooltip on a disabled button
              never opens — the browser swallows the pointer events — so the
              one case that needs explaining would be the one case with none. */}
          <Text size="xs" c="dimmed" data-testid={`undo-note-${r.revision}`}>
            {entry.blocker
              ? `Revision ${entry.blocker.revision} also changed “${entry.blocker.areaId}”. Undo that one first — putting this older version back over a newer change would discard it.`
              : `${undoEffect(entry)} Recorded as a new revision, so the undo can itself be undone.`}
          </Text>
        </Group>
      )}

      {entry.changes.map(c => <AreaDiff key={c.areaId} change={c} />)}
    </Stack>
  );
}

// AreaDiff shows one area's two sides. A created area has no before and a
// folded-away one has no after, and both are said in words rather than shown
// as an empty panel.
function AreaDiff({ change }: { change: AreaChange }) {
  const { areaId, before, after, afterIsCurrent } = change;
  const name = after?.name || before?.name || areaId;
  return (
    <div data-testid={`area-change-${areaId}`}>
      <Group gap={6} mb={4} wrap="wrap">
        <Text size="sm" fw={600}>{name}</Text>
        <Badge size="xs" variant="light" color="gray">{areaId}</Badge>
        {!before && <Badge size="xs" variant="light" color="green">area created</Badge>}
        {!after && <Badge size="xs" variant="light" color="red">area removed</Badge>}
        {after && afterIsCurrent && <Badge size="xs" variant="light" color="blue">still current</Badge>}
      </Group>

      {before && after && <FieldRow label="Name" before={before.name} after={after.name} />}
      {/* Description earns a row of its own: a rewrite can move only that,
          and without it the pane would say the prompt did not change and show
          nothing else — a diff reporting that nothing happened. */}
      {before && after && (
        <FieldRow label="Description" before={before.description || ''} after={after.description || ''} />
      )}
      {before && after && (
        <FieldRow label="Priority" before={String(before.priority ?? '')} after={String(after.priority ?? '')} />
      )}
      {before && after && (
        <FieldRow
          label="Keywords"
          before={(before.keywords || []).join(', ')}
          after={(after.keywords || []).join(', ')}
        />
      )}

      {/* A created or folded-away area has one side, so there is nothing to
          diff — but it still has every field, and the prompt alone does not
          say what priority it runs at or what it matches on. */}
      {!(before && after) && <AreaFields area={(after || before)!} />}

      {before && after ? (
        <PromptDiff before={before.prompt || ''} after={after.prompt || ''} />
      ) : (
        <Code
          block
          style={{ fontSize: 11, maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap' }}
          data-testid={`area-text-${areaId}`}
        >
          {(after || before)?.prompt || '(no prompt)'}
        </Code>
      )}
    </div>
  );
}

// AreaFields states an area's fields flat, for the one-sided cases: a diff of
// one side against nothing reads worse than the thing itself. Fields the area
// left empty are left out rather than shown as a dash — an area legitimately
// has no description or no keywords, and a row per absence is noise in the
// place meant to show what changed.
function AreaFields({ area }: { area: PackAnalysisArea }) {
  const rows: [string, string][] = [
    ['Description', area.description || ''],
    ['Priority', String(area.priority ?? '')],
    ['Keywords', (area.keywords || []).join(', ')],
  ];
  return (
    <>
      {rows.filter(([, v]) => v !== '').map(([label, value]) => (
        <Group key={label} gap={6} wrap="nowrap" align="flex-start" mb={2}>
          <Text size="xs" c="dimmed" style={{ minWidth: 70 }}>{label}</Text>
          <Text size="xs">{value}</Text>
        </Group>
      ))}
    </>
  );
}

function FieldRow({ label, before, after }: { label: string; before: string; after: string }) {
  if (before === after) return null;
  return (
    <Group gap={6} wrap="nowrap" align="flex-start" mb={2}>
      <Text size="xs" c="dimmed" style={{ minWidth: 70 }}>{label}</Text>
      <Text size="xs" style={{ textDecoration: 'line-through', opacity: 0.7 }}>{before || '—'}</Text>
      <Text size="xs">→</Text>
      <Text size="xs" fw={600}>{after || '—'}</Text>
    </Group>
  );
}

// PromptDiff is the line diff, with unchanged runs collapsed: an analysis
// prompt is thousands of characters and almost all of it is context, so
// showing every line makes the few that moved hard to find.
function PromptDiff({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  const changed = lines.some(l => l.kind !== 'same');
  if (!changed) {
    return <Text size="xs" c="dimmed" mt={4}>The prompt did not change.</Text>;
  }
  const shown = collapseUnchanged(lines, 2);
  return (
    <div
      data-testid="prompt-diff"
      style={{
        marginTop: 6, maxHeight: 360, overflow: 'auto', fontFamily: 'var(--db-font-mono, monospace)',
        fontSize: 11, lineHeight: 1.5, border: '1px solid var(--db-border-default)',
        borderRadius: 6, padding: '8px 10px', background: 'var(--db-bg-muted)', whiteSpace: 'pre-wrap',
      }}
    >
      {shown.map((l, i) => l.gap ? (
        <div key={i} style={{ opacity: 0.5, padding: '2px 0' }}>⋯ {l.gap} unchanged line{l.gap === 1 ? '' : 's'}</div>
      ) : (
        <div key={i} style={{
          background: l.kind === 'added' ? 'var(--db-green-bg)' : l.kind === 'removed' ? 'var(--db-red-bg)' : 'transparent',
          color: l.kind === 'removed' ? 'var(--db-red-text)' : 'inherit',
          textDecoration: l.kind === 'removed' ? 'line-through' : 'none',
        }}>
          {l.kind === 'added' ? '+ ' : l.kind === 'removed' ? '- ' : '  '}{l.text || ' '}
        </div>
      ))}
    </div>
  );
}
