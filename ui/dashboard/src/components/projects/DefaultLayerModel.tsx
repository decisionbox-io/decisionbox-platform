'use client';

/**
 * The DEFAULT pair: the model every layer uses unless it has one of its own,
 * with its budgets, reasoning and prompt caching.
 *
 * It renders on the reserved connection's card, beside the connection it is
 * chosen from, because that is what it is. `validateLLMLayerConfig` requires
 * `layer_models.default` to name the reserved `default` entry and refuses any
 * other id, so the default model is not merely related to that entry — it is
 * that entry's model. It also follows the boundary the rest of settings
 * already draws: the warehouse tab holds the connection AND the datasets
 * selected within it, and saves them together.
 *
 * Having it here is what lets the Providers tab save a complete, runnable
 * configuration. While the model lived on the other tab, that tab's Save
 * could not write the tab it sat on, and the credential typed beside the
 * connection had nowhere to go — every reload threw it away after the user
 * had already proved the connection worked.
 */

import { Stack, Text } from '@mantine/core';
import { LLMProviderEntry, LayerModel, ProviderMeta } from '@/lib/api';
import { LiveModelCombobox } from '@/components/common/LLMModelField';
import { LayerModelFields } from './LayerModelFields';
import { LayerConnectionTest } from './LayerConnectionTest';
import { ReloadModelsButton } from './ReloadModelsButton';
import { DEFAULT_LAYER, UseLiveLayerModels } from './useLiveLayerModels';

export interface DefaultLayerModelProps {
  projectId: string;
  /** The reserved default entry, as the form now describes it. */
  entry: LLMProviderEntry | undefined;
  providers: ProviderMeta[];
  row: LayerModel;
  onChange: (next: LayerModel) => void;
  /**
   * The shared model-list instance.
   *
   * Shared with the per-layer tab rather than created here: the two tabs edit
   * rows on the same connections, and two instances would each fetch their
   * own lists, neither would notice the other's save, and the token caps this
   * row auto-filled would be invisible to an override created from it.
   */
  live: UseLiveLayerModels;
  /**
   * True while the server has never been given this entry at all. Distinct
   * from the hook's own "the form has moved away from what is stored": both
   * withhold the connection test, for the same reason, and the card asks
   * about both.
   */
  entryUnsaved?: boolean;
}

export function DefaultLayerModel({
  projectId, entry, providers, row, onChange, live, entryUnsaved,
}: DefaultLayerModelProps) {
  const meta = providers.find((p) => p.id === entry?.provider) || null;
  const entryId = entry?.id ?? DEFAULT_LAYER;
  const liveModels = live.modelsFor(entryId);

  // Written explicitly rather than left to whatever was stored: the reserved
  // entry is what the API requires on this row.
  const write = (next: LayerModel) => onChange({ ...next, provider_id: entryId });

  const setConfigPatch = (patch: Record<string, string | null>) => {
    const config = { ...(row.config || {}) };
    for (const [key, raw] of Object.entries(patch)) {
      if (raw === null) delete config[key];
      else config[key] = raw;
    }
    write({ ...row, config });
  };
  const setConfig = (key: string, raw: string | null) => setConfigPatch({ [key]: raw });

  const usingEndpoint = Boolean(
    (row.config?.['endpoint_id'] || entry?.config?.['endpoint_id'] || '').trim(),
  );

  return (
    <Stack gap="sm">
      <Stack gap={2}>
        <Text fw={500} size="sm">Default model</Text>
        <Text size="xs" c="dimmed">
          Every layer uses this unless it has one of its own. Pick a different
          one for a particular layer under <b>Per-layer models</b>.
        </Text>
      </Stack>
      <Stack gap={4}>
        <LiveModelCombobox
          providerMeta={meta}
          liveModels={liveModels}
          value={row.model || ''}
          onChange={(val) => live.selectModel(DEFAULT_LAYER, row, val, liveModels, write)}
        />
        {entry?.provider && <ReloadModelsButton live={live} entryId={entryId} />}
      </Stack>
      <LayerModelFields
        row={row}
        meta={meta}
        usingEndpoint={usingEndpoint}
        // Its own config: for the default row, "what an unset toggle
        // resolves to" is what this row says, by definition.
        defaultRowConfig={row.config}
        onConfigChange={setConfig}
        onConfigPatch={setConfigPatch}
      />
      {/*
        * The one connection test on this card. It exercises the project's
        * DEFAULT layer — this connection and this model — so it can only
        * answer once both are stored. The card used to carry a second
        * button with the same target from the connection half; one is
        * enough, and it belongs with the pair it tests.
        *
        * Withheld unless the connection is READY, the same question the
        * automatic listing asks: this test runs server-side with the stored
        * credential, so on a connection whose replacement key has not
        * landed it would send the previous one to the new host.
        */}
      {entry?.provider && (
        <LayerConnectionTest
          projectId={projectId}
          live={live}
          entryId={entryId}
          label="Test default model"
          entryUnsaved={entryUnsaved}
        />
      )}
    </Stack>
  );
}

export default DefaultLayerModel;
