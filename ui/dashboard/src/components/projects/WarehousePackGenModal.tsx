'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  Alert, Anchor, Badge, Button, Group, Loader, Modal, Stack, Text, TextInput, Textarea,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconRefresh, IconWand } from '@tabler/icons-react';
import { api, DomainPack } from '@/lib/api';
import {
  packGenApi,
  PackGenProjectFields,
  WarehousePackGenState,
  WAREHOUSE_PACK_GEN_PENDING,
  WAREHOUSE_PACK_GEN_GENERATING,
  WAREHOUSE_PACK_GEN_DONE,
  WAREHOUSE_PACK_GEN_ACCEPTED,
  PackRiskConfigEdit,
  withRiskConfigHash,
} from '@/lib/packgen-api';
import { Warehouse, normId } from '@/lib/warehouses-api';
import { useLatestPackReader } from '@/lib/use-latest-pack';
import { useCategoryWeightOverrides } from '@/lib/insight-scoring-api';
import PackDraftReview from './PackDraftReview';

// WarehousePackGenModal drives the full per-datasource domain-pack
// lifecycle for a SECONDARY warehouse — generate → review/regenerate →
// accept — reusing the same PackDraftReview UI the primary onboarding
// flow uses. It is scoped to one warehouse id and drives the
// warehouse_packgen.<id> sub-state; the project stays ready throughout,
// so nothing here touches the project lifecycle. The primary's pack is
// generated during project onboarding (the wizard), not here.

export interface WarehousePackGenModalProps {
  opened: boolean;
  onClose: () => void;
  projectId: string;
  warehouse: Warehouse;
  // Current sub-state for this warehouse (from project.warehouse_packgen),
  // used as the initial view before the modal's own poll refreshes it.
  packState?: WarehousePackGenState;
  // The project's current schema_index_status ('ready' | 'needs_reindex' |
  // 'indexing' | 'pending_indexing' | 'failed' | 'cancelled' | ''). Pack
  // generation requires a ready index, so the modal gates Generate on it and
  // offers an inline reindex instead of asking the user to know the state.
  schemaIndexStatus?: string;
  // Called after any state change so the parent list refreshes badges.
  onChanged: () => void;
}

type PackGenProject = PackGenProjectFields;

// slugify derives a backend-valid pack slug (^[a-z][a-z0-9-]*$) from a
// free-text label: lowercase, non-alnum → hyphen, collapse + trim, and
// prefix a letter when the result would start with a digit.
function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!s) return '';
  return /^[a-z]/.test(s) ? s : `pack-${s}`;
}

export default function WarehousePackGenModal({
  opened, onClose, projectId, warehouse, packState, schemaIndexStatus, onChanged,
}: WarehousePackGenModalProps) {
  const whid = normId(warehouse.id);
  const router = useRouter();

  // Local mirror of this warehouse's sub-state + bound pack slug, seeded
  // from props and refreshed by the modal's own poll loop.
  const [state, setState] = useState<WarehousePackGenState | undefined>(packState);
  const [domain, setDomain] = useState<string>(warehouse.domain || '');

  // Live schema-index status, seeded from the prop and refreshed while
  // indexing runs so the Generate gate + reindex CTA reflect reality.
  const [idxStatus, setIdxStatus] = useState<string>(schemaIndexStatus || '');
  const [reindexing, setReindexing] = useState(false);

  // Generate form.
  const [packName, setPackName] = useState('');
  const [packSlug, setPackSlug] = useState('');
  const [packDescription, setPackDescription] = useState('');

  // Review state.
  const [pack, setPack] = useState<DomainPack | null>(null);
  const [packError, setPackError] = useState<string | null>(null);
  // Same guard as the project-level panel: a regeneration's read and a risk
  // save's read overlap here too, and applying the older answer would feed a
  // stale override back into the next edit.
  const { read: readPack, stale: packStale } = useLatestPackReader(setPack);
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [lastFeedback, setLastFeedback] = useState<Record<string, string>>({});
  const [regenerating, setRegenerating] = useState<ReadonlySet<string>>(new Set());
  // The risk-configuration edit, saved rather than regenerated. Owned here
  // for the reason the feedback map is: one state-free PackDraftReview drives
  // this modal and the project-level onboarding panel both.
  const [risk, setRisk] = useState<PackRiskConfigEdit>({});
  const [riskSaving, setRiskSaving] = useState(false);
  const [riskError, setRiskError] = useState<string | null>(null);
  const [riskSaved, setRiskSaved] = useState(false);

  const [busy, setBusy] = useState(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const st = state?.state || '';
  const running = st === WAREHOUSE_PACK_GEN_GENERATING
    || (st === WAREHOUSE_PACK_GEN_PENDING && Boolean(state?.request));
  const failed = st === WAREHOUSE_PACK_GEN_PENDING && !state?.request && Boolean(state?.last_error);
  const isDone = st === WAREHOUSE_PACK_GEN_DONE;
  // The category weights that WIN over whatever this pack declares — the
  // project's own — and this modal is the case where that bites: a secondary
  // datasource's pack is reviewed on a project that has been running for
  // months and may well have some.
  // Re-read when the draft reaches review: generation takes minutes, and a
  // weight saved meanwhile must be the one the review labels.
  const categoryWeights = useCategoryWeightOverrides(projectId, isDone);
  const isAccepted = st === WAREHOUSE_PACK_GEN_ACCEPTED;
  const showForm = !running && !isDone && !isAccepted; // '' or failed

  // Schema-index gate. Generation needs a ready index; a just-added / just-
  // changed datasource leaves the project needs_reindex, and reindexing
  // rebuilds the schema for ALL data sources (the primary + best-effort
  // secondaries), so the modal blocks Generate and offers the reindex inline.
  const indexReady = idxStatus === 'ready';
  const indexBuilding = idxStatus === 'indexing' || idxStatus === 'pending_indexing';

  // Reset local view + generate form each time the modal opens on a
  // datasource. The slug is seeded from the label; the user can override
  // it (independent thereafter — the slug is immutable once generated).
  useEffect(() => {
    if (!opened) return;
    setState(packState);
    setDomain(warehouse.domain || '');
    setIdxStatus(schemaIndexStatus || '');
    const base = warehouse.label || warehouse.id;
    setPackName(base);
    setPackSlug(slugify(base));
    setPackDescription('');
    setFeedback({});
    setLastFeedback({});
    setPackError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, whid]);

  // Managed-inference deployments pick the models themselves, and the project
  // settings page drops its AI tab entirely in that mode — so a "change the
  // model" link would land on General with nothing to do. Resolve the mode
  // before offering one; unknown (the fetch failed) is treated as self-hosted,
  // which is the common case and the one where the link works.
  const [aiConfigManaged, setAiConfigManaged] = useState(false);
  useEffect(() => {
    if (!opened) return;
    let cancelled = false;
    api.getAppConfig()
      .then((c) => { if (!cancelled) setAiConfigManaged(Boolean(c?.ai_config_managed)); })
      .catch(() => { /* treat as self-hosted */ });
    return () => { cancelled = true; };
  }, [opened]);

  // While the modal is on the form and the index is building, poll the
  // schema-index status so the Generate button unlocks on its own when
  // indexing finishes (no manual refresh, no guessing).
  useEffect(() => {
    if (!opened || !showForm || !indexBuilding) return;
    const interval = setInterval(async () => {
      try {
        const s = await api.getSchemaIndexStatus(projectId);
        setIdxStatus(s.status || '');
        if (s.status === 'ready') onChangedRef.current();
      } catch { /* transient — keep polling */ }
    }, 3000);
    return () => clearInterval(interval);
  }, [opened, showForm, indexBuilding, projectId]);

  const handleReindex = async () => {
    setReindexing(true);
    try {
      await api.reindexSchema(projectId);
      setIdxStatus('pending_indexing'); // optimistic; the poll reconciles
      onChangedRef.current();
      notifications.show({
        title: 'Reindexing started',
        message: 'Building the schema for all data sources. Generate unlocks when it is ready.',
        color: 'blue',
      });
    } catch (e) {
      notifications.show({ title: 'Could not start reindex', message: (e as Error).message, color: 'red' });
    } finally {
      setReindexing(false);
    }
  };

  // Load the draft pack once the datasource reaches done so the review
  // can render. Accepted packs are read-only here (further edits go via
  // Configure → Playbook), so no pack load is needed for them.
  useEffect(() => {
    if (!isDone || !domain) { setPack(null); return; }
    let cancelled = false;
    readPack(domain)
      .then(() => { if (!cancelled) setPackError(null); })
      .catch((e) => { if (!cancelled) setPackError((e as Error).message); });
    return () => { cancelled = true; };
  }, [isDone, domain]);

  // Poll while a run is in flight so the modal advances to review on its
  // own. Reads the pack-gen-aware project (community GET drops
  // warehouse_packgen) and pulls this warehouse's sub-state + binding.
  useEffect(() => {
    if (!opened || !running) return;
    const interval = setInterval(async () => {
      try {
        const p = await packGenApi.getProject<PackGenProject & { warehouses?: Warehouse[] }>(projectId);
        const nextState = p.warehouse_packgen?.[whid];
        const nextDomain = p.warehouses?.find((w) => normId(w.id) === whid)?.domain || '';
        setState(nextState);
        if (nextDomain) setDomain(nextDomain);
        const nextSt = nextState?.state || '';
        const stillRunning = nextSt === WAREHOUSE_PACK_GEN_GENERATING
          || (nextSt === WAREHOUSE_PACK_GEN_PENDING && Boolean(nextState?.request));
        if (!stillRunning) onChangedRef.current();
      } catch { /* transient — keep polling */ }
    }, 3000);
    return () => clearInterval(interval);
  }, [opened, running, projectId, whid]);

  const handleGenerate = async () => {
    const name = packName.trim();
    const slug = packSlug.trim();
    if (!name) { notifications.show({ title: 'Pack name required', message: 'Give the pack a name.', color: 'orange' }); return; }
    if (slug.length < 2 || !/^[a-z][a-z0-9-]*$/.test(slug)) {
      notifications.show({ title: 'Invalid slug', message: 'Slug must be lowercase letters, digits, hyphens; start with a letter.', color: 'orange' });
      return;
    }
    setBusy(true);
    try {
      await packGenApi.warehouseGenerate(projectId, whid, {
        pack_name: name, pack_slug: slug, pack_description: packDescription.trim(),
      });
      // Optimistically flip to the running view; the poll takes over.
      setState({ state: WAREHOUSE_PACK_GEN_PENDING, request: { run_id: 'pending', requested_at: '' } });
      onChangedRef.current();
    } catch (e) {
      notifications.show({ title: 'Could not start generation', message: (e as Error).message, color: 'red' });
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    setBusy(true);
    try {
      await packGenApi.warehouseCancel(projectId, whid);
      const p = await packGenApi.getProject<PackGenProject>(projectId);
      setState(p.warehouse_packgen?.[whid]);
      onChangedRef.current();
      notifications.show({ title: 'Generation cancelled', message: 'You can adjust and try again.', color: 'orange' });
    } catch (e) {
      notifications.show({ title: 'Could not cancel', message: (e as Error).message, color: 'red' });
    } finally {
      setBusy(false);
    }
  };

  // The risk editor is editable only when nothing is in flight that can change
  // the pack or the project, AND the pack on screen is known to be current.
  //
  // Derived once, here, rather than assembled at the point of use: four review
  // rounds found four different operations missing from that condition — a
  // regeneration of another section, this project's acceptance, a refresh that
  // was superseded, a refresh that failed. A conjunction spread across
  // components grows a hole every time an operation is added, so each
  // operation now contributes the flag it already sets and nothing has to
  // remember to join a list.
  const riskBusy = packStale || riskSaving || busy || regenerating.size > 0;

  const handleRegenerate = async (section: string) => {
    const fb = (feedback[section] || '').trim();
    if (!fb) { notifications.show({ title: 'Add feedback', message: 'Tell the agent what to change.', color: 'orange' }); return; }
    setRegenerating((prev) => new Set(prev).add(section));
    try {
      await packGenApi.warehouseRegenerateSection(projectId, whid, { section, feedback: fb });
      if (domain) await readPack(domain);
      setLastFeedback((prev) => ({ ...prev, [section]: fb }));
      setFeedback((prev) => ({ ...prev, [section]: '' }));
      notifications.show({ title: 'Section regenerated', message: section, color: 'green' });
    } catch (e) {
      notifications.show({ title: 'Could not regenerate', message: (e as Error).message, color: 'red' });
    } finally {
      setRegenerating((prev) => {
        const next = new Set(prev);
        next.delete(section);
        return next;
      });
    }
  };

  const handleRiskSave = async () => {
    setRiskSaving(true);
    setRiskError(null);
    setRiskSaved(false);
    try {
      // Already stamped at first touch; this is the untouched-edit fallback.
      // See the project-level panel.
      await packGenApi.warehouseSetRiskConfig(projectId, whid, withRiskConfigHash(risk, pack?.risk_config_hash));
    } catch (e: unknown) {
      // Kept in the editor so the reviewer can correct a rejected weight
      // without re-entering the rest.
      setRiskError((e as Error).message);
      setRiskSaving(false);
      return;
    }

    // The write landed, so the submitted edit IS the stored configuration now.
    // Retiring it is not optional: a copy kept past this point would shadow
    // the next read that carries someone else's newer weight, and the next
    // whole-entry edit would send the shadowed value back.
    setRisk({});
    setRiskSaved(true);

    // Re-read so the editor shows what was actually stored rather than what
    // was submitted: the server normalises a cleared override to an absent
    // field, and a screen still showing the submitted value cannot be told
    // from one that saved nothing.
    //
    // A failure HERE is not a failed save, and saying so would be a lie about
    // the server's state. It leaves the pack on screen older than the
    // server's, which keeps the editor frozen with no way back except a
    // reload — so that is what it says.
    try {
      if (domain) await readPack(domain);
    } catch (e: unknown) {
      notifications.show({
        title: 'Saved, but could not reload the pack',
        message: `${(e as Error).message} — reload the page to see the stored settings.`,
        color: 'orange',
      });
    } finally {
      setRiskSaving(false);
    }
  };

  const handleAccept = async () => {
    setBusy(true);
    try {
      await packGenApi.warehouseAccept(projectId, whid);
      const p = await packGenApi.getProject<PackGenProject>(projectId);
      setState(p.warehouse_packgen?.[whid]);
      onChangedRef.current();
      notifications.show({ title: 'Pack accepted', message: `${warehouse.label || whid} now uses its own playbook.`, color: 'green' });
    } catch (e) {
      notifications.show({ title: 'Could not accept', message: (e as Error).message, color: 'red' });
    } finally {
      setBusy(false);
    }
  };

  const handleFeedbackChange = useCallback((section: string, v: string) => {
    setFeedback((p) => ({ ...p, [section]: v }));
  }, []);

  const title = (
    <Group gap={8}>
      <IconWand size={18} />
      <Text fw={600}>Playbook — {warehouse.label || whid}</Text>
      {running && <Badge color="blue">Generating</Badge>}
      {isDone && <Badge color="green">Draft ready</Badge>}
      {isAccepted && <Badge color="green" variant="light">Accepted</Badge>}
    </Group>
  );

  return (
    <Modal opened={opened} onClose={onClose} title={title} size="xl" centered>
      <Stack gap="md">
        {showForm && (
          <>
            <Text size="sm" c="dimmed">
              Generate a playbook tailored to <b>{warehouse.label || whid}</b>. The agent reads
              this data source&apos;s indexed schema (plus the project&apos;s knowledge sources) and
              synthesises analysis areas, prompts, and a routing card for it — the same flow the
              primary data source used during onboarding.
            </Text>
            {failed && state?.last_error && (
              <Alert color="red" icon={<IconAlertCircle size={16} />} title="Last attempt failed">
                <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>{state.last_error}</Text>
                {/* This modal has no LLM editor of its own, and when the model
                    declined the request outright, changing it is the only
                    remedy. The settings page reads its active tab from the URL
                    hash, so #ai opens AI & Embedding directly — but that tab
                    does not exist in managed-inference mode, so say who can
                    change the model instead of linking nowhere. */}
                {aiConfigManaged ? (
                  <Text size="xs" c="dimmed" mt={6}>
                    Models are managed by DecisionBox on this deployment — contact support to have a different model configured.
                  </Text>
                ) : (
                  <Anchor component={Link} href={`/projects/${projectId}/settings#ai`} size="xs" mt={6} display="inline-block">
                    Open LLM settings
                  </Anchor>
                )}
              </Alert>
            )}
            {!indexReady && (
              indexBuilding ? (
                <Alert color="blue" variant="light" icon={<Loader size={16} />} title="Indexing data sources">
                  <Text size="sm">
                    Building the schema index for this project&apos;s data sources. <b>Generate pack</b>{' '}
                    unlocks automatically when it&apos;s ready — you can fill in the details below
                    meanwhile.
                  </Text>
                </Alert>
              ) : (
                <Alert color="orange" icon={<IconAlertCircle size={16} />} title="This data source isn't indexed yet">
                  <Text size="sm">
                    Pack generation reads <b>{warehouse.label || whid}</b>&apos;s indexed schema, which
                    isn&apos;t built yet{idxStatus === 'needs_reindex' ? ' (adding or changing a data source invalidates the index)' : ''}.
                    Reindexing rebuilds the schema for <b>all</b> of this project&apos;s data sources.
                  </Text>
                  <Group gap="xs" mt="sm">
                    <Button size="xs" leftSection={<IconRefresh size={14} />} onClick={handleReindex} loading={reindexing}>
                      Reindex now
                    </Button>
                    <Button size="xs" variant="subtle" onClick={() => router.push(`/projects/${projectId}`)}>
                      Open project page
                    </Button>
                  </Group>
                </Alert>
              )
            )}
            <TextInput
              label="Pack name"
              placeholder="e.g. Catalog analytics"
              value={packName}
              onChange={(e) => setPackName(e.currentTarget.value)}
            />
            <TextInput
              label="Pack slug"
              description="Lowercase letters, digits, hyphens; must start with a letter. Immutable once generated."
              placeholder="e.g. catalog-analytics"
              value={packSlug}
              onChange={(e) => setPackSlug(e.currentTarget.value)}
            />
            <Textarea
              label="Description (optional)"
              description="A hint the agent uses to steer the pack — what this data source is for."
              placeholder="e.g. Product catalog + inventory in Oracle; focus on stock and pricing."
              value={packDescription}
              onChange={(e) => setPackDescription(e.currentTarget.value)}
              autosize minRows={2} maxRows={5}
            />
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>Cancel</Button>
              <Button
                onClick={handleGenerate}
                loading={busy}
                disabled={!indexReady}
                leftSection={<IconWand size={16} />}
              >
                Generate pack
              </Button>
            </Group>
            {!indexReady && !indexBuilding && (
              <Text size="xs" c="dimmed" ta="right">Generate unlocks once the schema index is ready.</Text>
            )}
          </>
        )}

        {running && (
          <Stack gap="sm">
            <Group gap={8}>
              <Loader size="sm" />
              <Text size="sm">
                Generating the playbook for <b>{warehouse.label || whid}</b>. This usually takes a
                few minutes — you can close this dialog and come back; the status updates on the card.
              </Text>
            </Group>
            <Group justify="flex-end">
              <Button variant="default" color="orange" onClick={handleCancel} loading={busy}>
                Cancel generation
              </Button>
            </Group>
          </Stack>
        )}

        {isDone && (
          <Stack gap="md">
            <Group justify="space-between">
              <Text size="sm" c="dimmed">
                Review the draft below. Use per-section <b>Regenerate</b> to iterate (each rewrite
                saves inline), then <b>Accept</b> to make this pack this data source&apos;s own —
                discovery and Ask use it for {warehouse.label || whid} from then on.
              </Text>
              {/* Blocked while a risk save is in flight: accepting seeds this
                  datasource's prompts from the pack as it is NOW, so an
                  accept that overtakes the save would copy the pre-edit
                  weights and leave the save landing on a pack already
                  snapshotted. */}
              <Button
                onClick={handleAccept}
                loading={busy}
                disabled={riskSaving}
                title={riskSaving ? 'Saving risk settings…' : undefined}
              >
                Accept pack
              </Button>
            </Group>
            {packError && <Alert color="red" icon={<IconAlertCircle size={16} />}>{packError}</Alert>}
            {!pack && !packError && (
              <Group gap={8}><Loader size="xs" /><Text size="sm" c="dimmed">Loading draft…</Text></Group>
            )}
            {pack && (
              <PackDraftReview
                pack={pack}
                feedback={feedback}
                lastFeedback={lastFeedback}
                regenerating={regenerating}
                onFeedbackChange={handleFeedbackChange}
                onRegenerate={handleRegenerate}
                risk={risk}
                onRiskChange={(next) => {
                  // See the project-level panel: stamped at first touch, not
                  // at save, so a refreshed pack cannot lend its fingerprint
                  // to an edit composed before it.
                  setRisk(withRiskConfigHash(next, pack?.risk_config_hash));
                  setRiskSaved(false);
                }}
                onRiskSave={handleRiskSave}
                riskBusy={riskBusy}
                riskError={riskError}
                riskSaved={riskSaved}
                categoryWeights={categoryWeights}
              />
            )}
          </Stack>
        )}

        {isAccepted && (
          <Stack gap="md">
            <Alert color="green" variant="light" icon={<IconWand size={16} />} title="Pack is live">
              <Text size="sm">
                <b>{warehouse.label || whid}</b> uses its own playbook
                {domain ? <> (<code>{domain}</code>)</> : null}. Ask routes questions to it, and its
                discovery prompts are seeded. To iterate further, edit prompts from
                <b> Configure → Playbook</b>.
              </Text>
            </Alert>
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>Close</Button>
            </Group>
          </Stack>
        )}
      </Stack>
    </Modal>
  );
}
