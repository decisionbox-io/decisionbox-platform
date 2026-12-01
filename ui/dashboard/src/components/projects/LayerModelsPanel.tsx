'use client';

/**
 * Which provider entry and model each LLM layer uses.
 *
 * The shape follows what people actually do. One default pair applies
 * everywhere; a layer that wants something else is switched off "uses the
 * default" and gets its own row. So the common case is three controls —
 * provider, model, reasoning — and the seventeen-layer case is there when a
 * project needs it.
 *
 * The layer list is DATA, fetched from GET /api/v1/llm/layers. This component
 * holds no copy of it, so a layer added server-side shows up here without a
 * front-end release, and the per-layer model rules arrive with it.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Accordion, ActionIcon, Alert, Badge, Box, Button, Card, Divider, Group, Input,
  Loader, Select, Stack, Switch, Text, TextInput, Tooltip,
} from '@mantine/core';
import { IconAlertCircle, IconRotateClockwise } from '@tabler/icons-react';
import {
  DEFAULT_LLM_PROVIDER_ID as DEFAULT_PROVIDER_ID,
  LLMLayerDescriptor, LLMProviderEntry, LayerModel, LiveModel, ProviderMeta, api,
  llmEntryDisplayName,
} from '@/lib/api';
import { LiveModelCombobox } from '@/components/common/LLMModelField';
import { TestConnectionButton } from './WarehouseConfigPanel';
import { LayerModelFields, PROMPT_CACHE_KEY, REASONING_KEY, boolFrom } from './LayerModelFields';
import {
  DEFAULT_LAYER as DEFAULT_LAYER_KEY, LAYER_TABLE_DESCRIPTIONS as TABLE_DESCRIPTIONS_LAYER,
  useLiveLayerModels,
} from './useLiveLayerModels';

/**
 * The reserved row every layer without one of its own inherits, and the one
 * layer whose credential chain differs from its entry's.
 *
 * Both are defined with the model-list machinery in useLiveLayerModels, which
 * is where they are load-bearing, and re-exported here because this module's
 * name is what the rest of the dashboard already imports them from.
 */
export const DEFAULT_LAYER = DEFAULT_LAYER_KEY;
const LAYER_TABLE_DESCRIPTIONS = TABLE_DESCRIPTIONS_LAYER;

export interface LayerModelsPanelProps {
  projectId: string;
  /** The project's provider entries, as currently edited. */
  entries: LLMProviderEntry[];
  /**
   * The entries AS STORED. The live-model endpoint answers about the
   * persisted connection, so this is what a fetched list describes — and
   * what its cache key has to be. Defaults to `entries` for a caller with
   * nothing unsaved.
   */
  savedEntries?: LLMProviderEntry[];
  /**
   * Incremented by the host on every successful save. Any cached model list
   * is dropped when it moves, because a credential-only save changes
   * nothing else that this panel can see.
   */
  savedGeneration?: number;
  /**
   * Models the Providers tab discovered with the credential in its form,
   * keyed by entry id. Used for a connection the server has not been given
   * yet — the only answer available for one, and what keeps "change a
   * provider, pick its model, save" possible in a single pass.
   */
  /** Discovered model lists, keyed by connection — see connectionKeyFor. */
  discoveredModels?: Record<string, LiveModel[]>;
  providers: ProviderMeta[];
  value: Record<string, LayerModel>;
  onChange: (next: Record<string, LayerModel>) => void;
}

export function LayerModelsPanel({
  projectId, entries, savedEntries, savedGeneration = 0, discoveredModels,
  providers, value, onChange,
}: LayerModelsPanelProps) {
  const [layers, setLayers] = useState<LLMLayerDescriptor[] | null>(null);
  const [layersError, setLayersError] = useState<string | null>(null);
  const stored = savedEntries ?? entries;
  const {
    modelsFor, needsReload, loadModelsFor, reloadModelsFor, connectionUnsaved,
    connectionKeyOf, selectModel, inheritAutofill, forgetAutofill, useAutoLoad,
  } = useLiveLayerModels({ projectId, entries, savedEntries, savedGeneration, discoveredModels });

  useEffect(() => {
    api.listLLMLayers()
      .then((resp) => setLayers(resp.layers))
      .catch((e) => setLayersError((e as Error).message));
  }, []);

  const entryOptions = useMemo(
    () => entries
      .filter((e) => e.provider)
      .map((e) => ({ value: e.id, label: llmEntryDisplayName(e, providers) })),
    [entries, providers],
  );

  const defaultRow: LayerModel = value[DEFAULT_LAYER] || {};

  /** Whether a row's connection is served by a user-deployed endpoint. */
  const usingEndpoint = (row: LayerModel) => {
    const entry = entries.find((e) => e.id === (row.provider_id || DEFAULT_PROVIDER_ID));
    return Boolean((row.config?.['endpoint_id'] || entry?.config?.['endpoint_id'] || '').trim());
  };

  /**
   * Points a row at another entry: the model goes, and so does a wire
   * override the new connection cannot accept.
   *
   * The model belongs to the entry it was picked from. The override is the
   * same story with a worse ending — an endpoint serves its own model over
   * the OpenAI chat-completions wire, and vertex-ai refuses to build when
   * anything else is named, so moving a layer onto an endpoint entry carried
   * a wire the control is then hidden for. The API accepts it and the next
   * run or Ask request is the one that finds out.
   */
  const pointRowAt = (row: LayerModel, entryID: string) => {
    const next: LayerModel = { ...row, provider_id: entryID, model: '' };
    if (next.config?.['wire_override'] && usingEndpoint(next)) {
      const config = { ...next.config };
      delete config['wire_override'];
      next.config = config;
    }
    return next;
  };

  // The entries the rows already name — what has to be loaded when the tab
  // OPENS, not only when a selection changes. Without this the live picker on
  // a saved project stayed empty: nothing had changed, so nothing loaded, and
  // a project on the default entry alone had no other selection to make.
  const selectedEntryIds = useMemo(() => {
    const fallback = entryOptions[0]?.value;
    const ids = new Set<string>();
    if (fallback) ids.add(fallback);
    for (const row of Object.values(value)) {
      if (row.provider_id) ids.add(row.provider_id);
    }
    return Array.from(ids).sort();
  }, [value, entryOptions]);

  // Depends on the CONNECTIONS, so editing one re-loads its models rather
  // than leaving the previous provider's list on screen.
  const selectedConnections = useMemo(
    () => selectedEntryIds.map(connectionKeyOf).join('\u0001'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedEntryIds, stored],
  );

  useAutoLoad(
    selectedEntryIds,
    selectedConnections,
    value[LAYER_TABLE_DESCRIPTIONS]
      ? (value[LAYER_TABLE_DESCRIPTIONS].provider_id || DEFAULT_PROVIDER_ID)
      : undefined,
  );

  const setRow = (layer: string, next: LayerModel | null) => {
    const copy = { ...value };
    if (next === null) delete copy[layer];
    else copy[layer] = next;
    onChange(copy);
  };

  const applyToAll = () => {
    // "Apply to all" writes the default row and DROPS every override, which
    // is what the words mean. Keeping the overrides would leave a user who
    // clicked it still on several models.
    onChange({ [DEFAULT_LAYER]: defaultRow });
  };

  if (layersError) {
    return <Alert color="red" icon={<IconAlertCircle size={16} />}>Could not load the layer list: {layersError}</Alert>;
  }
  if (!layers) return <Loader size="sm" />;

  const overrideCount = Object.keys(value).filter((k) => k !== DEFAULT_LAYER).length;
  const groups: { key: 'main' | 'small'; title: string; blurb: string }[] = [
    { key: 'main', title: 'Main layers', blurb: 'Where the model choice changes what people see.' },
    { key: 'small', title: 'Small layers', blurb: 'Cheap, high-volume or mechanical. A fast model does these well.' },
  ];

  const renderRow = (layer: LLMLayerDescriptor) => {
    const row = value[layer.key];
    const usesDefault = row === undefined;
    const effective = row ?? defaultRow;
    const entryId = effective.provider_id || (entryOptions[0]?.value ?? '');
    const entry = entries.find((e) => e.id === entryId);
    const meta = providers.find((p) => p.id === entry?.provider) || null;

    const setConfig = (key: string, raw: string | null) => {
      const config = { ...(row?.config || {}) };
      if (raw === null) delete config[key];
      else config[key] = raw;
      setRow(layer.key, { ...effective, config });
    };

    // A ROW, not a card. Each layer used to be its own bordered box inside
    // the group's bordered box inside the panel — three levels of the same
    // rounded outline, which read as one undifferentiated block. A plain
    // row with a divider between leaves the group as the only box, and an
    // overridden row marks itself instead of relying on the reader
    // comparing seventeen identical switches.
    return (
      <Box
        key={layer.key}
        px="sm"
        py="xs"
        style={(theme) => ({
          borderLeft: usesDefault ? '3px solid transparent' : `3px solid ${theme.colors.blue[5]}`,
          background: usesDefault ? undefined : 'var(--mantine-color-default-hover)',
          borderRadius: 'var(--mantine-radius-sm)',
        })}
      >
        <Stack gap="xs">
          <Group justify="space-between" align="flex-start" wrap="nowrap">
            <Stack gap={0}>
              <Group gap="xs">
                <Text fw={500} size="sm">{layer.label}</Text>
                {layer.refuses_reasoning_models && (
                  <Tooltip label="A model that thinks on every request returns an empty description inside this layer's small budget, so reasoning models are refused here.">
                    <Badge size="xs" variant="light" color="orange">no reasoning models</Badge>
                  </Tooltip>
                )}
              </Group>
              <Text size="xs" c="dimmed">{layer.description}</Text>
            </Stack>
            <Group gap="xs" wrap="nowrap">
              {!usesDefault && (
                <Tooltip label="Back to the default model">
                  <ActionIcon
                    variant="subtle"
                    aria-label={`Reset ${layer.label}`}
                    onClick={() => setRow(layer.key, null)}
                  >
                    <IconRotateClockwise size={16} />
                  </ActionIcon>
                </Tooltip>
              )}
              <Switch
                size="xs"
                label="uses the default"
                checked={usesDefault}
                onChange={(e) => {
                  if (e.currentTarget.checked) {
                    setRow(layer.key, null);
                    forgetAutofill(layer.key);
                    return;
                  }
                  // The new row is a COPY of the default's, so it inherits
                  // the default's auto-fill provenance too. Without it the
                  // copied limits read as operator-pinned the moment the
                  // override picks a different model — and an Ask override
                  // moved onto an 8K model kept the default's 200K window,
                  // which the server then budgets against.
                  inheritAutofill(layer.key, DEFAULT_LAYER);
                  setRow(layer.key, { ...defaultRow, config: { ...(defaultRow.config || {}) } });
                }}
              />
            </Group>
          </Group>

          {!usesDefault && (
            <Stack gap="xs">
              <Select
                label="Provider"
                data={entryOptions}
                maw={420}
                value={effective.provider_id || null}
                onChange={(val) => {
                  if (!val) return;
                  void loadModelsFor(val, layer.key);
                  setRow(layer.key, pointRowAt(effective, val));
                }}
              />
              <Stack gap={4}>
                  <LiveModelCombobox
                    providerMeta={meta}
                    liveModels={modelsFor(entryId, layer.key)}
                    value={effective.model || ''}
                    onChange={(val) => selectModel(
                      layer.key, effective, val, modelsFor(entryId, layer.key),
                      (next) => setRow(layer.key, next),
                    )}
                  />
                  {needsReload(entryId, layer.key) && entryId && (
                    <Button
                      variant="subtle"
                      size="compact-xs"
                      onClick={() => { void reloadModelsFor(entryId, layer.key); }}
                    >
                      Reload models
                    </Button>
                  )}
              </Stack>
              <LayerModelFields
                row={effective}
                meta={meta}
                usingEndpoint={usingEndpoint(effective)}
                defaultRowConfig={defaultRow.config}
                onConfigChange={setConfig}
              />
              <TestConnectionButton
                projectId={projectId}
                target="llm"
                layer={layer.key}
                label={`Test ${layer.label}`}
              />
            </Stack>
          )}
        </Stack>
      </Box>
    );
  };

  // Written explicitly rather than left to whatever was stored: the reserved
  // entry is what the API requires on this row.
  const writeDefaultRow = (next: LayerModel) => {
    onChange({ ...value, [DEFAULT_LAYER]: { ...next, provider_id: DEFAULT_PROVIDER_ID } });
  };

  const setDefaultConfig = (key: string, raw: string | null) => {
    const config = { ...(defaultRow.config || {}) };
    if (raw === null) delete config[key];
    else config[key] = raw;
    writeDefaultRow({ ...defaultRow, config });
  };

  // The reserved entry, always: see the note on the Provider field below.
  const defaultEntryId = DEFAULT_PROVIDER_ID;
  const defaultEntry = entries.find((e) => e.id === defaultEntryId);
  const defaultMeta = providers.find((p) => p.id === defaultEntry?.provider) || null;
  // Exactly what the layer pickers show for this entry. Derived from the
  // same options rather than rebuilt, or the default row called it
  // "bedrock" while every override called it "default — bedrock".
  const defaultEntryLabel = entryOptions.find((o) => o.value === defaultEntryId)?.label
    || defaultEntry?.provider
    || DEFAULT_PROVIDER_ID;

  return (
    <Stack gap="md">
      <Stack gap={2}>
        <Text fw={600}>Models</Text>
        <Text size="xs" c="dimmed">
          One model for everything, or a different one for any layer. Budgets,
          reasoning and prompt caching follow the model you choose for that
          layer.
        </Text>
      </Stack>

      <Card withBorder padding="md" radius="md">
        <Stack gap="sm">
          <Group justify="space-between">
            <Text fw={500} size="sm">Default — used by every layer without its own</Text>
            <Button
              size="xs"
              variant="light"
              onClick={applyToAll}
              disabled={overrideCount === 0}
            >
              Apply to all {overrideCount > 0 ? `(clears ${overrideCount})` : ''}
            </Button>
          </Group>
          {/*
            * The default row always uses the reserved entry, so this is a
            * label rather than a picker. The entry is a SLOT, not a
            * pointer: the legacy mirror an older agent image reads copies
            * this row's endpoint into project.llm while the credential it
            * reads for that is fixed at llm-credentials, so a default row
            * pointing elsewhere would send one entry's credential to
            * another's endpoint — which is why the API refuses it. Offering
            * the choice here only produced a selection that could not be
            * saved.
            */}
          <Input.Wrapper
            label="Provider"
            description={entryOptions.length > 1
              ? 'Every layer inherits this connection. Edit it under Providers, or give a layer its own row below.'
              : 'Edit this connection under Providers.'}
          >
            {/*
              * Text, not a field. This row cannot be repointed — the API
              * refuses it — so a box that looks typeable, or a dropdown
              * that looks openable, promises a choice that does not exist.
              * The same option label the layer pickers use, so the one
              * connection is not named two ways on one screen.
              */}
            <Text size="sm" fw={500} mt={4}>{defaultEntryLabel}</Text>
          </Input.Wrapper>
          <Stack gap={4}>
            <LiveModelCombobox
              providerMeta={defaultMeta}
              liveModels={modelsFor(defaultEntryId)}
              value={defaultRow.model || ''}
              onChange={(val) => selectModel(
                DEFAULT_LAYER, defaultRow, val, modelsFor(defaultEntryId),
                writeDefaultRow,
              )}
            />
            {needsReload(defaultEntryId) && defaultEntryId && (
              <Button
                variant="subtle"
                size="compact-xs"
                onClick={() => { void reloadModelsFor(defaultEntryId); }}
              >
                Reload models
              </Button>
            )}
          </Stack>
          <LayerModelFields
            row={defaultRow}
            meta={defaultMeta}
            usingEndpoint={usingEndpoint(defaultRow)}
            defaultRowConfig={defaultRow.config}
            onConfigChange={setDefaultConfig}
          />
          <TestConnectionButton projectId={projectId} target="llm" label="Test default model" />
        </Stack>
      </Card>

      <Accordion multiple defaultValue={['main']} variant="separated">
        {groups.map((group) => {
          const items = layers.filter((l) => l.group === group.key);
          if (items.length === 0) return null;
          const overridden = items.filter((l) => value[l.key] !== undefined).length;
          return (
            <Accordion.Item key={group.key} value={group.key}>
              <Accordion.Control>
                <Group gap="xs">
                  <Text fw={500} size="sm">{group.title}</Text>
                  <Text size="xs" c="dimmed">{group.blurb}</Text>
                  {overridden > 0 && <Badge size="xs" variant="light">{overridden} overridden</Badge>}
                </Group>
              </Accordion.Control>
              <Accordion.Panel>
                <Stack gap={0}>
                  {items.map((l, i) => (
                    <Box key={l.key}>
                      {i > 0 && <Divider my={4} />}
                      {renderRow(l)}
                    </Box>
                  ))}
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
          );
        })}
      </Accordion>
    </Stack>
  );
}

export default LayerModelsPanel;
