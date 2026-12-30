'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Alert, Button, Card, Group, Loader, SegmentedControl, Select, Stack, Stepper, Text, TextInput, Textarea, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconDatabase, IconLock, IconWand } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { usePermissions } from '@/components/PermissionProvider';
import { EmbeddingEditor, EmbeddingState, emptyEmbeddingState } from '@/components/EmbeddingEditor';
import { WarehouseFormFields, WarehouseFormState, emptyWarehouseFormState, buildDefaults } from '@/components/projects/WarehouseFormFields';
import { LLMFormFields, LLMFormState, emptyLLMFormState, AIPhase } from '@/components/projects/LLMFormFields';
import { api, Domain, Category, ProviderMeta, EmbeddingProviderMeta, LiveModel } from '@/lib/api';
import { packGenApi } from '@/lib/packgen-api';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';

// Mirrors the API's slug regex (^[a-z][a-z0-9-]*$).
const SLUG_RE = /^[a-z][a-z0-9-]*$/;
function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function slugIsValid(slug: string): boolean {
  return SLUG_RE.test(slug);
}

type Mode = 'builtin' | 'generate' | 'files';

export default function NewProjectPage() {
  const router = useRouter();
  // Creating a project needs the Create projects permission. This page-level /me-based gate
  // (advanced RBAC #321) is the downstream check the edge middleware defers to:
  // the middleware can't resolve a custom role's tier, so it lets custom roles
  // through and this gate makes the fine-grained decision (member+ — including a
  // custom role the resolver mapped to the member tier).
  const { can, loading: roleLoading } = usePermissions();
  // Setting the new project up (its data source, its files) goes through the
  // project-edit routes, so the wizard needs both rather than strand someone
  // with a half-made project.
  const mayCreate = can('project.create', 'member') && can('project.edit', 'member');
  const [mode, setMode] = useState<Mode>('builtin');
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);

  // Managed-inference deployments preset AI config server-side, so the AI,
  // Embedding steps of the built-in wizard are skipped. Default
  // false (self-hosted); resolved with the rest of the config before the
  // stepper renders, so the step set is fixed for the whole flow.
  const [aiConfigManaged, setAiConfigManaged] = useState(false);

  // Whether file ingestion is available on this deployment (env flag on AND
  // license entitled), from the shared capability map. The "Upload files" mode
  // is always offered; when unavailable it routes to the feature's upgrade page
  // instead of a flow that dead-ends at the ingestion routes.
  const { enabled: fileIngestionAvailable } = useFeatureEnabled('file-ingestion');

  // Generate-mode state: name + LLM provider/model + the pack the
  // orchestrator will produce. The chosen LLM gets persisted on
  // the draft project so Generate has it ready at synth time.
  const [genPackName, setGenPackName] = useState('');
  const [genPackSlug, setGenPackSlug] = useState('');
  const [genPackSlugTouched, setGenPackSlugTouched] = useState(false);
  const [genPackDescription, setGenPackDescription] = useState('');

  // Data from API (dynamic)
  const [domains, setDomains] = useState<Domain[]>([]);
  const [warehouseProviders, setWarehouseProviders] = useState<ProviderMeta[]>([]);
  const [llmProviders, setLlmProviders] = useState<ProviderMeta[]>([]);
  const [embeddingProviders, setEmbeddingProviders] = useState<EmbeddingProviderMeta[]>([]);
  const [dataLoading, setDataLoading] = useState(true);
  const [dataError, setDataError] = useState<string | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [domain, setDomain] = useState('');
  const [category, setCategory] = useState('');
  const [warehouse, setWarehouse] = useState<WarehouseFormState>(emptyWarehouseFormState);
  const [llm, setLlm] = useState<LLMFormState>(emptyLLMFormState);

  // AI step is split in two phases:
  //   'credentials' — pick provider + fill API key / cloud creds
  //   'model'       — pick model from the live-loaded list
  // Advancing from 'credentials' to 'model' runs the live-list call; if
  // the upstream fails the user still gets the catalog as a fallback
  // and an inline error.
  const [aiPhase, setAiPhase] = useState<AIPhase>('credentials');
  const [aiLoading, setAiLoading] = useState(false);
  const [liveModels, setLiveModels] = useState<LiveModel[] | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  // Embedding provider is mandatory — schema indexing will not start
  // without one. We require it up front instead of letting
  // the user finish creation and then immediately hit a "failed" banner
  // on the project-detail page.
  const [embedding, setEmbedding] = useState<EmbeddingState>(emptyEmbeddingState);

  useEffect(() => {
    Promise.all([
      api.listDomains(),
      api.listWarehouseProviders(),
      api.listLLMProviders(),
      api.listEmbeddingProviders(),
      // Capability probe — a failure means an older API without it, which
      // is definitionally unmanaged, so default to showing the AI steps.
      api.getAppConfig().catch(() => ({ ai_config_managed: false })),
    ])
      .then(([domainsData, whProviders, llmProvs, embProvs, appConfig]) => {
        setDomains(domainsData);
        setWarehouseProviders(whProviders);
        setLlmProviders(llmProvs);
        setEmbeddingProviders(embProvs || []);
        setAiConfigManaged(appConfig.ai_config_managed);
        // Pre-select the first embedding provider (usually OpenAI per
        // the spike winners). The user can change it, but the field
        // starts populated so the common case is one click.
        if ((embProvs || []).length > 0) {
          const openai = embProvs.find((p) => p.id === 'openai');
          const first = openai || embProvs[0];
          const methods = first.auth_methods ?? [];
          setEmbedding({
            provider: first.id,
            authMethod: methods.length === 1 ? methods[0].id : '',
            model: first.models.find((m) => m.id === 'text-embedding-3-large')?.id || first.models[0]?.id || '',
            config: {},
            apiKey: '',
          });
        }

        if (domainsData.length === 1) {
          setDomain(domainsData[0].id);
          if (domainsData[0].categories.length === 1) setCategory(domainsData[0].categories[0].id);
        }
        if (whProviders.length > 0) {
          const first = whProviders[0];
          setWarehouse((prev) => ({
            ...prev,
            provider: first.id,
            config: buildDefaults(first.config_fields),
            authMethod: first.auth_methods?.length === 1 ? first.auth_methods[0].id : '',
          }));
        }
        if (llmProvs.length > 0) {
          const claude = llmProvs.find((p) => p.id === 'claude');
          const first = claude || llmProvs[0];
          const methods = first.auth_methods ?? [];
          setLlm((prev) => ({
            ...prev,
            provider: first.id,
            authMethod: methods.length === 1 ? methods[0].id : '',
            config: buildDefaults(first.config_fields),
          }));
        }
      })
      .catch((e) => setDataError(e.message))
      .finally(() => setDataLoading(false));
  }, []);

  const categories: Category[] = domains.find((d) => d.id === domain)?.categories || [];
  const selectedWarehouse = warehouseProviders.find((p) => p.id === warehouse.provider);
  const selectedLLM = llmProviders.find((p) => p.id === llm.provider);

  const whAuthMethods = selectedWarehouse?.auth_methods || [];
  const selectedAuthMethod = whAuthMethods.find((m) => m.id === warehouse.authMethod);
  const authCredentialField = (selectedAuthMethod?.fields || []).find((f) => f.type === 'credential');
  const authNeedsCredential = authCredentialField?.required ?? false;

  const embProviderMeta = embeddingProviders.find((p) => p.id === embedding.provider);
  const embNeedsKey = embProviderMeta?.config_fields.some(
    (f) => f.type === 'credential' || f.key === 'api_key'
  ) ?? false;

  // Built-in wizard steps, in order. In managed-inference mode the AI,
  // Embedding steps drop out — their config is preset
  // server-side. The set is fixed at load (aiConfigManaged is resolved
  // before the stepper renders), so `active` indexes a stable list.
  const stepIds = aiConfigManaged
    ? ['basics', 'warehouse']
    : ['basics', 'warehouse', 'ai', 'embedding'];

  // Per-step "can advance" predicate, keyed by step id rather than by
  // position so dropping the AI steps can't shift the wrong guard onto a
  // remaining step.
  const canProceedById: Record<string, () => boolean> = {
    basics: () => Boolean(name && domain && category),
    warehouse: () => Boolean(warehouse.provider && warehouse.config['dataset'] && (whAuthMethods.length === 0 || warehouse.authMethod) && (!authNeedsCredential || warehouse.credential)),
    // AI step: must be in the "model" phase (models loaded) and have a
    // model selected. The credentials phase uses its own "Load models"
    // button instead of Next.
    ai: () => Boolean(aiPhase === 'model' && llm.provider && llm.config['model']),
    // Embedding step: mandatory — schema indexing won't start without
    // a provider + model. API key required when the provider asks for
    // one (OpenAI, Voyage, etc); cloud-creds providers (Bedrock,
    // Vertex) skip that check.
    embedding: () => Boolean(embedding.provider) && Boolean(embedding.model) && (!embNeedsKey || Boolean(embedding.apiKey)),
  };

  // Monotonic request id so a stale response from an in-flight fetch
  // (e.g. user clicked Load models twice, or switched provider mid-
  // flight) doesn't overwrite newer state.
  const loadReqIdRef = useRef(0);

  const loadLiveModels = async () => {
    if (!llm.provider) return;
    const reqId = ++loadReqIdRef.current;
    const provider = llm.provider;
    setAiLoading(true);
    setLiveError(null);
    try {
      // Build the config map the backend expects: every form-state
      // field plus auth_method + credentials_json (every provider
      // factory reads the credential from cfg["credentials_json"] now;
      // api_key as a top-level key was removed during the auth-method
      // refactor — the live-list call must mirror what the agent
      // sends at indexing time).
      const config: Record<string, string> = { ...llm.config };
      if (llm.authMethod) config['auth_method'] = llm.authMethod;
      if (llm.apiKey) config['credentials_json'] = llm.apiKey;
      const resp = await api.listLiveLLMModels(provider, config);
      if (reqId !== loadReqIdRef.current) return; // superseded
      setLiveModels(resp.models);
      if (resp.live_error) setLiveError(resp.live_error);
      setAiPhase('model');
    } catch (e: unknown) {
      if (reqId !== loadReqIdRef.current) return; // superseded
      setLiveError((e as Error).message);
      // Still advance to phase 2 — user can type a model manually.
      setAiPhase('model');
    } finally {
      if (reqId === loadReqIdRef.current) setAiLoading(false);
    }
  };

  const handleCreate = async () => {
    setLoading(true);
    try {
      const project = await api.createProject({
        name, description, domain, category,
        warehouse: {
          provider: warehouse.provider,
          project_id: warehouse.config['project_id'] || '',
          datasets: (warehouse.config['dataset'] || '').split(',').map((d) => d.trim()).filter(Boolean),
          location: warehouse.config['location'] || '',
          filter_field: warehouse.filterField,
          filter_value: warehouse.filterValue,
          config: {
            ...Object.fromEntries(
              Object.entries(warehouse.config).filter(([k]) => k !== 'project_id' && k !== 'location' && k !== 'dataset')
            ),
            ...(warehouse.authMethod ? { auth_method: warehouse.authMethod } : {}),
          },
        },
        // In managed mode the server presets every layer + embedding from
        // the gateway config and ignores anything sent here, so omit them
        // entirely — the wizard never collected them.
        ...(aiConfigManaged ? {} : {
        llm: {
          provider: llm.provider,
          model: llm.config['model'] || '',
          config: {
            ...Object.fromEntries(
              Object.entries(llm.config).filter(([k]) => k !== 'model' && k !== 'api_key')
            ),
            ...(llm.authMethod ? { auth_method: llm.authMethod } : {}),
          },
        },
        embedding: {
          provider: embedding.provider,
          model: embedding.model,
          // Persist every form-state config field (project_id, location,
          // region, …) plus auth_method when picked. Required for
          // Vertex (project_id + location), Bedrock (region), and any
          // provider whose factory reads non-credential settings from
          // ProviderConfig. Drop "model" because it lives in the
          // top-level Model field, not Config.
          config: {
            ...Object.fromEntries(Object.entries(embedding.config).filter(([k]) => k !== 'model')),
            ...(embedding.authMethod ? { auth_method: embedding.authMethod } : {}),
          },
        },
        }),
      });
      // Save secrets in parallel — sequential awaits left a ~1s race
      // window between project creation (which sets
      // schema_index_status=pending_indexing) and the schema-index
      // worker's next poll. The worker would claim the project before
      // embedding-credentials was stored and fail with "API key is
      // required". Promise.all compresses the window to a single
      // round-trip (~250ms) which is shorter than the worker's poll
      // interval, so in practice the race no longer fires.
      if (project.id) {
        const writes: Promise<unknown>[] = [];
        if (warehouse.credential) writes.push(api.setSecret(project.id, 'warehouse-credentials', warehouse.credential));
        // AI credentials are never written in managed mode — the gateway
        // key rides the deployment env fallback, and the server refuses
        // per-project AI credential writes anyway.
        if (!aiConfigManaged) {
          if (llm.apiKey) writes.push(api.setSecret(project.id, 'llm-credentials', llm.apiKey));
          // Embedding credentials — required by the worker pre-flight if
          // the provider exposes a credential field. Safe to save
          // conditionally on user input (empty → skip, preserves an
          // existing stored key on re-creates).
          if (embedding.apiKey) writes.push(api.setSecret(project.id, 'embedding-credentials', embedding.apiKey));
        }
        await Promise.all(writes);
      }

      notifications.show({ title: 'Project created', message: project.name, color: 'green' });
      router.push(`/projects/${project.id}`);
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setLoading(false);
    }
  };

  // Create a pack-generation draft, then continue to the generate wizard.
  // Shared by "Generate one for me" (connect a warehouse there) and "Upload
  // files" (source='files' seeds the wizard's data-source step to file upload).
  const handleCreateDraft = async (source?: 'files') => {
    if (!name || !genPackName || !genPackSlug) return;
    setLoading(true);
    try {
      const draft = (await packGenApi.createDraft({
        name,
        description,
        llm: { provider: '', model: '' },
        pack_name: genPackName,
        pack_slug: genPackSlug,
        pack_description: genPackDescription,
      })) as { id: string };
      notifications.show({ title: 'Draft created', message: 'Continue to the wizard', color: 'green' });
      router.push(`/projects/${draft.id}/generate${source === 'files' ? '?source=files' : ''}`);
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setLoading(false);
    }
  };

  if (roleLoading) {
    return <Shell><Group><Loader size="sm" /><Text size="sm" c="dimmed">Loading…</Text></Group></Shell>;
  }
  if (!mayCreate) {
    return (
      <Shell>
        <Alert color="red" icon={<IconLock size={16} />} title="Access denied">
          Creating a project needs the Create projects and Edit projects permissions.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell>
      <Stack gap="lg" maw={700}>
        <Title order={2}>New Project</Title>

        {dataError && (
          <Alert icon={<IconAlertCircle size={16} />} title="Cannot load configuration" color="red">{dataError}</Alert>
        )}

        {dataLoading && (
          <Group><Loader size="sm" /><Text size="sm" c="dimmed">Loading configuration...</Text></Group>
        )}

        {!dataLoading && !dataError && (
          <SegmentedControl
            value={mode}
            onChange={(v) => setMode(v as Mode)}
            data={[
              { value: 'builtin', label: 'Use a built-in pack' },
              { value: 'generate', label: 'Generate one for me' },
              { value: 'files', label: 'Upload files' },
            ]}
            fullWidth
          />
        )}

        {!dataLoading && !dataError && mode === 'generate' && (
          <Card withBorder p="lg">
            <Stack>
              <Group gap={6}>
                <IconWand size={18} />
                <Title order={4}>Generate a playbook</Title>
              </Group>
              <Text size="sm" c="dimmed">
                We&apos;ll create a draft project, then walk you through uploading knowledge sources and connecting your warehouse. The agent reads everything and synthesises the full pack — categories, profile, analysis areas, and prompts — for you.
              </Text>
              <TextInput label="Project Name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="My Domain Discovery" />
              <Textarea label="Project Description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" />
              <TextInput label="Pack Name" required value={genPackName}
                onChange={(e) => {
                  const v = e.target.value;
                  setGenPackName(v);
                  if (!genPackSlugTouched) setGenPackSlug(slugify(v));
                }}
                placeholder="Acme Marketplace" />
              <TextInput label="Pack Slug" required value={genPackSlug}
                onChange={(e) => { setGenPackSlug(e.target.value); setGenPackSlugTouched(true); }}
                description="Lowercase, hyphen-separated. Used as the pack&apos;s identifier."
                placeholder="acme-marketplace" />
              <Textarea label="Description (optional)" value={genPackDescription}
                onChange={(e) => setGenPackDescription(e.target.value)}
                placeholder="One or two sentences about the business — anything you want the LLM to weight heavily." />
              <Text size="xs" c="dimmed">
                You&apos;ll pick the LLM provider, knowledge sources, and warehouse in the next step.
              </Text>
              <Group justify="flex-end">
                <Button
                  onClick={() => handleCreateDraft()}
                  loading={loading}
                  disabled={!name || !genPackName || !slugIsValid(genPackSlug)}
                >
                  Create draft and continue
                </Button>
              </Group>
            </Stack>
          </Card>
        )}

        {!dataLoading && !dataError && mode === 'files' && !fileIngestionAvailable && (
          <Card withBorder p="lg">
            <Stack>
              <Group gap={6}>
                <IconDatabase size={18} />
                <Title order={4}>Upload files</Title>
              </Group>
              <Text size="sm" c="dimmed">
                File Ingestion — upload spreadsheets and let an agent build the warehouse — isn&apos;t
                available on this plan.
              </Text>
              <Group justify="flex-end">
                <Button component={Link} href="/features/file-ingestion" variant="light">
                  Learn more
                </Button>
              </Group>
            </Stack>
          </Card>
        )}

        {!dataLoading && !dataError && mode === 'files' && fileIngestionAvailable && (
          <Card withBorder p="lg">
            <Stack>
              <Group gap={6}>
                <IconDatabase size={18} />
                <Title order={4}>Upload files</Title>
              </Group>
              <Text size="sm" c="dimmed">
                Give us spreadsheets (xlsx, csv) and optional context documents — DecisionBox designs a
                warehouse, loads and reconciles your data, indexes it, and synthesises a playbook. You&apos;ll
                upload the files in the next step.
              </Text>
              <TextInput label="Project Name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="My Data Project" />
              <Textarea label="Project Description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" />
              <TextInput label="Pack Name" required value={genPackName}
                onChange={(e) => {
                  const v = e.target.value;
                  setGenPackName(v);
                  if (!genPackSlugTouched) setGenPackSlug(slugify(v));
                }}
                placeholder="Acme Marketplace" />
              <TextInput label="Pack Slug" required value={genPackSlug}
                onChange={(e) => { setGenPackSlug(e.target.value); setGenPackSlugTouched(true); }}
                description="Lowercase, hyphen-separated. Used as the pack&apos;s identifier."
                placeholder="acme-marketplace" />
              <Textarea label="Description (optional)" value={genPackDescription}
                onChange={(e) => setGenPackDescription(e.target.value)}
                placeholder="One or two sentences about the business — anything you want the LLM to weight heavily." />
              <Text size="xs" c="dimmed">
                You&apos;ll pick the LLM provider next, then upload your files.
              </Text>
              <Group justify="flex-end">
                <Button
                  onClick={() => handleCreateDraft('files')}
                  loading={loading}
                  disabled={!name || !genPackName || !slugIsValid(genPackSlug)}
                >
                  Create draft and continue
                </Button>
              </Group>
            </Stack>
          </Card>
        )}

        {!dataLoading && !dataError && mode === 'builtin' && (
          <>
            <Stepper active={active} onStepClick={setActive}>
              <Stepper.Step label="Basics" description="Name and domain">
                <Card withBorder p="lg" mt="md">
                  <Stack>
                    <TextInput label="Project Name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="My Game Analytics" />
                    <Textarea label="Description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional description" />
                    <Select label="Domain" required placeholder="Select a domain"
                      data={domains.map((d) => ({ value: d.id, label: d.id.charAt(0).toUpperCase() + d.id.slice(1) }))}
                      value={domain} onChange={(v) => { setDomain(v || ''); setCategory(''); }} />
                    {domain && categories.length > 0 && (
                      <Select label="Category" required placeholder="Select a category"
                        data={categories.map((c) => ({ value: c.id, label: c.name }))}
                        value={category} onChange={(v) => setCategory(v || '')} />
                    )}
                  </Stack>
                </Card>
              </Stepper.Step>

              <Stepper.Step label="Warehouse" description="Data source">
                <Card withBorder p="lg" mt="md">
                  <WarehouseFormFields
                    providers={warehouseProviders}
                    value={warehouse}
                    onChange={setWarehouse}
                  />
                  <Text size="xs" c="dimmed" mt="md">
                    This is the project&apos;s primary data source. You can connect additional SQL
                    warehouses after creation from <strong>Data Sources</strong> — the agent then
                    routes each question to the right one.
                  </Text>
                </Card>
              </Stepper.Step>

              {/* AI / Embedding steps are hidden in managed-inference
                  mode — their config is preset server-side. Mantine's Stepper
                  filters out these `false` children, so the remaining step
                  indices collapse cleanly. */}
              {!aiConfigManaged && (
              <Stepper.Step label="AI" description="Provider + model">
                <Card withBorder p="lg" mt="md">
                  <LLMFormFields
                    providers={llmProviders}
                    value={llm}
                    onChange={setLlm}
                    phase={aiPhase}
                    onPhaseChange={(next) => {
                      setAiPhase(next);
                      if (next === 'credentials') {
                        setLiveModels(null);
                        setLiveError(null);
                      }
                    }}
                    liveModels={liveModels}
                    liveError={liveError}
                    loading={aiLoading}
                    onLoadModels={loadLiveModels}
                  />
                </Card>
              </Stepper.Step>
              )}

              {!aiConfigManaged && (
              <Stepper.Step label="Embedding" description="Vector model">
                <Card withBorder p="lg" mt="md">
                  <Stack>
                    <Text size="sm" c="dimmed">
                      Used to embed schema blurbs (for retrieval during discovery) and discovered insights (for semantic search). Schema indexing will not start until this is configured. Default recommendation from the spike against a real 2K-table ERP: OpenAI <code>text-embedding-3-large</code>.
                    </Text>
                    <EmbeddingEditor
                      providers={embeddingProviders}
                      value={embedding}
                      onChange={setEmbedding}
                      required
                    />
                  </Stack>
                </Card>
              </Stepper.Step>
              )}

              <Stepper.Completed>
                <Card withBorder p="lg" mt="md">
                  <Stack>
                    <Title order={4}>Ready to create</Title>
                    <Text><strong>Name:</strong> {name}</Text>
                    <Text><strong>Domain:</strong> {domain} / {category}</Text>
                    <Text><strong>Warehouse:</strong> {selectedWarehouse?.name} / {warehouse.config['dataset']}</Text>
                    {aiConfigManaged ? (
                      <Text c="dimmed"><strong>AI:</strong> managed by DecisionBox (every layer and the embedding model are preset)</Text>
                    ) : (
                      <>
                        <Text><strong>LLM:</strong> {selectedLLM?.name} / {llm.config['model']}</Text>
                        <Text>
                          <strong>Embedding:</strong>{' '}
                          {embProviderMeta?.name || embedding.provider} / {embedding.model}
                        </Text>
                        <Text c="dimmed" size="sm">
                          This model is used for every layer — exploration,
                          analysis, validation, Ask, table descriptions and the
                          rest. Give any layer its own model afterwards in
                          Settings &rarr; Models.
                        </Text>
                      </>
                    )}
                    <Button onClick={handleCreate} loading={loading} fullWidth mt="md">Create Project</Button>
                  </Stack>
                </Card>
              </Stepper.Completed>
            </Stepper>

            <Group justify="flex-end">
              {active > 0 && <Button variant="default" onClick={() => setActive((c) => c - 1)}>Back</Button>}
              {active < stepIds.length && <Button onClick={() => setActive((c) => c + 1)} disabled={!canProceedById[stepIds[active]]?.()}>Next</Button>}
            </Group>
          </>
        )}
      </Stack>
    </Shell>
  );
}
