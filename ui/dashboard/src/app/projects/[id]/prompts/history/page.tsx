'use client';

// The Playbook's change history, on its own page.
//
// Deliberately NOT in the navigation. It is a technical record — revisions,
// diffs, actor subjects, conversation ids — that matters when something looks
// wrong and is noise the rest of the time, so it is reachable from the
// Playbook page it describes and nowhere else. A route with no nav entry is
// how the data-driven navbar expresses that: there is nothing to hide.
//
// It is a page rather than a panel because a change history needs room. A
// revision's detail is a per-area diff of multi-kilobyte prompts; in the
// Playbook page's sidebar it was a list of one-liners, and anything more took
// height from the prompt editor that page exists for.

import { useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Alert, Button, Group, Loader, Select, Text, Title } from '@mantine/core';
import { IconAlertCircle, IconArrowLeft, IconDatabase } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import PlaybookHistory from '@/components/projects/PlaybookHistory';
import { api } from '@/lib/api';
import { warehousesApi, Warehouse, normId } from '@/lib/warehouses-api';

// Loaded is one project's load, carrying the project id it belongs to so a
// render for a different one is structurally "not loaded yet".
interface Loaded {
  projectId: string;
  // null when the read failed; `error` says why.
  project: { name: string; domain?: string } | null;
  warehouses: Warehouse[];
  primaryId: string;
  selectedWhid: string;
  error: string;
}

export default function PlaybookHistoryPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();

  // ONE piece of state, keyed by the project it was read for. Keyed, because
  // this route is reused when the id changes without a remount: React renders
  // with the new id BEFORE any effect can clear what the old one left, so a
  // frame can show project A's Playbook under project B's id — with the undo
  // addressed to B. An effect cannot close that window; deriving staleness
  // from the key closes it by construction, and every reset below disappears
  // with it.
  //
  // `project: null` means the read failed. The data source is decided here and
  // not carried over: warehouse ids are not unique across projects (every
  // project has a "default"), so a selection belongs to the project it was
  // made in.
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    // `live` discards a response that arrived after this effect was replaced:
    // the slower of two loads would otherwise win.
    let live = true;
    (async () => {
      try {
        const [p, list] = await Promise.all([api.getProject(id), warehousesApi.list(id)]);
        if (!live) return;
        const whs = list.warehouses || [];
        const prim = list.primary_warehouse_id || (whs[0] ? normId(whs[0].id) : '');
        // The URL, or this project's primary. A data source this project does
        // not have falls back to the primary rather than showing no Playbook.
        const asked = searchParams.get('datasource') || '';
        setLoaded({
          projectId: id,
          project: { name: p.name, domain: p.domain },
          warehouses: whs,
          primaryId: prim,
          selectedWhid: whs.some(wh => normId(wh.id) === asked) ? asked : prim,
          error: '',
        });
      } catch (e) {
        // Without this the page renders its "no Playbook" state, which says
        // the Playbook has no history rather than that nothing was read.
        if (live) {
          setLoaded({
            projectId: id, project: null, warehouses: [], primaryId: '',
            selectedWhid: '', error: (e as Error).message,
          });
        }
      }
    })();
    return () => { live = false; };
    // searchParams is read for its value at load, deliberately: the picker
    // below moves the selection without touching the URL, and re-running this
    // on a query change would fight it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Anything but this project's own load is "not loaded yet".
  const ready = loaded !== null && loaded.projectId === id ? loaded : null;

  if (ready === null) return <Shell><Loader /></Shell>;
  if (ready.error) {
    // Nothing was read, so the only data source this page knows is the one the
    // URL asked for — and the way back has to carry it, or a failed read sends
    // the user to the primary's Playbook instead of the one they came from.
    const asked = searchParams.get('datasource') || '';
    const href = asked
      ? `/projects/${id}/prompts?datasource=${encodeURIComponent(asked)}`
      : `/projects/${id}/prompts`;
    return (
      <Shell breadcrumb={[{ label: 'Change history' }]}>
        <Group>
          <Button variant="subtle" leftSection={<IconArrowLeft size={16} />}
            onClick={() => router.push(href)}>Playbook</Button>
        </Group>
        <Alert color="red" icon={<IconAlertCircle size={16} />} mt="md" data-testid="history-load-error">
          {/* Both reads are required and either can be the one that failed, so
              the sentence does not claim which — the cause is printed. */}
          This page could not be loaded, so the change history cannot be shown: {ready.error}
        </Alert>
      </Shell>
    );
  }

  const { project, warehouses, primaryId, selectedWhid } = ready;
  const selected = warehouses.find(wh => normId(wh.id) === selectedWhid);
  // A secondary carries its own binding; the primary's may still live on the
  // project, which is where it was before datasources were per-pack.
  const packSlug = selected?.domain || (selectedWhid === primaryId ? project?.domain : '') || '';
  const multiWarehouse = warehouses.length > 1;
  const backHref = selectedWhid
    ? `/projects/${id}/prompts?datasource=${encodeURIComponent(selectedWhid)}`
    : `/projects/${id}/prompts`;
  const dsOptions = warehouses.map(wh => {
    const wid = normId(wh.id);
    return { value: wid, label: `${wh.label || wid}${wid === primaryId ? ' (primary)' : ''}` };
  });

  return (
    <Shell
      fullWidth
      breadcrumb={project ? [
        { label: project.name, href: `/projects/${id}` },
        { label: 'Playbook', href: backHref },
        { label: 'Change history' },
      ] : undefined}
    >
      <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - var(--db-topbar-height) - 48px)' }}>
        <Group justify="space-between" mb="md" style={{ flexShrink: 0 }}>
          <Group>
            {/* Carrying the data source back is the other half of carrying it
                here: coming back to a different Playbook than the one just
                reviewed — or undone — is how somebody edits the wrong one. */}
            <Button variant="subtle" leftSection={<IconArrowLeft size={16} />}
              onClick={() => router.push(backHref)}>Playbook</Button>
            <div>
              <Title order={3}>Change history</Title>
              <Text size="xs" c="dimmed">
                Every change to this Playbook — made by hand or approved in a chat — with what it changed
                and an undo. {packSlug ? `Playbook: ${packSlug}.` : ''}
              </Text>
            </div>
          </Group>
          {multiWarehouse && (
            <Select
              leftSection={<IconDatabase size={16} />}
              data={dsOptions}
              value={selectedWhid}
              onChange={v => v && setLoaded(l => (l === null ? l : { ...l, selectedWhid: v }))}
              allowDeselect={false}
              w={300}
              aria-label="Data source"
              data-testid="history-datasource-select"
            />
          )}
        </Group>

        <PlaybookHistory packSlug={packSlug} projectId={id} datasourceId={selectedWhid} />

        {/* Said once, here, rather than implied by a button that is not there.
            The log records each change's own before-image, not a copy of the
            whole Playbook per change. */}
        <Text size="xs" c="dimmed" mt="sm" style={{ flexShrink: 0 }}>
          Changes are undone one at a time, newest first. There is no restore-to-version: each entry records
          only the areas it changed, so the Playbook can be walked backwards but not rebuilt as it stood at
          some earlier revision.
        </Text>
      </div>
    </Shell>
  );
}
