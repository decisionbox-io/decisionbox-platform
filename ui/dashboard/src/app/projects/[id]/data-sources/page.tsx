'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  ActionIcon, Alert, Badge, Button, Group, Loader, Menu, Modal, Stack, Switch, Text, TextInput, Textarea, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconCheck, IconDatabase, IconDotsVertical, IconEdit, IconPlugConnected, IconPlus, IconShieldCheck, IconStar, IconStarFilled, IconTrash, IconWand, IconX,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { usePermissions } from '@/components/PermissionProvider';
import FileIngestionPanel from '@/components/projects/FileIngestionPanel';
import {
  WarehouseFormFields, WarehouseFormState, emptyWarehouseFormState, buildDefaults,
} from '@/components/projects/WarehouseFormFields';
import CorrelationSummary from '@/components/projects/CorrelationSummary';
import DataSourceAuthorization from '@/components/projects/DataSourceAuthorization';
import DataSourceConnectionField from '@/components/projects/DataSourceConnectionField';
import WarehousePackGenModal from '@/components/projects/WarehousePackGenModal';
import { api, ProviderMeta } from '@/lib/api';
import { ingestionApi } from '@/lib/ingestion-api';
import {
  warehousesApi, Warehouse, WarehouseInput, WarehouseListResponse, MultiWarehouseProject,
  normId, requiresDataset,
} from '@/lib/warehouses-api';
import { CREDENTIAL_REF, FLOW_AUTHORIZATION_CODE, signsInWith } from '@/lib/datasource-oauth-api';
import {
  packGenApi, PackGenProjectFields, WarehousePackGenState,
  WAREHOUSE_PACK_GEN_PENDING, WAREHOUSE_PACK_GEN_GENERATING,
  WAREHOUSE_PACK_GEN_DONE, WAREHOUSE_PACK_GEN_ACCEPTED,
} from '@/lib/packgen-api';

// DataSourcesPage is the project's single "where does my data come from" view,
// rendered by project type:
//   - file-upload projects (an ingestion session exists) → the Files panel,
//     where the user manages uploads and rebuilds the managed warehouse. File-
//     upload deployments may not carry the multi_warehouse feature, so this
//     branch must short-circuit BEFORE the warehouses endpoint is called.
//   - warehouse projects → the enterprise multi-warehouse management screen —
//     the in-product "add a new database" flow. It lists a project's
//     warehouses, and adds / edits / removes / re-homes the primary through
//     the gated /api/data-sources endpoints. Adding is subject to the
//     per-deployment data-source cap; the server returns 402 with a message
//     the modal surfaces inline.
export default function DataSourcesPage() {
  const { id } = useParams<{ id: string }>();
  // Curating a join key changes what the agent is told about a correlation, so
  // it sits at the same tier as editing the data source it is about — which is
  // strictly the more powerful of the two. A viewer still reads the report.
  // Editing data sources and their correlations is project.edit, the gate
  // their routes use.
  const { can } = usePermissions();
  const mayEditProject = can('project.edit', 'member');
  // A file-upload project (an ingestion session exists) manages its data under
  // the Files panel, not the multi-warehouse editor. null = not yet resolved.
  const [isFileProject, setIsFileProject] = useState<boolean | null>(null);
  // projectName is only for the breadcrumb; the warehouses + primary +
  // credential presence come from the data-sources endpoint (which
  // resolves credential presence server-side, so this page needs no
  // access to the admin-only secret-list route).
  const [projectName, setProjectName] = useState<string | null>(null);
  const [data, setData] = useState<WarehouseListResponse | null>(null);
  // Bumped on every write. A mutation usually leaves the datasource ids
  // untouched while changing what the server would now say about them — an
  // edit marks the schema index stale — so anything derived from the server
  // has to be keyed on the write, not on the id.
  const [revision, setRevision] = useState(0);
  // Pack-gen-aware project view — carries warehouse_packgen (per-datasource
  // pack sub-states) + project.state/domain, which the community
  // GET /api/v1/projects/{id} drops. Used to render each card's pack status.
  const [pgProject, setPgProject] = useState<(MultiWarehouseProject & PackGenProjectFields) | null>(null);
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Editor modal — add or edit a single warehouse.
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null); // null = add
  // Per-datasource pack-gen modal — the id of the warehouse it targets.
  const [packModalWhid, setPackModalWhid] = useState<string | null>(null);

  const loadOnce = useRef(false);
  const reload = useCallback(async () => {
    const [proj, list] = await Promise.all([
      packGenApi.getProject<MultiWarehouseProject & PackGenProjectFields>(id),
      warehousesApi.list(id),
    ]);
    setProjectName(proj.name);
    setPgProject(proj);
    setData(list);
  }, [id]);

  useEffect(() => {
    if (loadOnce.current) return;
    loadOnce.current = true;
    (async () => {
      try {
        // Probe the ingestion session first and short-circuit for file-upload
        // projects — their deployment may lack the multi_warehouse feature, so
        // we must not touch the warehouses endpoint (it would 402/404).
        const session = await ingestionApi.get(id).catch(() => null);
        if (session) {
          setIsFileProject(true);
          const proj = await api.getProject(id).catch(() => null);
          setProjectName(proj?.name ?? null);
          return;
        }
        setIsFileProject(false);
        await Promise.all([reload(), api.listWarehouseProviders().then(setProviders)]);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    })();
  }, [id, reload]);

  // Every mutation returns the canonical view (warehouses + primary +
  // credentialed ids), so fold it straight in — no refetch needed.
  const applyResult = (res: WarehouseListResponse) => {
    setData(res);
    setRevision((n) => n + 1);
  };

  const warehouses = data?.warehouses ?? [];
  const primaryId = data?.primary_warehouse_id ?? '';
  const credentialed = data?.credentialed_warehouse_ids ?? [];
  const hasSaved = (whId: string) => credentialed.includes(normId(whId));

  const handleSetPrimary = async (whId: string) => {
    setBusyId(whId);
    try {
      applyResult(await warehousesApi.setPrimary(id, normId(whId)));
      notifications.show({ title: 'Primary updated', message: 'Default data source changed', color: 'green' });
    } catch (e) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (wh: Warehouse) => {
    if (!window.confirm(`Remove data source "${warehouseTitle(wh)}"? Its cached schema and credentials are dropped. This cannot be undone.`)) return;
    setBusyId(wh.id);
    try {
      applyResult(await warehousesApi.remove(id, normId(wh.id)));
      notifications.show({ title: 'Data source removed', message: warehouseTitle(wh), color: 'gray' });
    } catch (e) {
      notifications.show({ title: 'Could not remove', message: (e as Error).message, color: 'red' });
    } finally {
      setBusyId(null);
    }
  };

  const openAdd = () => { setEditingId(null); setEditorOpen(true); };
  const openEdit = (whId: string) => { setEditingId(normId(whId)); setEditorOpen(true); };

  const breadcrumb = projectName
    ? [{ label: 'Projects', href: '/' }, { label: projectName, href: `/projects/${id}` }, { label: 'Data Sources' }]
    : [{ label: 'Data Sources' }];

  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;

  // File-upload projects manage their data through the Files panel; the
  // multi-warehouse list/editor below never renders for them (and `data` is
  // intentionally never loaded, since the warehouses endpoint may be gated off).
  if (isFileProject) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Stack gap="md" maw={760}>
          <Stack gap={2}>
            <Title order={3}>Data Sources</Title>
            <Text size="sm" c="dimmed">
              Files uploaded for this project. DecisionBox reads them, designs a warehouse,
              loads the data, and reconciles the totals against the files’ own summary sheets.
            </Text>
          </Stack>
          <Stack gap="xs">
            <Title order={4}>Files</Title>
            <FileIngestionPanel projectId={id} variant="page" />
          </Stack>
        </Stack>
      </Shell>
    );
  }

  if (!data) return <Shell><Text>Project not found</Text></Shell>;

  const editing = editingId ? warehouses.find((w) => normId(w.id) === editingId) || null : null;

  return (
    <Shell breadcrumb={breadcrumb}>
      <Stack gap="lg" maw={760}>
        <Group justify="space-between" align="flex-start">
          <Stack gap={2}>
            <Title order={3}>Data Sources</Title>
            <Text size="sm" c="dimmed">
              The SQL warehouses this project can query. The agent routes each question to the
              right one using the descriptions below — keep them accurate. The <b>primary</b> is
              the default for schema indexing and single-warehouse flows. Adding a data source
              or changing its connection marks the project for re-indexing (reindex from the
              project page to make the new schema queryable).
            </Text>
          </Stack>
          <Button leftSection={<IconPlus size={16} />} onClick={openAdd}>Add data source</Button>
        </Group>

        {warehouses.length === 0 && (
          <Alert color="blue" icon={<IconDatabase size={16} />} title="No data source yet">
            Add a warehouse to let this project read schemas and run queries.
          </Alert>
        )}

        <Stack gap="md">
          {warehouses.map((wh) => {
            const isPrimary = normId(wh.id) === primaryId;
            const single = warehouses.length <= 1;
            return (
              <div key={wh.id} style={{
                background: 'var(--db-bg-white)',
                border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius-lg)',
                padding: 20,
              }}>
                <Group justify="space-between" align="flex-start" wrap="nowrap">
                  <Stack gap={6} style={{ minWidth: 0 }}>
                    <Group gap={8}>
                      <IconDatabase size={18} />
                      <Text fw={600}>{warehouseTitle(wh)}</Text>
                      {isPrimary && <Badge color="blue" variant="light" size="sm">Primary</Badge>}
                      {hasSaved(wh.id) && (
                        <Badge color="green" variant="light" size="sm" leftSection={<IconShieldCheck size={11} />}>
                          Credential saved
                        </Badge>
                      )}
                    </Group>
                    <Text size="sm" c="dimmed">
                      {providerLabel(providers, wh.provider)} · {(wh.datasets || []).join(', ') || 'no datasets'}
                    </Text>
                    {wh.description && <Text size="sm">{wh.description}</Text>}
                    {wh.card && cardSummary(wh.card) && (
                      <Text size="xs" c="dimmed">{cardSummary(wh.card)}</Text>
                    )}
                  </Stack>
                  <Group gap={4} wrap="nowrap">
                    <ActionIcon variant="subtle" onClick={() => openEdit(wh.id)} aria-label="Edit data source">
                      <IconEdit size={16} />
                    </ActionIcon>
                    <Menu position="bottom-end" withinPortal>
                      <Menu.Target>
                        <ActionIcon variant="subtle" loading={busyId === wh.id} aria-label="More actions">
                          <IconDotsVertical size={16} />
                        </ActionIcon>
                      </Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item
                          leftSection={isPrimary ? <IconStarFilled size={14} /> : <IconStar size={14} />}
                          disabled={isPrimary || single}
                          onClick={() => handleSetPrimary(wh.id)}
                        >
                          Make primary
                        </Menu.Item>
                        <Menu.Item
                          color="red"
                          leftSection={<IconTrash size={14} />}
                          disabled={single}
                          onClick={() => handleRemove(wh)}
                        >
                          Remove
                        </Menu.Item>
                      </Menu.Dropdown>
                    </Menu>
                  </Group>
                </Group>
                <CorrelationSummary
                  projectId={id}
                  warehouseId={normId(wh.id)}
                  revision={revision}
                  canEdit={mayEditProject}
                />
                {(() => {
                  // A source authorized by signing in with its provider has no
                  // credential in the form above — the credential is the grant
                  // the consent produces — so it is connected from here.
                  const method = signsInWith(
                    providers.find((p) => p.id === wh.provider),
                    wh.config?.auth_method,
                  );
                  if (!method) return null;
                  return (
                    <div style={{ marginTop: 12 }}>
                      <DataSourceAuthorization
                        projectId={id}
                        warehouseId={normId(wh.id)}
                        warehouse={wh}
                        method={method}
                        onChanged={reload}
                      />
                    </div>
                  );
                })()}
                <Group mt="sm" justify="space-between" wrap="nowrap">
                  <WarehouseTestButton projectId={id} warehouseId={normId(wh.id)} />
                  <PackGenControls
                    isPrimary={isPrimary}
                    warehouse={wh}
                    projectDomain={pgProject?.domain}
                    packState={pgProject?.warehouse_packgen?.[normId(wh.id)]}
                    onManage={() => setPackModalWhid(normId(wh.id))}
                  />
                </Group>
              </div>
            );
          })}
        </Stack>
      </Stack>

      <WarehouseEditorModal
        opened={editorOpen}
        onClose={() => setEditorOpen(false)}
        projectId={id}
        providers={providers}
        editing={editing}
        isFirstWarehouse={warehouses.length === 0}
        isCurrentPrimary={editing ? normId(editing.id) === primaryId : false}
        hasSavedCredential={editing ? hasSaved(editing.id) : false}
        onSaved={(res) => { applyResult(res); setEditorOpen(false); }}
      />

      {packModalWhid && (() => {
        const wh = warehouses.find((w) => normId(w.id) === packModalWhid);
        if (!wh) return null;
        return (
          <WarehousePackGenModal
            opened
            onClose={() => setPackModalWhid(null)}
            projectId={id}
            warehouse={wh}
            packState={pgProject?.warehouse_packgen?.[packModalWhid]}
            schemaIndexStatus={pgProject?.schema_index_status}
            onChanged={() => { void reload(); }}
          />
        );
      })()}
    </Shell>
  );
}

// PackGenControls renders a datasource card's domain-pack affordance. A
// SECONDARY gets a contextual button (generate / review / view) that opens
// the per-datasource pack-gen modal; a PRIMARY shows its bound pack read-only
// (its pack is generated during project onboarding, not here).
function PackGenControls({
  isPrimary, warehouse, projectDomain, packState, onManage,
}: {
  isPrimary: boolean;
  warehouse: Warehouse;
  projectDomain?: string;
  packState?: WarehousePackGenState;
  onManage: () => void;
}) {
  if (isPrimary) {
    const slug = warehouse.domain || projectDomain;
    if (!slug) return null;
    return (
      <Badge color="grape" variant="light" size="sm" leftSection={<IconWand size={11} />}>
        Pack: {slug}
      </Badge>
    );
  }

  const st = packState?.state || '';
  const running = st === WAREHOUSE_PACK_GEN_GENERATING
    || (st === WAREHOUSE_PACK_GEN_PENDING && Boolean(packState?.request));
  const failed = st === WAREHOUSE_PACK_GEN_PENDING && !packState?.request && Boolean(packState?.last_error);

  if (running) {
    return (
      <Button size="xs" variant="light" color="blue" leftSection={<Loader size={12} />} onClick={onManage}>
        Generating…
      </Button>
    );
  }
  if (st === WAREHOUSE_PACK_GEN_DONE) {
    return (
      <Button size="xs" variant="light" color="green" leftSection={<IconWand size={14} />} onClick={onManage}>
        Review draft pack
      </Button>
    );
  }
  if (st === WAREHOUSE_PACK_GEN_ACCEPTED) {
    return (
      <Group gap={6} wrap="nowrap">
        <Badge color="grape" variant="light" size="sm" leftSection={<IconWand size={11} />}>
          Pack: {warehouse.domain || 'ready'}
        </Badge>
        <Button size="xs" variant="subtle" onClick={onManage}>View</Button>
      </Group>
    );
  }
  // '' (never generated) or a prior failure → offer generation.
  return (
    <Button
      size="xs"
      variant="default"
      color={failed ? 'red' : undefined}
      leftSection={<IconWand size={14} />}
      onClick={onManage}
    >
      {failed ? 'Retry pack' : 'Generate pack'}
    </Button>
  );
}

// WarehouseTestButton health-checks a SPECIFIC datasource (primary or
// secondary) via the warehouse-aware test endpoint.
function WarehouseTestButton({ projectId, warehouseId }: { projectId: string; warehouseId: string }) {
  const [status, setStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const handleTest = async () => {
    setStatus('testing');
    setErrorMsg('');
    try {
      const res = await warehousesApi.test(projectId, warehouseId);
      if (res.success) {
        setStatus('success');
        notifications.show({ title: 'Connection successful', message: `${res.provider} is reachable`, color: 'green' });
      } else {
        setStatus('error');
        setErrorMsg(res.error || 'Unknown error');
      }
    } catch (e) {
      setStatus('error');
      setErrorMsg((e as Error).message);
    }
  };
  return (
    <div>
      <Group gap="sm" align="center">
        <Button variant="default" size="xs" onClick={handleTest} disabled={status === 'testing'}
          leftSection={status === 'testing' ? <Loader size={14} /> : <IconPlugConnected size={14} />}>
          {status === 'testing' ? 'Testing…' : 'Test connection'}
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

// warehouseTitle prefers the human label, falling back to the provider
// name / id so a card is never blank.
function warehouseTitle(wh: Warehouse): string {
  return wh.label?.trim() || wh.provider || wh.id;
}

function providerLabel(providers: ProviderMeta[], id: string): string {
  return providers.find((p) => p.id === id)?.name || id;
}

function cardSummary(card: { subject_areas?: string[]; key_entities?: string[]; key_metrics?: string[] }): string {
  const parts: string[] = [];
  if (card.subject_areas?.length) parts.push(`Subjects: ${card.subject_areas.join(', ')}`);
  if (card.key_entities?.length) parts.push(`Entities: ${card.key_entities.join(', ')}`);
  if (card.key_metrics?.length) parts.push(`Metrics: ${card.key_metrics.join(', ')}`);
  return parts.join(' · ');
}

const splitCsv = (s: string): string[] => s.split(',').map((v) => v.trim()).filter(Boolean);

// --- editor modal ---

interface EditorProps {
  opened: boolean;
  onClose: () => void;
  projectId: string;
  providers: ProviderMeta[];
  editing: Warehouse | null;      // null = add
  isFirstWarehouse: boolean;      // adding onto a warehouse-less project
  isCurrentPrimary: boolean;      // editing the warehouse that is already primary
  hasSavedCredential: boolean;
  onSaved: (res: WarehouseListResponse) => void;
}

function WarehouseEditorModal({
  opened, onClose, projectId, providers, editing, isFirstWarehouse, isCurrentPrimary, hasSavedCredential, onSaved,
}: EditorProps) {
  const [form, setForm] = useState<WarehouseFormState>(emptyWarehouseFormState);
  const [label, setLabel] = useState('');
  const [description, setDescription] = useState('');
  const [subjectAreas, setSubjectAreas] = useState('');
  const [keyEntities, setKeyEntities] = useState('');
  const [keyMetrics, setKeyMetrics] = useState('');
  const [setPrimary, setSetPrimary] = useState(false);
  const [saving, setSaving] = useState(false);
  // A consent in flight. Saving under one writes the data source without the
  // connection and then closes over the answer, leaving a live grant attached
  // to nothing.
  const [connecting, setConnecting] = useState(false);
  const [capError, setCapError] = useState<string | null>(null);

  // Re-seed the form each time the modal opens (add → blank/first
  // provider; edit → the warehouse's current config).
  useEffect(() => {
    if (!opened) return;
    setCapError(null);
    setConnecting(false);
    setSetPrimary(false);
    if (editing) {
      setForm(warehouseToFormState(editing, providers));
      setLabel(editing.label || '');
      setDescription(editing.description || '');
      setSubjectAreas((editing.card?.subject_areas || []).join(', '));
      setKeyEntities((editing.card?.key_entities || []).join(', '));
      setKeyMetrics((editing.card?.key_metrics || []).join(', '));
    } else {
      const first = providers[0];
      setForm(first
        ? { ...emptyWarehouseFormState(), provider: first.id, config: buildDefaults(first.config_fields), authMethod: first.auth_methods?.length === 1 ? first.auth_methods[0].id : '' }
        : emptyWarehouseFormState());
      setLabel(''); setDescription(''); setSubjectAreas(''); setKeyEntities(''); setKeyMetrics('');
    }
  }, [opened, editing, providers]);

  const selected = providers.find((p) => p.id === form.provider);
  const authMethods = selected?.auth_methods || [];
  // The method to build the connection picker from — the chosen one, when it
  // signs in. Whether the picker is SHOWN is the form's decision, not this
  // one: it renders the slot only for a three-legged method. This picks which
  // method the picker speaks for, and a provider can offer both a sign-in and
  // a key.
  //
  // The authorization block is required, not just the flow, because that is
  // what the rest of the system means by "signs in" — authorizationCodeMethod
  // and the server both demand it. A method declaring the flow and nothing
  // else has no endpoints to consent against, so offering the picker would
  // hand the customer a button that throws and a reference the save discards.
  const signInMethod = authMethods.find(
    (m) => m.id === form.authMethod
      && m.flow === FLOW_AUTHORIZATION_CODE
      && Boolean(m.authorization),
  );
  const datasets = splitCsv(form.config['dataset'] || '');
  // The credential is NOT part of Save validation: on edit a blank
  // credential keeps the existing one, and a member (who cannot write
  // credentials) must still be able to do a config-only add/edit. The
  // credential field itself remains visible for those who can set it;
  // the backend enforces the admin-only credential-write boundary.
  // A dataset is required only where the source has tables to put in one.
  // Demanding one unconditionally left a cube-shaped source selectable in the
  // dropdown and permanently unsavable — the server stopped requiring it per
  // shape, and this is the same rule on the form.
  const needsDataset = requiresDataset(selected);
  const isValid = Boolean(form.provider)
    && (!needsDataset || datasets.length > 0)
    && (authMethods.length === 0 || Boolean(form.authMethod));

  const handleSave = async () => {
    setSaving(true);
    setCapError(null);
    const input: WarehouseInput = {
      label: label.trim() || undefined,
      description: description.trim() || undefined,
      card: (subjectAreas || keyEntities || keyMetrics)
        ? { subject_areas: splitCsv(subjectAreas), key_entities: splitCsv(keyEntities), key_metrics: splitCsv(keyMetrics) }
        : undefined,
      // This form never edits the per-warehouse domain-pack binding (pack
      // generation authors it) — pass the existing value through so a
      // label/card/connection edit can't drop it.
      domain: editing?.domain || undefined,
      provider: form.provider,
      project_id: form.config['project_id'] || undefined,
      datasets,
      location: form.config['location'] || undefined,
      filter_field: form.filterField || undefined,
      filter_value: form.filterValue || undefined,
      config: buildConfig(form),
      credential: form.credential || undefined,
      set_primary: setPrimary || undefined,
    };
    try {
      const res = editing
        ? await warehousesApi.edit(projectId, normId(editing.id), input)
        : await warehousesApi.add(projectId, input);
      notifications.show({
        title: editing ? 'Data source updated' : 'Data source added',
        message: editing
          ? (label || form.provider)
          : `${label || form.provider} — reindex the project to index its schema`,
        color: 'green',
      });
      onSaved(res);
    } catch (e) {
      const msg = (e as Error).message;
      // A 402 (cap) / 403 (multi_warehouse feature off) from the policy
      // gate reads best inline in the modal so the user doesn't lose the
      // form they filled in.
      if (/limit|cap|entitl|payment|not enabled|multi_warehouse|feature/i.test(msg)) setCapError(msg);
      else notifications.show({ title: 'Error', message: msg, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title={editing ? 'Edit data source' : 'Add data source'} size="lg" centered>
      <Stack>
        {capError && (
          <Alert color="orange" icon={<IconAlertCircle size={16} />} title="Can't add this data source">
            {capError} Contact your administrator about your plan&apos;s data-source entitlement.
          </Alert>
        )}
        <TextInput
          label="Name"
          placeholder="Snowflake — Sales"
          description="Shown in the data-source list."
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <Textarea
          label="Description"
          placeholder="What this warehouse holds — the agent uses this to route questions to the right data source."
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          autosize
          minRows={2}
        />

        <WarehouseFormFields
          providers={providers}
          value={form}
          onChange={setForm}
          hasSavedCredential={Boolean(editing) && hasSavedCredential}
          // A three-legged source can pick its connection here rather than
          // being told to come back after saving. The reference travels in the
          // config map, which the save path already carries both ways, so
          // nothing between here and the server has to know about it — and the
          // server clears it again if the source moves off a sign-in method.
          authorizationSlot={signInMethod && (
            <DataSourceConnectionField
              // Keyed by the source, so changing it remounts rather than
              // reuses. A consent opened for the previous source would
              // otherwise resolve into this one and write a connection id it
              // cannot use — the unmount guard already refuses an answer with
              // nowhere to land, and this is what makes a change of source one
              // of those.
              key={form.provider}
              projectId={projectId}
              provider={form.provider}
              method={signInMethod}
              value={form.config[CREDENTIAL_REF] || ''}
              onChange={(connectionId) => setForm((prev) => ({
                ...prev,
                config: { ...prev.config, [CREDENTIAL_REF]: connectionId },
              }))}
              onBusyChange={setConnecting}
            />
          )}
        />

        <Text size="sm" fw={600} mt="sm">Routing card (optional)</Text>
        <Text size="xs" c="dimmed">
          Helps the agent pick this warehouse. Comma-separated. Auto-filled by pack generation if left blank.
        </Text>
        <TextInput label="Subject areas" placeholder="sales, marketing, finance" value={subjectAreas} onChange={(e) => setSubjectAreas(e.target.value)} />
        <TextInput label="Key entities" placeholder="orders, customers, invoices" value={keyEntities} onChange={(e) => setKeyEntities(e.target.value)} />
        <TextInput label="Key metrics" placeholder="revenue, churn, ARPU" value={keyMetrics} onChange={(e) => setKeyMetrics(e.target.value)} />

        {!isFirstWarehouse && (
          <Switch
            checked={isCurrentPrimary || setPrimary}
            disabled={isCurrentPrimary}
            onChange={(e) => setSetPrimary(e.currentTarget.checked)}
            label={isCurrentPrimary ? 'This is the primary data source' : 'Set as the primary data source'}
            description={isCurrentPrimary ? 'Change the primary from another data source.' : 'The primary is the default for schema indexing and single-warehouse flows.'}
            styles={{ root: { alignSelf: 'flex-start' } }}
          />
        )}

        <Group justify="flex-end" mt="sm">
          <Button variant="default" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} loading={saving} disabled={!isValid || connecting}>
            {editing ? 'Save changes' : 'Add data source'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// buildConfig assembles the provider config map sent to the API: every
// form-state config field except the ones that map to dedicated
// top-level WarehouseConfig fields (project_id / location / dataset),
// plus the chosen auth method. Mirrors the new-project wizard.
function buildConfig(form: WarehouseFormState): Record<string, string> | undefined {
  const config: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(form.config).filter(([k]) => k !== 'project_id' && k !== 'location' && k !== 'dataset'),
    ),
    ...(form.authMethod ? { auth_method: form.authMethod } : {}),
  };
  return Object.keys(config).length ? config : undefined;
}

// warehouseToFormState converts a stored Warehouse into the shared
// WarehouseFormFields state. Mirrors WarehouseConfigPanel's
// projectToFormState (the credential is never echoed back).
function warehouseToFormState(wh: Warehouse, providers: ProviderMeta[]): WarehouseFormState {
  const provMeta = providers.find((p) => p.id === wh.provider);
  const fieldDefaults = provMeta ? buildDefaults(provMeta.config_fields) : {};
  const datasetsJoined = (wh.datasets || []).join(', ');
  const cfg: Record<string, string> = {
    ...fieldDefaults,
    project_id: wh.project_id || '',
    location: wh.location || '',
    ...(wh.config || {}),
    ...(datasetsJoined ? { dataset: datasetsJoined } : {}),
  };
  const authMethod = cfg['auth_method'] || '';
  delete cfg['auth_method'];
  return {
    provider: wh.provider || '',
    config: cfg,
    authMethod,
    credential: '',
    filterField: wh.filter_field || '',
    filterValue: wh.filter_value || '',
  };
}
