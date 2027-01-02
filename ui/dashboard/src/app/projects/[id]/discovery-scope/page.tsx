'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Button, Group, Loader, Select, Stack } from '@mantine/core';
import { IconArrowLeft, IconDatabase } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import DiscoveryScopePanel from '@/components/projects/DiscoveryScopePanel';
import { discoveryScopeApi } from '@/lib/discovery-scope-api';
import { warehousesApi, Warehouse } from '@/lib/warehouses-api';
import { usePermissions } from '@/components/PermissionProvider';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';

// DiscoveryScopePage is the standalone page at
// /projects/{id}/discovery-scope. Scope is per-datasource: on a
// multi-warehouse project a datasource selector picks which warehouse's scope
// to view/edit, and the panel + table list re-fetch for that datasource. A
// single-warehouse (or legacy) project shows no selector and behaves exactly as
// before (the primary datasource).
//
// The panel needs the WAREHOUSE's table list, which is why the table-list
// endpoint is asked for `source=warehouse` rather than its default. The scope
// is applied when the schema index is built, so after a scoped re-index the
// index holds exactly the tables already in scope — an index-sourced picker
// could only ever narrow a scope, never widen it. The live enumeration is
// names-only and sits behind the server's TTL + singleflight cache, but it does
// talk to the warehouse, so the page shows the picker's loading state while it
// runs and reports a failure instead of rendering a silently narrowed list. The
// answer is stored under the request it belongs to, so a datasource's catalogue
// can never be shown for a different one.
// Fetched in the page rather than inside the panel so the panel stays a pure
// controlled component. When reached from the pack-gen wizard (?from=generate),
// a back link returns the operator to that setup so setting a scope isn't a
// dead-end.
export default function DiscoveryScopePage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const fromGenerate = searchParams.get('from') === 'generate';
  // Saving the scope is the project.edit permission, the gate its route uses.
  const { can } = usePermissions();
  // Plan/license gate — render the upgrade page instead of an unusable panel
  // when Discovery Scope isn't available on this deployment.
  const { enabled, loading: capsLoading } = useFeatureEnabled('discovery-scope');
  // The catalogue is stored WITH the request it answers, and everything the
  // panel reads is derived from whether that request is still the current one.
  //
  // Three separate states that the effect had to remember to reset was the
  // wrong shape: the reset only ever happened on a datasource click, so any
  // other reason for the effect to re-run (a capabilities refresh flipping
  // `enabled`, which revalidates on focus and on a timer) left the previous
  // answer on screen as current. On a multi-warehouse project that could pair
  // the primary's scope with a secondary's table list, because the datasource
  // effect re-runs too and resets the selector to the primary — offering B's
  // tables for A's scope, in the one place where picking the wrong table is the
  // whole failure mode.
  //
  // Keyed, a stale answer simply isn't current, so `tablesLoading` is derived
  // rather than set — which also means no synchronous setState in the effect,
  // the thing react-hooks/set-state-in-effect rightly forbids.
  const [listing, setListing] = useState<{
    key: string; tables: string[]; unlisted: string[]; error: string | null;
  } | null>(null);
  // Datasources for the selector. Empty (or a single entry) => no selector, the
  // page drives the primary datasource. Populated from the data-sources
  // endpoint, which only lists >1 warehouse when multi-warehouse is enabled;
  // any failure (feature off, single-warehouse project) leaves it empty.
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  // selectedWh is the datasource id shown in the selector. '' means the primary;
  // on a multi-warehouse project we default it to the primary's id.
  const [selectedWh, setSelectedWh] = useState<string>('');
  // Whether the datasource list has settled (resolved or failed). Both the
  // panel and the catalogue fetch wait for it: see warehouseParam.
  const [whLoaded, setWhLoaded] = useState(false);

  const isMulti = warehouses.length > 1;
  // The warehouse_id sent to the API. On a multi-datasource project it is
  // always the SELECTED id, the primary included.
  //
  // "Primary" is a mutable alias, not a datasource: another operator can
  // promote a different warehouse while this page is open, and then an empty
  // warehouse_id resolves server-side to a datasource this page is not showing
  // — the scope read and save would land on it while the picker still lists the
  // old primary's tables. Saving one warehouse's table names into another's
  // scope is the worst thing this page can do, so it names the datasource it
  // means. The repository maps an explicit primary id to the same scope row as
  // an empty one (resolveScopeKey), so existing scopes are unaffected.
  //
  // Sending the id only once it is known is why the page waits for the
  // datasource list below: switching from undefined to a resolved id mid-edit
  // would re-fetch the panel and discard whatever was in progress.
  //
  // A single-datasource project keeps undefined — there is one datasource, so
  // the alias cannot move — and its requests are byte-identical to before.
  const warehouseParam = isMulti && selectedWh ? selectedWh : undefined;

  // The identity of the catalogue request. An answer stored under a different
  // key belongs to a datasource we are no longer showing.
  const tablesKey = `${id}|${warehouseParam ?? ''}`;
  const current = listing && listing.key === tablesKey ? listing : null;
  const allTables = current?.tables ?? [];
  const unlistedDatasets = current?.unlisted ?? [];
  const tablesError = current?.error ?? null;
  const tablesLoading = current === null;

  // Load the datasource list once (multi-warehouse only). A single-warehouse or
  // feature-off project fails or returns one entry — either way, no selector.
  useEffect(() => {
    if (capsLoading || !enabled) return;
    let cancelled = false;
    warehousesApi.list(id)
      .then((res) => {
        if (cancelled) return;
        const primary = res.primary_warehouse_id || res.warehouses?.[0]?.id || '';
        setWarehouses(res.warehouses ?? []);
        setSelectedWh(primary);
      })
      .catch(() => { /* no data-sources feature / single warehouse — no selector */ })
      .finally(() => { if (!cancelled) setWhLoaded(true); });
    return () => { cancelled = true; };
  }, [id, capsLoading, enabled]);

  // (Re)fetch the datasource's table list whenever the request identity changes
  // so the picker reflects the chosen warehouse's live catalogue. Each outcome
  // is stored under the key it answers; anything else is ignored as stale.
  useEffect(() => {
    // Waits for the datasource list as well: until it resolves this page cannot
    // know whether the project is multi-datasource, so a fetch started here
    // would go out un-scoped and be immediately superseded — and this fetch
    // enumerates the customer's warehouse, which is not something to spend
    // twice per page open.
    if (capsLoading || !enabled || !whLoaded) return;
    // `cancelled` is also what stops a listing the user moved on from writing
    // its answer: switching datasource re-runs this effect, which cleans up the
    // previous run first, so a late resolution from the abandoned request is
    // dropped rather than taking the slot belonging to the one now shown. No
    // further generation guard is needed — the tests in
    // discovery-scope-page.test.tsx pin that.
    //
    // Returning to a datasource whose answer is already stored shows that
    // answer while the refresh runs, deliberately: it is that datasource's own
    // catalogue, the server's TTL cache means the refresh usually confirms it
    // unchanged, and blanking the picker would trade a correct list for a
    // spinner. Only a DIFFERENT datasource's answer must never be shown, which
    // the key prevents.
    let cancelled = false;
    const key = tablesKey;
    discoveryScopeApi.listAvailableTables(id, warehouseParam, 'warehouse')
      .then((got) => {
        if (cancelled) return;
        setListing({ key, tables: got.tables, unlisted: got.unlistedDatasets, error: null });
      })
      .catch((e) => {
        if (cancelled) return;
        // An empty list rather than a stale one: the panel then shows only the
        // saved scope (so it can still be narrowed) and says why nothing can be
        // added right now.
        setListing({ key, tables: [], unlisted: [], error: (e as Error).message });
      });
    return () => { cancelled = true; };
  }, [id, capsLoading, enabled, whLoaded, warehouseParam, tablesKey]);

  if (capsLoading) {
    return <Shell><Group justify="center" mt="xl"><Loader /></Group></Shell>;
  }
  if (!enabled) {
    return <Shell><FeatureUpgrade featureKey="discovery-scope" /></Shell>;
  }
  // Wait for the datasource list before mounting the panel, so it mounts once
  // with the datasource id it will keep. Mounting it first with undefined and
  // then handing it a resolved id re-runs its fetch and discards any edit in
  // progress. Settled covers failure too (no data-sources feature, or a
  // single-warehouse project), which leaves the id undefined as before.
  if (!whLoaded) {
    return <Shell><Group justify="center" mt="xl"><Loader /></Group></Shell>;
  }

  const whLabel = (wh: Warehouse) => wh.label || wh.id;

  return (
    <Shell>
      <Stack gap="md">
        {fromGenerate && (
          <Group>
            <Button
              variant="subtle"
              size="xs"
              leftSection={<IconArrowLeft size={14} />}
              onClick={() => router.push(`/projects/${id}/generate`)}
            >
              Back to pack setup
            </Button>
          </Group>
        )}
        {isMulti && (
          <Select
            label="Data source"
            description="Each data source has its own scope. Pick which one to configure."
            leftSection={<IconDatabase size={16} />}
            data={warehouses.map((wh) => ({ value: wh.id, label: whLabel(wh) }))}
            value={selectedWh}
            onChange={(v) => {
              if (!v || v === selectedWh) return;
              // The selection changes the request key, so the previous
              // datasource's answer stops being current by itself and the
              // picker is back in its listing state — no resets needed for the
              // tables.
              //
              // A stored FAILURE is dropped, though. Switching away and back
              // would otherwise show it again while its retry is still running,
              // and an error is a claim about right now in a way a catalogue is
              // not: the tables are still that datasource's tables, but "this
              // couldn't be listed" may already be untrue.
              setListing((l) => (l?.error ? null : l));
              setSelectedWh(v);
            }}
            allowDeselect={false}
            maw={420}
            data-testid="scope-datasource-select"
          />
        )}
        <DiscoveryScopePanel
          projectId={id}
          allTables={allTables}
          unlistedDatasets={unlistedDatasets}
          tablesLoading={tablesLoading}
          tablesError={tablesError}
          canEdit={can('project.edit', 'member')}
          warehouseId={warehouseParam}
        />
      </Stack>
    </Shell>
  );
}
