'use client';

// ENTERPRISE OVERLAY of the community WarehouseConfigPanel.
//
// Adds multi-warehouse awareness: once a project is managed through the
// data-source flow (warehouses[] materialised — see isManaged), the
// community single-warehouse form would edit the legacy `warehouse`
// field, which the community API now REJECTS ("use warehouse
// management"). So for a managed project this panel renders a read-only
// summary + a link to the Data Sources screen instead of the form.
//
// For an unmanaged (single / legacy) project it behaves exactly like
// the community panel — the new-project wizard, the pack-gen wizard's
// warehouse step, and the settings "Data Warehouse" tab all keep
// working unchanged. TestConnectionButton / TestConnectionTarget are
// re-exported so overlay callers (the Data Sources screen) resolve them
// from this module.
//
// Because this file REPLACES the community one, anything the community
// panel carries has to be carried here too or it ships dark on every
// enterprise and cloud deployment — which is what happened to the
// indexing history and the schema editor's entry point for five
// releases. ui/overlaydrift is the guard that now fails CI on that.

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Alert, Anchor, Badge, Button, Divider, Group, Loader, Stack, Text, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconCheck, IconDatabase, IconPencil, IconPlugConnected, IconShieldCheck, IconX } from '@tabler/icons-react';
import {
  api, Project, ProviderMeta, resolvePrimaryDatasourceId, SecretEntryResponse, TestConnectionResult,
} from '@/lib/api';
import {
  isManaged, effectiveWarehouses, primaryWarehouseId, normId, MultiWarehouseProject,
} from '@/lib/warehouses-api';
import {
  WarehouseFormFields,
  WarehouseFormState,
  emptyWarehouseFormState,
  buildDefaults,
} from './WarehouseFormFields';
import SchemaIndexHistory from './SchemaIndexHistory';

type Variant = 'page' | 'wizard';

export interface WarehouseConfigPanelProps {
  projectId: string;
  variant: Variant;
  // Fired after a successful save. The wizard uses this to advance to the
  // next step; the settings page can leave it undefined.
  onSaved?: (project: Project) => void;
  // The business view's new-project setup picks the source in a list of its
  // own: the form then offers only that one, starting from its defaults.
  provider?: string;
  // Fired as the form changes, so a host can follow what is typed (the
  // setup's script uses the database name).
  onFormChange?: (form: WarehouseFormState) => void;
  // The sign-in to start the chosen source on: the setup makes Snowflake's
  // key pair itself, so its form starts on "Key Pair".
  authMethod?: string;
}

function PanelSection({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      padding: '20px',
      maxWidth: 640,
    }}>
      <Stack gap="md">{children}</Stack>
    </div>
  );
}

// WarehouseConfigPanel manages the load + save lifecycle for a project's
// warehouse configuration. Form rendering is delegated to
// `WarehouseFormFields` so this panel and the new-project wizard share a
// single source of truth for field layout, defaults, and auth-method
// rendering. Used by:
//   - settings/page.tsx          (variant="page")
//   - pack-gen wizard            (variant="wizard")
export default function WarehouseConfigPanel({ projectId, variant, onSaved, provider, onFormChange, authMethod }: WarehouseConfigPanelProps) {
  const [project, setProject] = useState<Project | null>(null);
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [form, setForm] = useState<WarehouseFormState>(emptyWarehouseFormState);
  const [secretsList, setSecretsList] = useState<SecretEntryResponse[]>([]);

  const loadOnce = useRef(false);
  useEffect(() => {
    if (loadOnce.current) return;
    loadOnce.current = true;
    Promise.all([api.getProject(projectId), api.listWarehouseProviders()])
      .then(([proj, whProvs]) => {
        setProject(proj);
        setProviders(whProvs);
        setForm(projectToFormState(proj, whProvs));
        api.listSecrets(projectId).then((s) => setSecretsList(s || [])).catch(() => {});
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [projectId]);

  // A source chosen by the host: the form shows it alone, from its defaults
  // unless the project already uses it.
  const shownProviders = useMemo(
    () => (provider ? providers.filter((p) => p.id === provider) : providers),
    [providers, provider],
  );
  useEffect(() => {
    if (!provider || form.provider === provider) return;
    const prov = providers.find((p) => p.id === provider);
    if (!prov) return;
    setForm((prev) => ({
      ...prev,
      provider,
      config: buildDefaults(prov.config_fields),
      authMethod: authMethod && prov.auth_methods?.some((m) => m.id === authMethod)
        ? authMethod
        : prov.auth_methods?.length === 1 ? prov.auth_methods[0].id : '',
      credential: '',
    }));
  }, [provider, providers, form.provider, authMethod]);
  useEffect(() => {
    onFormChange?.(form);
  }, [form, onFormChange]);

  const datasetsList = useMemo(
    () => (form.config['dataset'] || '').split(',').map((d) => d.trim()).filter(Boolean),
    [form.config],
  );

  const selected = providers.find((p) => p.id === form.provider);
  const authMethods = selected?.auth_methods || [];
  const selectedAuth = authMethods.find((m) => m.id === form.authMethod);
  const credField = selectedAuth?.fields?.find((f) => f.type === 'credential');
  const hasSavedCredential = secretsList.some((s) => s.key === 'warehouse-credentials');

  const isValid = Boolean(
    form.provider &&
    datasetsList.length > 0 &&
    (authMethods.length === 0 || form.authMethod) &&
    (!credField?.required || form.credential || hasSavedCredential),
  );

  const handleSave = async () => {
    if (!project) return;
    setSaving(true);
    try {
      const saved = await api.updateProject(projectId, {
        warehouse: {
          provider: form.provider,
          project_id: form.config['project_id'] || '',
          datasets: datasetsList,
          location: form.config['location'] || '',
          filter_field: form.filterField,
          filter_value: form.filterValue,
          config: {
            ...Object.fromEntries(
              Object.entries(form.config).filter(([k]) => k !== 'project_id' && k !== 'location' && k !== 'dataset'),
            ),
            ...(form.authMethod ? { auth_method: form.authMethod } : {}),
          },
        },
      });
      if (form.credential) {
        await api.setSecret(projectId, 'warehouse-credentials', form.credential);
        setForm((prev) => ({ ...prev, credential: '' }));
        const updated = await api.listSecrets(projectId);
        setSecretsList(updated || []);
      }
      notifications.show({ title: 'Saved', message: 'Warehouse configuration updated', color: 'green' });
      setProject(saved);
      onSaved?.(saved);
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <Loader />;
  if (error) return <Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert>;
  if (!project) return <Text>Project not found</Text>;

  // Managed (multi-warehouse) project: the community warehouse form
  // would edit the rejected legacy field. Point the user at the Data
  // Sources screen instead of showing an edit form that can't save.
  if (isManaged(project as MultiWarehouseProject)) {
    return <ManagedWarehouseNotice project={project as MultiWarehouseProject} projectId={projectId} providers={providers} variant={variant} />;
  }

  const header = variant === 'page' ? (
    <Stack gap={2} mb="sm">
      <Title order={4}>Data Warehouse</Title>
      <Text size="xs" c="dimmed">Connection details the agent uses to read schemas and run queries.</Text>
    </Stack>
  ) : null;

  return (
    <PanelSection>
      {header}

      {hasSavedCredential && credField && (
        <div style={{ borderRadius: 'var(--db-radius)', background: 'var(--db-bg-muted)', padding: 8 }}>
          <Group gap="xs">
            <IconShieldCheck size={14} color="var(--db-green-text)" />
            <Text size="xs" fw={500}>{credField.label} saved</Text>
            <Text size="xs" c="dimmed" style={{ fontFamily: 'monospace' }}>
              {secretsList.find((s) => s.key === 'warehouse-credentials')?.masked}
            </Text>
          </Group>
        </div>
      )}

      <WarehouseFormFields
        providers={shownProviders}
        value={form}
        onChange={setForm}
        hasSavedCredential={hasSavedCredential}
      />

      <TestConnectionButton projectId={projectId} target="warehouse" />

      {/* Once a project has a warehouse, additional SQL data sources are
          added through the dedicated Data Sources screen (gated on the
          per-deployment data-source cap). */}
      {variant === 'page' && (
        <Text size="xs" c="dimmed">
          Need more than one data source?{' '}
          <Anchor component={Link} href={`/projects/${projectId}/data-sources`} size="xs">
            Manage data sources
          </Anchor>
        </Text>
      )}

      <Group justify="flex-end" mt="sm">
        <Button onClick={handleSave} loading={saving} disabled={!isValid}>
          {variant === 'wizard' ? 'Save and continue' : 'Save warehouse'}
        </Button>
      </Group>

      {variant === 'page' && (
        <IndexingSection
          projectId={projectId}
          datasourceId={resolvePrimaryDatasourceId(project)}
          datasourceName={project.warehouse.provider || 'this data source'}
        />
      )}
    </PanelSection>
  );
}

// IndexingSection is the community panel's index-run block: current status +
// durable history for the datasource this panel acts on, and the understated
// link to the advanced schema editor. Factored out of the render body because
// both branches of this overlay need it — the single-warehouse form and the
// managed-project summary — and the two must not drift from each other.
//
// `datasourceId` mirrors the backend's primary resolution, so the filter
// matches the id the agent stamped the runs under and never surfaces another
// datasource's run. Settings page only: the creation wizard has no index to
// report yet, and the schema editor has nothing to edit.
function IndexingSection({ projectId, datasourceId, datasourceName }: {
  projectId: string;
  datasourceId: string;
  datasourceName: string;
}) {
  return (
    <>
      <Divider my="xs" />
      <SchemaIndexHistory
        projectId={projectId}
        datasourceId={datasourceId}
        datasourceName={datasourceName}
      />
      {/* Advanced: hand-edit the indexed schema (blurbs, columns, tables).
          Deliberately understated — a power-user tool, not a primary flow. */}
      <Anchor component={Link} href={`/projects/${projectId}/settings/schema-editor`} size="xs" c="dimmed">
        <Group gap={4} wrap="nowrap">
          <IconPencil size={12} />
          Advanced: edit indexed schema
        </Group>
      </Anchor>
    </>
  );
}

// ManagedWarehouseNotice replaces the single-warehouse form for a
// project that has multiple data sources, summarising them read-only
// and linking to the management screen.
//
// It carries the indexing block as well. The schema editor and the live
// index status are both primary-scoped — the editor resolves the primary
// itself — so this reports the primary's runs, not one section per data
// source. A secondary's own history is reached from the Data Sources
// screen, which is where a secondary is managed.
function ManagedWarehouseNotice({ project, projectId, providers, variant }: {
  project: MultiWarehouseProject;
  projectId: string;
  providers: ProviderMeta[];
  variant: Variant;
}) {
  const warehouses = effectiveWarehouses(project);
  // isManaged guarantees a materialised warehouses[], where this agrees with
  // the backend's resolvePrimaryDatasourceId — so one id serves both the
  // Primary badge below and the index-run filter.
  const primaryId = primaryWarehouseId(project);
  const primary = warehouses.find((wh) => normId(wh.id) === primaryId);
  return (
    <PanelSection>
      {variant === 'page' && (
        <Stack gap={2} mb="sm">
          <Title order={4}>Data Sources</Title>
          <Text size="xs" c="dimmed">This project reads from multiple SQL warehouses.</Text>
        </Stack>
      )}
      <Stack gap="xs">
        {warehouses.map((wh) => (
          <Group key={wh.id} gap={8}>
            <IconDatabase size={16} />
            <Text size="sm" fw={500}>{wh.label?.trim() || wh.provider || wh.id}</Text>
            {normId(wh.id) === primaryId && <Badge color="blue" variant="light" size="sm">Primary</Badge>}
            <Text size="xs" c="dimmed">
              {providers.find((p) => p.id === wh.provider)?.name || wh.provider} · {(wh.datasets || []).join(', ')}
            </Text>
          </Group>
        ))}
      </Stack>
      <Button component={Link} href={`/projects/${projectId}/data-sources`} variant="light" leftSection={<IconDatabase size={16} />} style={{ alignSelf: 'flex-start' }}>
        Manage data sources
      </Button>

      {variant === 'page' && (
        <IndexingSection
          projectId={projectId}
          datasourceId={primaryId}
          datasourceName={primary?.label?.trim() || primary?.provider || 'the primary data source'}
        />
      )}
    </PanelSection>
  );
}

function projectToFormState(proj: Project, providers: ProviderMeta[]): WarehouseFormState {
  const provMeta = providers.find((p) => p.id === proj.warehouse.provider);
  const fieldDefaults = provMeta ? buildDefaults(provMeta.config_fields) : {};
  const datasetsJoined = (proj.warehouse.datasets || []).join(', ');
  const cfg: Record<string, string> = {
    ...fieldDefaults,
    project_id: proj.warehouse.project_id || '',
    location: proj.warehouse.location || '',
    ...(proj.warehouse.config || {}),
    ...(datasetsJoined ? { dataset: datasetsJoined } : {}),
  };
  // auth_method lives inside warehouse.config but the form-fields treat
  // it as a top-level field — peel it off so the form state is shaped
  // correctly.
  const authMethod = cfg['auth_method'] || '';
  delete cfg['auth_method'];
  return {
    provider: proj.warehouse.provider || '',
    config: cfg,
    authMethod,
    credential: '',
    filterField: proj.warehouse.filter_field || '',
    filterValue: proj.warehouse.filter_value || '',
  };
}

// DEFAULT_LAYER_KEY is the reserved layer_models row every layer inherits.
// GET /api/v1/llm/layers reports it as default_layer_key; it is a constant
// here so the test button can tell "the default" from a real layer without
// waiting on that fetch.
const DEFAULT_LAYER_KEY = 'default';

export type TestConnectionTarget = 'warehouse' | 'llm' | 'embedding' | 'blurb-llm';

export interface TestConnectionButtonProps {
  projectId: string;
  target: TestConnectionTarget;
  /**
   * For target="llm": the LLM layer whose provider entry and model to test
   * (per-layer models, #407). Omitted — or set to the reserved default — tests
   * the project's default layer, which is what this button has always done
   * and what every shipped agent image understands.
   */
  layer?: string;
  /** Overrides the button copy; the per-layer rows name their own layer. */
  label?: string;
}

export function TestConnectionButton({ projectId, target, layer, label: labelOverride }: TestConnectionButtonProps) {
  const [status, setStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const labels: Record<TestConnectionTarget, string> = {
    warehouse: 'Test Warehouse Connection',
    llm: 'Test LLM Connection',
    embedding: 'Test Embedding Connection',
    'blurb-llm': 'Test Blurb LLM Connection',
  };
  const label = labelOverride || labels[target];

  const handleTest = async () => {
    setStatus('testing');
    setErrorMsg('');
    try {
      const result: TestConnectionResult = await (
        target === 'warehouse' ? api.testWarehouse(projectId) :
        target === 'llm' ? (
          // The default layer goes through the original route with no query
          // parameter, so an older agent image never sees an unknown flag.
          layer && layer !== DEFAULT_LAYER_KEY
            ? api.testLLMLayer(projectId, layer)
            : api.testLLM(projectId)
        ) :
        target === 'embedding' ? api.testEmbedding(projectId) :
        api.testBlurbLLM(projectId)
      );
      if (result.success) {
        setStatus('success');
        notifications.show({ title: 'Connection successful', message: `${result.provider} is reachable`, color: 'green' });
      } else {
        setStatus('error');
        setErrorMsg(result.error || 'Unknown error');
      }
    } catch (e: unknown) {
      setStatus('error');
      setErrorMsg((e as Error).message);
    }
  };

  return (
    <div style={{ marginTop: 4 }}>
      <Group gap="sm" align="center">
        <Button variant="default" size="xs" onClick={handleTest} disabled={status === 'testing'}
          leftSection={status === 'testing' ? <Loader size={14} /> : <IconPlugConnected size={14} />}>
          {status === 'testing' ? 'Testing...' : label}
        </Button>
        {status === 'success' && <IconCheck size={16} color="var(--db-green-text)" />}
        {status === 'error' && <IconX size={16} color="var(--db-red-text)" />}
      </Group>
      {status === 'error' && errorMsg && (
        <Text size="xs" c="red" mt={6} style={{ maxWidth: 560, wordBreak: 'break-word' }}>{errorMsg}</Text>
      )}
    </div>
  );
}
