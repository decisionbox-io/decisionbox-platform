'use client';

/**
 * One layer's model-scoped settings: the token caps, the wire override,
 * thinking and prompt caching.
 *
 * One block, rendered identically for the DEFAULT pair on the Providers tab
 * and for a layer's own row on the per-layer tab. One block on purpose: a
 * control offered on an override but not on the default is a control a
 * project that runs one model everywhere cannot reach at all — which is how
 * the token caps and wire_override went missing from settings.
 */

import { Group, SegmentedControl, Stack, Switch, Text, TextInput } from '@mantine/core';
import { LayerModel, ProviderMeta } from '@/lib/api';

export const REASONING_KEY = 'reasoning_enabled';
/** Model-scoped key that switches thinking off; its only value is 'off'. */
export const THINKING_KEY = 'thinking';

export type ThinkingMode = 'default' | 'on' | 'off';

/**
 * The three-way thinking setting a row resolves to. Off is the row's own
 * `thinking` key: the backend reads it from the merged config, so a row that
 * does not set it does not inherit another row's. On is the reasoning toggle,
 * which does inherit (see inheritedToggle).
 */
export function thinkingModeFrom(
  config: Record<string, string> | undefined,
  reasoningOn: boolean,
): ThinkingMode {
  if ((config?.[THINKING_KEY] ?? '').trim().toLowerCase() === 'off') return 'off';
  return reasoningOn ? 'on' : 'default';
}

/** The config writes that select a thinking mode, as one patch. */
export function thinkingPatch(mode: ThinkingMode): Record<string, string | null> {
  switch (mode) {
    case 'on':
      return { [REASONING_KEY]: 'true', [THINKING_KEY]: null };
    case 'off':
      return { [REASONING_KEY]: 'false', [THINKING_KEY]: 'off' };
    default:
      return { [REASONING_KEY]: 'false', [THINKING_KEY]: null };
  }
}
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
  /**
   * Several keys in one write. The thinking control sets two keys at once,
   * and two onConfigChange calls in a row would each start from the same
   * stale row, so the second would undo the first. Falls back to one
   * onConfigChange per key when absent.
   */
  onConfigPatch?: (patch: Record<string, string | null>) => void;
}

export function LayerModelFields({
  row, meta, usingEndpoint, defaultRowConfig, onConfigChange, onConfigPatch,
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

  const applyPatch = (patch: Record<string, string | null>) => {
    if (onConfigPatch) {
      onConfigPatch(patch);
      return;
    }
    for (const [key, raw] of Object.entries(patch)) onConfigChange(key, raw);
  };
  const thinkingMode = thinkingModeFrom(row.config, inheritedToggle(REASONING_KEY, false));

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
      <Stack gap={4}>
        <Text size="sm" fw={500}>Thinking</Text>
        <SegmentedControl
          size="xs"
          maw={320}
          aria-label="Thinking"
          data={[
            { value: 'default', label: 'Model default' },
            { value: 'on', label: 'On' },
            { value: 'off', label: 'Off' },
          ]}
          value={thinkingMode}
          onChange={(v) => applyPatch(thinkingPatch(v as ThinkingMode))}
        />
        <Text size="xs" c="dimmed">
          Off asks the model to answer without thinking first. Much faster on models that think by default, such as Qwen 3; may lower quality on hard analysis.
        </Text>
      </Stack>
      <Group gap="lg" wrap="wrap">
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
