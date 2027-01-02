'use client';

import { ComponentType, useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import {
  Alert, Button, Card, Group, Loader, Modal, SegmentedControl, Stack, Stepper, Text, Title,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconDatabase, IconWand, IconUpload, IconFilter } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import WarehouseConfigPanel from '@/components/projects/WarehouseConfigPanel';
import ProvidersPanel from '@/components/projects/ProvidersPanel';
import FileIngestionPanel from '@/components/projects/FileIngestionPanel';
import { LayerModelsPanel } from '@/components/projects/LayerModelsPanel';
import { useLLMConfig } from '@/components/projects/useLLMConfig';
import { SchemaIndexPanel } from '@/components/SchemaIndexPanel';
import { api, Project, SchemaIndexStatus } from '@/lib/api';
import { ingestionApi } from '@/lib/ingestion-api';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import {
  packGenApi,
  PROJECT_STATE_PACK_GENERATION_PENDING,
  PROJECT_STATE_PACK_GENERATION,
  PROJECT_STATE_PACK_GENERATION_DONE,
  PackGenProjectFields,
} from '@/lib/packgen-api';

// Pack-gen-aware Project view — community's Project lacks the
// generate_pack / pack_gen_last_error / pack_gen_request fields, so
// any pack-gen-aware code paths cast at the boundary.
type PackGenProject = Project & PackGenProjectFields;

// KnowledgeSourcesPanel ships in the enterprise overlay only. We probe
// for it at runtime — when present (enterprise build) we render the
// real panel inside step 1; when absent (community build) we fall back
// to a placeholder alert so the wizard still loads.
type KnowledgeSourcesPanelProps = {
  projectId: string;
  variant: 'page' | 'wizard';
  intro?: string;
  onReadyChange?: (ready: boolean) => void;
};

function useKnowledgeSourcesPanel(): ComponentType<KnowledgeSourcesPanelProps> | null {
  const [Comp, setComp] = useState<ComponentType<KnowledgeSourcesPanelProps> | null>(null);
  useEffect(() => {
    let cancelled = false;
    import('@/components/projects/KnowledgeSourcesPanel')
      .then((mod) => {
        if (!cancelled && mod?.default) setComp(() => mod.default as ComponentType<KnowledgeSourcesPanelProps>);
      })
      .catch(() => { /* community build — panel not present */ });
    return () => { cancelled = true; };
  }, []);
  return Comp;
}

// PackGenWizardPage hosts the three-step pack-generation wizard for
// projects in pack_generation_pending state. Existing per-project pages
// for sources / warehouse / providers are reused via panel components,
// so this route only owns the stepper chrome and the launch button.
export default function PackGenWizardPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  // Plan/license gate — the wizard IS the pack-generation feature; render the
  // upgrade page when it isn't available on this deployment. File-ingestion and
  // knowledge-sources availability (which data-source sub-modes to offer) also
  // come from the shared capability map — no per-feature route probing.
  const { enabled: packGenEnabled, loading: capsLoading } = useFeatureEnabled('pack-gen');
  const { enabled: fileIngestionEnabled } = useFeatureEnabled('file-ingestion');
  const { enabled: sourcesEnabledCap } = useFeatureEnabled('knowledge-sources');
  // Discovery-scope availability gates the pre-index "restrict tables?" prompt on
  // the Generate step. When on, the operator can limit which tables get indexed
  // (and thus what Ask / pack-gen / discovery see) before building the index.
  const { enabled: discoveryScopeEnabled } = useFeatureEnabled('discovery-scope');
  // Data-source step: connect an external warehouse, or upload files and let
  // DecisionBox build the warehouse. Seeded from ?source=files (set by the
  // new-project "Upload files" entry) and flipped to 'files' if an ingestion
  // session already exists (returning to a file draft mid-flow).
  const [dataSourceMode, setDataSourceMode] = useState<'warehouse' | 'files'>(
    searchParams.get('source') === 'files' ? 'files' : 'warehouse',
  );
  // File ingestion available on this deployment (env flag + license). When
  // false the "Upload files" segment is hidden and the step falls back to the
  // warehouse connector, so a disabled deployment can't dead-end here.
  const [fileIngestionAvailable, setFileIngestionAvailable] = useState(false);
  // Whether the knowledge-sources plugin is available (SOURCES_ENABLED). Probed
  // like fileIngestionAvailable so the Knowledge Sources step can hide its panel
  // when the sources routes aren't registered — otherwise the panel's mount
  // fetch dead-ends on chi's 404 and blocks the wizard. Default false → hidden
  // until the probe confirms availability.
  const [sourcesAvailable, setSourcesAvailable] = useState(false);
  const [project, setProject] = useState<PackGenProject | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [launching, setLaunching] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  // Managed-inference deployments preset every layer and the embedding config
  // server-side, so the pack-gen wizard's two AI-config steps show a
  // "managed" note instead of the editors (the project's llm/embedding
  // are already the gateway preset, so providersReady is satisfied and
  // the user just clicks through). Default false (self-hosted).
  const [aiConfigManaged, setAiConfigManaged] = useState(false);
  const [discardOpened, { open: openDiscard, close: closeDiscard }] = useDisclosure(false);
  const KnowledgeSourcesPanel = useKnowledgeSourcesPanel();

  // The per-layer LLM configuration (#407). The table-description model the
  // blurb step used to set is one of these layers now, so that step became
  // "Models" — the same panel the settings page shows, on the draft project
  // this wizard already created.
  // What a successful AI-provider save has to do, whichever half saved.
  //
  // Re-read the project through the pack-gen endpoint (community's
  // updateProject returns a shape that drops generate_pack /
  // pack_gen_last_error, which the wizard header reads), and move on once
  // both halves are configured. It is attached to BOTH the LLM lifecycle this
  // page owns and <ProvidersPanel>'s embedding half: the LLM save goes
  // through the shared hook now, so attaching it to the panel alone left
  // project.llm empty after a successful save — and Next disabled with
  // nothing the user could do about it.
  const onProvidersSaved = (saved: Project) => {
    void refresh();
    if (saved.llm?.provider && saved.llm?.model && saved.embedding?.provider && saved.embedding?.model) {
      setActive(stepIds.indexOf('models'));
    }
  };
  const llmConfig = useLLMConfig(id, onProvidersSaved);
  // Schema-index status drives the "can we generate yet?" gate on the
  // Generate step. The orchestrator hard-rejects pack-gen when this
  // isn't "ready" (an empty schema slice would otherwise produce a
  // pack with hallucinated table names) so the wizard mirrors that
  // gate visually instead of letting the user click into an error.
  const [indexStatus, setIndexStatus] = useState<SchemaIndexStatus | null>(null);
  const [kickingIndex, setKickingIndex] = useState(false);

  useEffect(() => {
    // Don't touch the wizard's (gated) endpoints until capabilities resolve and
    // pack-gen is available — otherwise the mount fetch 404s / adds audit noise
    // for a deployment without the feature. The render below shows the upgrade
    // page in that case.
    if (capsLoading || !packGenEnabled) return;
    // Use packGenApi.getProject so generate_pack +
    // pack_gen_last_error survive the wire. Community's
    // GET /api/v1/projects/{id} drops those fields and would blank
    // the wizard's pack-name summary + hide any previous failure.
    Promise.all([
      packGenApi.getProject<PackGenProject>(id),
      api.getAppConfig().catch(() => ({ ai_config_managed: false })),
      // Only probe for an existing ingestion draft when File Ingestion is on.
      fileIngestionEnabled ? ingestionApi.get(id).catch(() => null) : Promise.resolve(null),
    ])
      .then(([p, appConfig, ingestion]) => {
        setProject(p);
        setAiConfigManaged(appConfig.ai_config_managed);
        setFileIngestionAvailable(fileIngestionEnabled);
        setSourcesAvailable(sourcesEnabledCap);
        // Returning to a file-upload draft: an ingestion session already
        // exists, so land on the files sub-mode of the data-source step.
        if (ingestion) setDataSourceMode('files');
        // Send the user back to the project page if there is no draft
        // pack-gen flow active. The project page renders its own state-
        // specific banners (running, draft preview, ready) so we don't
        // duplicate them here.
        if (p.state !== PROJECT_STATE_PACK_GENERATION_PENDING) {
          router.replace(`/projects/${id}`);
        }
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [id, router, capsLoading, packGenEnabled, fileIngestionEnabled, sourcesEnabledCap]);

  // refresh re-fetches the project doc + applies it to local state.
  // Called after async writes (pack-generate failure, schema-index
  // status changes, etc.) so the wizard reflects the latest server
  // state without a full page reload.
  const refresh = async () => {
    try {
      const p = await packGenApi.getProject<PackGenProject>(id);
      setProject(p);
    } catch { /* ignore */ }
  };

  // Show the file-upload sub-mode only when the user picked it AND the
  // deployment supports it — otherwise the data-source step is the warehouse
  // connector, so a disabled deployment (or a stale ?source=files) can't strand
  // the user on an ingestion flow that would 404.
  const showFiles = dataSourceMode === 'files' && fileIngestionAvailable;
  const warehouseReady = Boolean(project?.warehouse?.provider && (project.warehouse.datasets || []).length > 0);
  const llmReady = Boolean(project?.llm?.provider && project?.llm?.model);
  const embeddingReady = Boolean(project?.embedding?.provider && project?.embedding?.model);
  const providersReady = llmReady && embeddingReady;
  const modelsValid = !llmConfig.validationError;
  const indexReady = indexStatus?.status === 'ready';
  const indexInFlight = indexStatus?.status === 'indexing' || indexStatus?.status === 'pending_indexing';
  const indexNeedsTrigger = indexStatus !== null && !indexReady && !indexInFlight;

  // Wizard steps, keyed by id. In managed-inference mode the two AI-config
  // steps (providers + embedding, and the per-layer models) drop out — their
  // configuration is
  // preset + immutable server-side, so there is nothing to configure and
  // nothing to gate on. aiConfigManaged is resolved in the load effect before
  // the Stepper renders, so `active` indexes a stable list. Same treatment as
  // projects/new/page.tsx.
  const stepIds = aiConfigManaged
    ? ['sources', 'warehouse', 'generate']
    : ['providers', 'models', 'sources', 'warehouse', 'generate'];

  // Kick a fresh schema-index run. Used by the inline "Build / Re-index
  // schema" button on the Generate step — the SchemaIndexPanel embedded
  // below also exposes Cancel / Retry actions, so this is just the
  // entry-point shortcut for users who land on the Generate step
  // before the worker has touched the project.
  const handleStartIndex = async () => {
    if (!warehouseReady) return;
    setKickingIndex(true);
    try {
      await api.reindexSchema(id);
      // Optimistic state flip: SchemaIndexPanel polls every 2s, so
      // without this the parent's gating UI lags 0–2s behind the
      // user's click. Setting status to pending_indexing immediately
      // means the gate, the badge, and the disabled-button hint all
      // update on the same tick the user clicks. The next real poll
      // overwrites with whatever the worker has actually done by
      // then.
      setIndexStatus({ status: 'pending_indexing' } as SchemaIndexStatus);
      notifications.show({ title: 'Indexing started', message: 'Schema indexing is running. Generate will unlock once it is ready.', color: 'blue' });
    } catch (e: unknown) {
      notifications.show({ title: 'Could not start indexing', message: (e as Error).message, color: 'red' });
    } finally {
      setKickingIndex(false);
    }
  };

  const handleLaunch = async () => {
    setLaunching(true);
    // The new endpoint returns 202 immediately; awaiting it costs
    // an HTTP round-trip and gives us a clean error path. If the
    // POST fails (license-off 404, shutdown 503, stale-state 409,
    // network), we stay in the wizard and surface the error
    // rather than redirect to a project page that has no run to
    // show. The project-page's PackGenStatusPanel takes over for
    // live progress once we redirect on success.
    try {
      await packGenApi.generate(id);
    } catch (e: unknown) {
      const msg = (e as Error).message;
      const friendly = msg.toLowerCase().includes('not available')
        ? 'Pack generation is not available on this deployment. Contact your administrator.'
        : msg;
      notifications.show({ title: 'Could not start generation', message: friendly, color: 'red' });
      // Re-fetch so any pack_gen_last_error the orchestrator
      // wrote shows up on the next render.
      void refresh();
      setLaunching(false);
      return;
    }

    // Poll up to 15 × 200ms (3s) for state flip so the project
    // page mounts with the running-state UI directly, not the
    // pending-state branch. Bail early on transition or fresh
    // error.
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const p = await packGenApi.getProject<PackGenProject>(id);
        if (
          p.state === PROJECT_STATE_PACK_GENERATION ||
          p.state === PROJECT_STATE_PACK_GENERATION_DONE ||
          (p.pack_gen_last_error && p.pack_gen_last_error !== project?.pack_gen_last_error)
        ) {
          setProject(p);
          break;
        }
      } catch { /* transient — keep polling */ }
    }
    setLaunching(false);
    router.push(`/projects/${id}`);
  };

  const handleDiscard = async () => {
    setDiscarding(true);
    try {
      await api.deleteProject(id);
      notifications.show({ title: 'Draft discarded', message: 'Project removed.', color: 'gray' });
      router.push('/');
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setDiscarding(false);
      closeDiscard();
    }
  };

  if (capsLoading) return <Shell><Loader /></Shell>;
  if (!packGenEnabled) return <Shell><FeatureUpgrade featureKey="pack-gen" /></Shell>;
  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  // Once we know the project is being generated or done, the redirect
  // effect above kicks in. Render nothing extra to avoid flashing the
  // wizard chrome on the way out.
  if (project.state === PROJECT_STATE_PACK_GENERATION || project.state === PROJECT_STATE_PACK_GENERATION_DONE) {
    return <Shell><Loader /></Shell>;
  }

  const breadcrumb = [
    { label: 'Projects', href: '/' },
    { label: project.name, href: `/projects/${id}` },
    { label: 'Generate pack' },
  ];

  const topActions = (
    <Group gap="xs">
      {/* The wizard auto-saves at every step (each panel calls
          PUT /projects on Save), so "back to projects" is a no-op
          relative to persistence. The previous label "Save and
          finish later" implied a manual save action that doesn't
          exist. */}
      <Button variant="subtle" size="xs" onClick={() => router.push('/')}>Back to projects</Button>
      <Button variant="subtle" color="red" size="xs" onClick={openDiscard}>Discard</Button>
    </Group>
  );

  return (
    <Shell breadcrumb={breadcrumb} actions={topActions}>
      <Stack gap="lg" maw={720}>
        <Stack gap={4}>
          <Group gap={8}>
            <IconWand size={20} />
            <Title order={3}>Generate playbook</Title>
          </Group>
          <Text size="sm" c="dimmed">
            <b>{project.generate_pack?.pack_name}</b>
            {' '}({project.generate_pack?.pack_slug})
          </Text>
        </Stack>

        <Stepper active={active} onStepClick={setActive} allowNextStepsSelect={false}>
          {!aiConfigManaged && (
          <Stepper.Step label="LLM + embedding" description="Required to index sources">
            <Card withBorder p="lg" mt="md">
              <Stack>
                <Text size="sm" c="dimmed">
                  Pack generation runs against your LLM provider, and knowledge sources are indexed by your embedding provider. Configure both before uploading sources.
                </Text>
                {/*
                  * One LLM configuration lifecycle for the whole wizard. The
                  * providers step writes the entries and the next step reads
                  * them; two instances of the hook would load independently,
                  * so this step's save would be invisible to the Models step
                  * — which would then write its empty copy back over it.
                  */}
                <ProvidersPanel projectId={id} variant="wizard" llmConfig={llmConfig} onSaved={onProvidersSaved} />
              </Stack>
            </Card>
          </Stepper.Step>
          )}

          {!aiConfigManaged && (
          <Stepper.Step label="Models" description="One model, or a different one per layer">
            <Card withBorder p="lg" mt="md">
              <Stack>
                <Text size="sm" c="dimmed">
                  One model runs every layer unless you say otherwise. The one
                  worth looking at here is <b>Table descriptions</b>: schema
                  indexing writes a one-line description per table for the agent
                  to retrieve, and on an ERP-scale schema (1k+ tables) that is
                  the bulk of the indexing spend — a cheap, fast model does it
                  well. Spike winners against a real 2K-table ERP: Bedrock{' '}
                  <code>qwen.qwen3-32b-v1:0</code>, OpenAI <code>gpt-4.1-nano</code>.
                </Text>
                <LayerModelsPanel
                  projectId={id}
                  entries={llmConfig.entries}
                  savedEntries={llmConfig.savedEntries}
                  savedGeneration={llmConfig.savedGeneration}
                  providers={llmConfig.providers}
                  value={llmConfig.layerModels}
                  onChange={llmConfig.setLayerModels}
                />
                {llmConfig.validationError && (
                  <Text size="xs" c="orange">{llmConfig.validationError}</Text>
                )}
                <Group justify="flex-end">
                  <Button
                    // Only a SAVED configuration advances the wizard: save()
                    // reports its failure as a notification and resolves
                    // false, and moving on would leave the user past a step
                    // whose values were never stored.
                    onClick={() => { void llmConfig.save().then((ok) => { if (ok) setActive(stepIds.indexOf('sources')); }); }}
                    loading={llmConfig.saving}
                    disabled={!modelsValid}
                  >
                    Save and continue
                  </Button>
                </Group>
              </Stack>
            </Card>
          </Stepper.Step>
          )}

          <Stepper.Step label="Knowledge sources" description="What the LLM will read">
            {(!aiConfigManaged && !providersReady) ? (
              <Card withBorder p="lg" mt="md">
                <Alert color="orange" icon={<IconAlertCircle size={16} />} title="Configure providers first">
                  <Text size="sm">
                    Knowledge sources are embedded as soon as you upload them, so an embedding provider must already be saved. Go back to step 1 and finish configuring LLM + embedding before adding sources.
                  </Text>
                </Alert>
              </Card>
            ) : (KnowledgeSourcesPanel && sourcesAvailable) ? (
              <div style={{ marginTop: 'var(--mantine-spacing-md)' }}>
                <KnowledgeSourcesPanel
                  projectId={id}
                  variant="wizard"
                  intro="Upload website URLs, DOCX/XLSX/CSV/MD/TXT files, or paste free-text notes describing your business. The agent embeds these and uses them — together with your warehouse schema — to synthesize the pack."
                />
              </div>
            ) : (
              <Card withBorder p="lg" mt="md">
                <Stack>
                  <Group gap={6}>
                    <IconUpload size={18} />
                    <Title order={5}>Knowledge sources</Title>
                  </Group>
                  <Text size="sm" c="dimmed">
                    Upload website URLs, DOCX/XLSX/CSV/MD/TXT files, or paste free-text notes describing your business. The agent embeds these and uses them — together with your warehouse schema — to synthesize the pack.
                  </Text>
                  <Alert color="blue" icon={<IconAlertCircle size={16} />} title="Knowledge sources not available">
                    This deployment does not have the knowledge-sources feature enabled, so this step is skipped. Pack generation still runs against your warehouse schema, though sources usually improve the result.
                  </Alert>
                </Stack>
              </Card>
            )}
          </Stepper.Step>

          <Stepper.Step label="Data source" description={fileIngestionAvailable ? 'Connect a warehouse or upload files' : 'Connect your data'}>
            <Card withBorder p="lg" mt="md">
              <Stack>
                {/* File ingestion may be off on this deployment; if so, only the
                    warehouse connector is offered and showFiles stays false. */}
                {fileIngestionAvailable && (
                  <SegmentedControl
                    value={showFiles ? 'files' : 'warehouse'}
                    onChange={(v) => setDataSourceMode(v as 'warehouse' | 'files')}
                    data={[
                      { value: 'warehouse', label: 'Connect a data warehouse' },
                      { value: 'files', label: 'Upload files' },
                    ]}
                    fullWidth
                  />
                )}

                {!showFiles ? (
                  <Stack gap="xs">
                    <Alert color="blue" variant="light" title="This is the project's primary data source">
                      <Text size="sm">
                        Pack generation runs against this warehouse. After the project is created you can
                        give it a routing description + card (subject areas, key entities, key metrics) and
                        connect additional SQL warehouses — Postgres, Oracle, etc. — from <b>Configure → Data
                        Sources</b>. The agent then routes each question to the right one.
                      </Text>
                    </Alert>
                    <WarehouseConfigPanel projectId={id} variant="wizard" onSaved={(saved) => {
                      // Same pack-gen-aware refresh as the providers
                      // panel — community's updateProject response would
                      // blank the pack-gen-aware fields.
                      void refresh();
                      if (saved.warehouse?.provider && (saved.warehouse.datasets || []).length > 0) {
                        setActive(stepIds.indexOf('generate'));
                      }
                    }} />
                  </Stack>
                ) : (
                  <Stack gap="xs">
                    <Group gap={6}>
                      <IconDatabase size={18} />
                      <Title order={5}>Upload files</Title>
                    </Group>
                    <FileIngestionPanel
                      projectId={id}
                      variant="wizard"
                      intro="Upload spreadsheets (xlsx, csv) and optional context documents (pdf, docx, pptx, md, txt). DecisionBox designs a warehouse, loads the data, and reconciles the totals against the files’ own summary sheets. Once the warehouse is built and indexed, continue to generate the pack."
                      onReadyChange={(ready) => {
                        if (!ready) return;
                        // The warehouse is now wired (postgres + schema) and the
                        // schema index is ready — refresh so warehouseReady flips
                        // and jump to the Generate step.
                        void refresh();
                        setActive(stepIds.indexOf('generate'));
                      }}
                    />
                  </Stack>
                )}
              </Stack>
            </Card>
          </Stepper.Step>

          <Stepper.Step label="Generate" description="Run the agent">
            <Card withBorder p="lg" mt="md">
              <Stack>
                <Title order={5}>Ready to generate</Title>
                <Text size="sm" c="dimmed">
                  Pack generation needs a fresh schema index of your warehouse — without it the LLM can only guess at table names. The panel below shows the current state; the <b>Generate pack</b> button unlocks once the index is ready.
                </Text>
                {project.pack_gen_last_error && (
                  <Alert color="red" icon={<IconAlertCircle size={16} />} title="Last attempt failed">
                    <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>{project.pack_gen_last_error}</Text>
                    <Text size="xs" c="dimmed" mt={6}>
                      Common fixes: index the warehouse first if not already done, fix the warehouse configuration if indexing failed, or sharpen the pack description.
                    </Text>
                    {/* "pick a more capable LLM" used to be the last item in the
                        list above, which is advice with nowhere to act on it —
                        and for a model that declined the request outright it is
                        the ONLY thing that helps. Make it the step it actually
                        is. In managed-inference mode the wizard has no provider
                        step (stepIds omits it), so offer nothing rather than a
                        button that jumps nowhere. */}
                    {stepIds.includes('providers') ? (
                      <Button
                        variant="subtle"
                        size="compact-xs"
                        mt={6}
                        px={0}
                        onClick={() => setActive(stepIds.indexOf('providers'))}
                      >
                        Change the LLM for this project
                      </Button>
                    ) : (
                      <Text size="xs" c="dimmed" mt={6}>
                        Models are managed by DecisionBox on this deployment — contact support to have a different model configured.
                      </Text>
                    )}
                  </Alert>
                )}
                <SummaryRow label="Pack name" value={project.generate_pack?.pack_name || ''} />
                <SummaryRow label="Pack slug" value={project.generate_pack?.pack_slug || ''} />
                <SummaryRow
                  label="LLM"
                  value={aiConfigManaged ? 'Managed by DecisionBox' : (llmReady ? `${project.llm.provider} / ${project.llm.model}` : 'Not configured')}
                  ok={aiConfigManaged || llmReady}
                />
                <SummaryRow
                  label="Embedding"
                  value={aiConfigManaged ? 'Managed by DecisionBox' : (embeddingReady ? `${project.embedding.provider} / ${project.embedding.model}` : 'Not configured')}
                  ok={aiConfigManaged || embeddingReady}
                />
                <SummaryRow
                  label="Models"
                  value={
                    aiConfigManaged
                      ? 'Managed by DecisionBox'
                      : layerSummary(llmConfig.layerModels)
                  }
                  ok={aiConfigManaged || llmConfig.configured}
                />
                <SummaryRow label="Warehouse" value={warehouseReady ? `${project.warehouse.provider} / ${(project.warehouse.datasets || []).join(', ')}` : 'Not configured'} ok={warehouseReady} />
                <SummaryRow
                  label="Schema index"
                  value={
                    indexStatus === null
                      ? 'Loading…'
                      : indexReady
                        ? 'Ready'
                        : indexInFlight
                          ? `Building (${indexStatus?.status})`
                          : indexStatus?.status
                            ? `Not ready (${indexStatus.status})`
                            : 'Not built yet'
                  }
                  ok={indexReady}
                />

                {/* Ask BEFORE the first index whether to restrict the table set.
                    Indexing is where scope takes effect — only in-scope tables
                    get described, embedded, and surfaced to Ask / pack-gen /
                    discovery — so this is the moment to choose. Optional and
                    non-blocking: skip it and the whole warehouse is indexed.
                    Scoped ONLY to the connect-a-warehouse path: the file-upload
                    path builds the warehouse (and its index) from exactly the
                    files you uploaded — there's no big existing catalog to
                    narrow — and ingestion indexes inline, so there's no
                    pre-index moment to hook. Also gated on the feature being on
                    and no index existing yet (once one is building/ready,
                    restricting means a re-index, which the scope page drives). */}
                {discoveryScopeEnabled && dataSourceMode === 'warehouse' && warehouseReady && indexNeedsTrigger && (
                  <Alert color="blue" variant="light" icon={<IconFilter size={16} />} title="Restrict which tables get indexed? (optional)">
                    <Text size="sm">
                      By default the entire warehouse is indexed — every table is described, embedded, and visible to Ask, pack generation, and discovery. On a large warehouse you can limit that to a subset first; the scope you choose is applied from this index onward.
                    </Text>
                    <Button
                      variant="light"
                      size="xs"
                      mt="sm"
                      leftSection={<IconFilter size={14} />}
                      onClick={() => router.push(`/projects/${id}/discovery-scope?from=generate`)}
                    >
                      Set table scope →
                    </Button>
                  </Alert>
                )}

                {/* Inline schema-index control. Same panel the discovery
                    page uses — Build / Cancel / Retry / Re-index buttons
                    appear depending on the current status. Wires
                    onStatusChange so the Generate button below can gate
                    on the same state without a separate poll. */}
                {warehouseReady && (
                  <SchemaIndexPanel
                    projectId={id}
                    title="Schema index"
                    onStatusChange={setIndexStatus}
                  />
                )}

                <Group justify="flex-end" mt="sm">
                  {indexNeedsTrigger && (
                    <Button
                      variant="default"
                      onClick={handleStartIndex}
                      loading={kickingIndex}
                      disabled={!warehouseReady}
                    >
                      Build schema index
                    </Button>
                  )}
                  <Button
                    onClick={handleLaunch}
                    loading={launching}
                    disabled={!warehouseReady || (!aiConfigManaged && !providersReady) || !indexReady}
                  >
                    Generate pack
                  </Button>
                </Group>
                {!indexReady && warehouseReady && (
                  <Text size="xs" c="dimmed" ta="right">
                    Generate is locked until <b>Schema index: Ready</b>. {indexInFlight && 'Indexing is running — the button will unlock automatically.'}
                  </Text>
                )}
              </Stack>
            </Card>
          </Stepper.Step>
        </Stepper>

        <Group justify="space-between">
          <Button variant="default" onClick={() => setActive((c) => Math.max(0, c - 1))} disabled={active === 0}>Back</Button>
          {active < stepIds.length - 1 && (
            <Button
              onClick={() => {
                // The models step MUST persist before advancing — without
                // this, a run would use whatever was configured before rather
                // than what the user just chose. Route the footer Next
                // through the same save path the step's own "Save and
                // continue" button uses. (Managed mode drops this step.)
                if (stepIds[active] === 'models') {
                  void llmConfig.save().then((ok) => { if (ok) setActive((c) => c + 1); });
                  return;
                }
                setActive((c) => c + 1);
              }}
              loading={stepIds[active] === 'models' && llmConfig.saving}
              disabled={
                (stepIds[active] === 'providers' && !providersReady) ||
                (stepIds[active] === 'models' && !modelsValid) ||
                (stepIds[active] === 'warehouse' && !warehouseReady)
              }
            >
              Next
            </Button>
          )}
        </Group>
      </Stack>

      <Modal opened={discardOpened} onClose={closeDiscard} title="Discard this draft?" centered>
        <Stack>
          <Text size="sm">
            This deletes the project and any uploaded knowledge sources. This cannot be undone.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={closeDiscard} disabled={discarding}>Cancel</Button>
            <Button color="red" loading={discarding} onClick={handleDiscard}>Discard</Button>
          </Group>
        </Stack>
      </Modal>
    </Shell>
  );
}

function SummaryRow({ label, value, ok }: { label: string; value: string; ok?: boolean }) {
  return (
    <Group justify="space-between">
      <Text size="sm" c="dimmed">{label}</Text>
      <Text size="sm" c={ok === false ? 'red' : undefined}>{value || '—'}</Text>
    </Group>
  );
}

// layerSummary describes a project's per-layer models in one line: the
// default pair, plus how many layers have one of their own. Naming a single
// model would be a half-truth for a mixed pipeline, and listing seventeen
// would not fit a summary row.
function layerSummary(layers: Record<string, { provider_id?: string; model?: string }>): string {
  const keys = Object.keys(layers);
  if (keys.length === 0) return 'Not configured';
  const def = layers['default'];
  const overrides = keys.filter((k) => k !== 'default').length;
  const base = def?.model || 'Not configured';
  return overrides > 0 ? `${base} (+${overrides} per-layer)` : base;
}
