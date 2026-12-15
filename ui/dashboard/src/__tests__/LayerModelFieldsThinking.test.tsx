/**
 * The three-way thinking control: model default, on (the reasoning toggle)
 * and off (the `thinking` key). "Off" exists because the reasoning toggle
 * could only ask a model to think: leaving it off sent nothing, and a model
 * that thinks by default (Qwen 3) kept thinking.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import {
  LayerModelFields, thinkingModeFrom, thinkingPatch, THINKING_KEY, REASONING_KEY,
} from '@/components/projects/LayerModelFields';
import type { LayerModel } from '@/lib/api';

describe('thinkingModeFrom / thinkingPatch', () => {
  it('reads off from the row, on from reasoning, default otherwise', () => {
    expect(thinkingModeFrom({ [THINKING_KEY]: 'off' }, true)).toBe('off');
    expect(thinkingModeFrom({ [THINKING_KEY]: ' OFF ' }, false)).toBe('off');
    expect(thinkingModeFrom({}, true)).toBe('on');
    expect(thinkingModeFrom(undefined, false)).toBe('default');
  });

  it('writes each mode as one patch that leaves no contradiction behind', () => {
    expect(thinkingPatch('off')).toEqual({ [REASONING_KEY]: 'false', [THINKING_KEY]: 'off' });
    expect(thinkingPatch('on')).toEqual({ [REASONING_KEY]: 'true', [THINKING_KEY]: null });
    expect(thinkingPatch('default')).toEqual({ [REASONING_KEY]: 'false', [THINKING_KEY]: null });
  });
});

function renderFields(row: LayerModel, onConfigChange = jest.fn(), onConfigPatch?: jest.Mock) {
  render(
    <MantineProvider>
      <LayerModelFields
        row={row}
        meta={null}
        usingEndpoint={false}
        onConfigChange={onConfigChange}
        onConfigPatch={onConfigPatch}
      />
    </MantineProvider>,
  );
  return { onConfigChange, onConfigPatch };
}

describe('LayerModelFields — thinking control', () => {
  it('shows the stored mode', () => {
    renderFields({ provider_id: 'default', model: 'qwen', config: { [THINKING_KEY]: 'off' } });
    expect(screen.getByRole('radio', { name: 'Off' })).toBeChecked();
  });

  it('switching to Off writes both keys in one patch', () => {
    const patch = jest.fn();
    const { onConfigChange } = renderFields(
      { provider_id: 'default', model: 'qwen', config: { [REASONING_KEY]: 'true' } }, jest.fn(), patch,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(patch).toHaveBeenCalledWith({ [REASONING_KEY]: 'false', [THINKING_KEY]: 'off' });
    expect(onConfigChange).not.toHaveBeenCalled();
  });

  it('falls back to one change per key without a patch handler', () => {
    const { onConfigChange } = renderFields({ provider_id: 'default', model: 'qwen', config: {} });
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(onConfigChange).toHaveBeenCalledWith(REASONING_KEY, 'false');
    expect(onConfigChange).toHaveBeenCalledWith(THINKING_KEY, 'off');
  });
});
