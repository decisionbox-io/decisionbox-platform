'use client';

/**
 * One layer's model-scoped settings: the token caps, the wire override and
 * the two toggles.
 *
 * One block, rendered identically for the DEFAULT pair on the Providers tab
 * and for a layer's own row on the per-layer tab. One block on purpose: a
 * control offered on an override but not on the default is a control a
 * project that runs one model everywhere cannot reach at all — which is how
 * the token caps and wire_override went missing from settings.
 */

import { Group, Switch, TextInput } from '@mantine/core';
import { LayerModel, ProviderMeta } from '@/lib/api';

export const REASONING_KEY = 'reasoning_enabled';
export const PROMPT_CACHE_KEY = 'prompt_cache';

export function boolFrom(
  config: Record<string, string> | undefined,
  key: string,
  fallback: boolean,
): boolean {
  const raw = (config?.[key] ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'on' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') return false;
  return fallback;
}

export interface LayerModelFieldsProps {
  row: LayerModel;
  /** The registry metadata for the provider this row resolves to. */
  meta: ProviderMeta | null;
  /** Whether this row's connection is served by a user-deployed endpoint. */
  usingEndpoint: boolean;
  /**
   * The DEFAULT row's config, for a toggle this row does not set.
   *
   * The backend falls back to the default row (through the project-level
   * mirror the default row is dual-written to), not to the switch's own
   * default — so a seeded table-description row with no entries of its own
   * showed caching on while the saved default had it off, and reasoning off
   * while it actually ran on. A control that reports the opposite of what
   * runs is worse than no control.
   *
   * For the default row itself this is its own config, which is the same
   * answer by definition.
   */
  defaultRowConfig?: Record<string, string>;
  onConfigChange: (key: string, raw: string | null) => void;
}

export function LayerModelFields({
  row, meta, usingEndpoint, defaultRowConfig, onConfigChange,
}: LayerModelFieldsProps) {
  // Needed for a customer-named Bedrock / Vertex / Azure deployment whose
  // wire cannot be inferred from the model id. Offered only where the
  // provider declares it, so it is not a dead box on Claude or OpenAI —
  // and never on an endpoint, which serves its own model over its own
  // wire. vertex-ai refuses to build at all when both are set, so a box
  // that can only produce a broken layer should not be there.
  const wireField = usingEndpoint
    ? undefined
    : meta?.config_fields?.find((f) => f.key === 'wire_override');

  const inheritedToggle = (key: string, fallback: boolean): boolean => {
    if (row.config?.[key] !== undefined) return boolFrom(row.config, key, fallback);
    return boolFrom(defaultRowConfig, key, fallback);
  };

  return (
    <>
      {/*
        * One control per row. Side by side, each pair's inputs sat at
        * whatever height its own description ended at — and these
        * descriptions are not the same length — so the fields never lined
        * up. Capped width keeps a number field from stretching the width
        * of the card now that it has the row to itself.
        */}
      <TextInput
        label="Max input tokens"
        description="Blank uses the model's own window."
        maw={320}
        value={row.config?.['max_input_tokens'] || ''}
        onChange={(e) => onConfigChange('max_input_tokens', e.currentTarget.value || null)}
      />
      <TextInput
        label="Max output tokens"
        description="Blank uses the model's own ceiling."
        maw={320}
        value={row.config?.['max_output_tokens'] || ''}
        onChange={(e) => onConfigChange('max_output_tokens', e.currentTarget.value || null)}
      />
      {wireField && (
        <TextInput
          label={wireField.label || 'Wire override'}
          description={wireField.description || 'Only for a deployment whose wire cannot be inferred from the model id.'}
          placeholder={wireField.placeholder || ''}
          value={row.config?.['wire_override'] || ''}
          onChange={(e) => onConfigChange('wire_override', e.currentTarget.value || null)}
        />
      )}
      <Group gap="lg" wrap="wrap">
        <Switch
          size="xs"
          label="Reasoning"
          checked={inheritedToggle(REASONING_KEY, false)}
          onChange={(e) => onConfigChange(REASONING_KEY, e.currentTarget.checked ? 'true' : 'false')}
        />
        <Switch
          size="xs"
          label="Prompt caching"
          description="Turning this off for one layer alone opens a second connection to that provider — caching is applied when the connection is built, not per request."
          checked={inheritedToggle(PROMPT_CACHE_KEY, true)}
          onChange={(e) => onConfigChange(PROMPT_CACHE_KEY, e.currentTarget.checked ? 'true' : 'false')}
        />
      </Group>
    </>
  );
}

export default LayerModelFields;
