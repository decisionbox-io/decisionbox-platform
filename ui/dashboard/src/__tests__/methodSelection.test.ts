/**
 * @jest-environment node
 */
import {
  resolveSupportedMethods,
  snapMethod,
} from '@/components/finetuning/methodSelection';
import type { BaseModel } from '@/lib/finetuning-api';

describe('resolveSupportedMethods', () => {
  it('returns the base model\'s declared methods when present', () => {
    const m: BaseModel = { id: 'x', display_name: 'X', methods: ['supervised', 'dpo'] };
    expect(resolveSupportedMethods(m)).toEqual(['supervised', 'dpo']);
  });

  it('defaults to [supervised] when no base model is selected', () => {
    expect(resolveSupportedMethods(undefined)).toEqual(['supervised']);
  });

  it('defaults to [supervised] when methods is missing or empty', () => {
    expect(resolveSupportedMethods({ id: 'x', display_name: 'X' } as BaseModel)).toEqual(['supervised']);
    expect(resolveSupportedMethods({ id: 'x', display_name: 'X', methods: [] })).toEqual(['supervised']);
  });
});

describe('snapMethod', () => {
  it('keeps the current method when it is supported', () => {
    expect(snapMethod('supervised', ['supervised', 'dpo'])).toBe('supervised');
    expect(snapMethod('dpo', ['supervised', 'dpo'])).toBe('dpo');
  });

  it('snaps to the first supported method when the current is unsupported', () => {
    expect(snapMethod('dpo', ['supervised'])).toBe('supervised');
    expect(snapMethod('kto', ['dpo', 'kto'])).toBe('kto'); // kto is supported
  });

  it('snaps from a previously-valid method to the new first option', () => {
    // Simulates the wizard's flow: user had dpo selected with one base
    // model, then switched to a base model that only declares
    // supervised. The wizard's effect calls snapMethod and gets back
    // 'supervised' — the user doesn't end up trying to submit a job
    // with a method the chosen model would reject.
    expect(snapMethod('dpo', ['supervised'])).toBe('supervised');
    expect(snapMethod('kto', ['supervised'])).toBe('supervised');
  });
});
