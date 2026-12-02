/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { DefaultLayerModel } from '@/components/projects/DefaultLayerModel';
import { LayerModelsPanel, DEFAULT_LAYER } from '@/components/projects/LayerModelsPanel';
import { useLiveLayerModels } from '@/components/projects/useLiveLayerModels';
import { connectionKeyFor } from '@/components/projects/LLMProvidersPanel';
import type { LLMProviderEntry, LayerModel } from '@/lib/api';

// The configuration is spread across two tabs — the connections and the
// DEFAULT pair on one, the per-layer overrides on the other — and they share
// ONE live-model instance.
//
// Sharing is not an optimisation. Two instances would each fetch their own
// lists, neither would notice the other's save, and the token caps the
// default row auto-filled would be invisible to an override created from it:
// they would read as operator-typed, so the override's first model choice
// would leave the default model's window behind as this layer's budget. The
// entries themselves taught the same lesson when two hooks owned them.

jest.mock('@/components/projects/WarehouseConfigPanel', () => ({
  TestConnectionButton: ({ label }: { label?: string }) => <button type="button">{label || 'Test'}</button>,
}));
jest.mock('@/components/common/LLMModelField', () => ({
  LiveModelCombobox: (
    { value, onChange, liveModels }:
    { value: string; onChange: (v: string) => void; liveModels?: { id: string }[] | null },
  ) => (
    <input
      aria-label="Model"
      value={value}
      data-models={(liveModels ?? []).map((m) => m.id).join(',')}
      onChange={(e) => onChange(e.currentTarget.value)}
    />
  ),
}));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    listLLMLayers: jest.fn(),
    listLiveLLMModelsForProvider: jest.fn().mockResolvedValue({ models: [] }),
  },
}));

import { api } from '@/lib/api';

const LAYERS = [
  { key: 'exploration', label: 'Exploration', description: 'Explores the warehouse.', group: 'main', refuses_reasoning_models: false },
  { key: 'analysis', label: 'Analysis', description: 'Turns evidence into insights.', group: 'main', refuses_reasoning_models: false },
];

const ENTRIES: LLMProviderEntry[] = [{ id: 'default', label: 'Bedrock — Opus', provider: 'bedrock' }];

const BEDROCK_META = {
  id: 'bedrock', name: 'Bedrock', description: '', auth_methods: [], config_fields: [],
};

const LIVE = [
  { id: 'small-8k', name: 'Small', source: 'live', dispatchable: true, live_max_input_tokens: 8192, live_max_output_tokens: 1024 },
  { id: 'big-200k', name: 'Big', source: 'live', dispatchable: true, live_max_input_tokens: 200000, live_max_output_tokens: 32000 },
];

/**
 * Both halves, one state owner, one live-model instance — a miniature of the
 * settings page, which is the only place the handoff below can be shown.
 */
function renderBothTabs(initial: Record<string, LayerModel>) {
  const seen: Record<string, LayerModel>[] = [];
  function Host() {
    const [value, setValue] = useState(initial);
    seen.push(value);
    const live = useLiveLayerModels({
      projectId: 'proj-1',
      entries: ENTRIES,
      savedEntries: ENTRIES,
      savedGeneration: 0,
    });
    live.useAutoLoad(['default'], connectionKeyFor(ENTRIES[0]));
    return (
      <MantineProvider>
        {/* The Providers tab's half. */}
        <DefaultLayerModel
          projectId="proj-1"
          entry={ENTRIES[0]}
          providers={[BEDROCK_META as never]}
          row={value[DEFAULT_LAYER] ?? {}}
          onChange={(next) => setValue((prev) => ({ ...prev, [DEFAULT_LAYER]: next }))}
          live={live}
        />
        {/* The per-layer tab's half. */}
        <LayerModelsPanel
          projectId="proj-1"
          entries={ENTRIES}
          savedEntries={ENTRIES}
          providers={[BEDROCK_META as never]}
          value={value}
          onChange={setValue}
          liveModels={live}
        />
      </MantineProvider>
    );
  }
  render(<Host />);
  return () => seen[seen.length - 1];
}

beforeEach(() => {
  jest.clearAllMocks();
  (api.listLLMLayers as jest.Mock).mockResolvedValue({
    version: 1, layers: LAYERS, default_layer_key: 'default',
  });
  (api.listLiveLLMModelsForProvider as jest.Mock).mockResolvedValue({ models: LIVE });
});

describe('the two tabs share one live-model instance', () => {
  it('fetches each connection once for both halves', async () => {
    renderBothTabs({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'big-200k' } });
    await screen.findByText('Main layers');
    await waitFor(() => expect(api.listLiveLLMModelsForProvider).toHaveBeenCalled());
    // One connection, one request — not one per panel.
    expect((api.listLiveLLMModelsForProvider as jest.Mock).mock.calls).toHaveLength(1);
  });

  // The three-step interaction that crosses both tabs. Moved here from
  // LayerModelsPanel's own tests with the default pair.
  it('refreshes the limits an override inherited when it picks its own model', async () => {
    const latest = renderBothTabs({ [DEFAULT_LAYER]: { provider_id: 'default', model: '' } });
    await screen.findByText('Main layers');
    const pickers = () => screen.getAllByLabelText('Model');
    await waitFor(() => expect(pickers()[0].getAttribute('data-models')).not.toBe(''));

    // The default card fills the default's limits from the big model.
    await act(async () => {
      fireEvent.change(pickers()[0], { target: { value: 'big-200k' } });
    });
    await waitFor(() => expect(latest()[DEFAULT_LAYER].config?.['max_input_tokens']).toBe('200000'));

    // Turn off "uses the default" for the first overridable layer.
    const switches = screen.getAllByRole('switch', { name: 'uses the default' });
    await act(async () => { fireEvent.click(switches[0]); });

    // That override now carries the copied 200000 — and its own picker.
    const overridden = Object.keys(latest()).find((k) => k !== DEFAULT_LAYER)!;
    expect(latest()[overridden].config?.['max_input_tokens']).toBe('200000');

    const all = pickers();
    await act(async () => {
      fireEvent.change(all[all.length - 1], { target: { value: 'small-8k' } });
    });

    // The copied limits were OURS, so they refresh. Had the two halves held
    // separate instances they would have read as operator-typed, and this
    // layer would have kept the default model's 200K window.
    await waitFor(() => expect(latest()[overridden].config?.['max_input_tokens']).toBe('8192'));
    expect(latest()[overridden].config?.['max_output_tokens']).toBe('1024');
    // And the default row it was copied from is untouched.
    expect(latest()[DEFAULT_LAYER].config?.['max_input_tokens']).toBe('200000');
    await act(async () => {});
  });

  it('shows the default pair on the per-layer tab as context, not as a control', async () => {
    renderBothTabs({ [DEFAULT_LAYER]: { provider_id: 'default', model: 'big-200k' } });
    await screen.findByText('Main layers');
    // One editable picker for the pair — the default card's — plus whatever
    // overrides exist. The per-layer tab shows the pair as text.
    expect(screen.getByText('Bedrock — Opus · big-200k')).toBeInTheDocument();
  });
});
