'use client';

import { Checkbox } from '@mantine/core';
import {
  SignalType,
  SIGNAL_DESCRIPTIONS,
  SIGNAL_METHODS,
} from '@/lib/finetuning-api';

// SignalCard renders one selectable signal source as a card with
// inline copy explaining what the model learns from this signal and
// where it's extracted from. Replaces the bare-checkbox style of
// the original wizard so a customer who's never trained a model
// before can read each row and decide whether they want it in
// without consulting docs.
//
// Visually: a row card that uses the dashboard's design tokens,
// with a method chip (SFT / DPO / KTO) on the left.

const METHOD_TOKENS: Record<'SFT' | 'DPO' | 'KTO', { bg: string; color: string }> = {
  SFT: { bg: 'var(--db-blue-bg)',  color: 'var(--db-blue-text)' },
  DPO: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
  KTO: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
};

export function SignalCard({
  signal,
  checked,
  onChange,
  warningText,
}: {
  signal: SignalType;
  checked: boolean;
  onChange: (checked: boolean) => void;
  // warningText is shown below the description, in an amber inline
  // note style, when the caller wants to flag a signal-specific
  // caveat (typically: not enough data for the signal to fine-tune
  // well). The checkbox stays interactive — this is a soft hint,
  // not a hard gate.
  warningText?: string;
}) {
  const method = SIGNAL_METHODS[signal];
  const desc = SIGNAL_DESCRIPTIONS[signal];
  const tokens = METHOD_TOKENS[method];
  return (
    <div
      onClick={() => onChange(!checked)}
      data-testid={`signal-card-${signal}`}
      style={{
        background: 'var(--db-bg-white)',
        border: checked
          ? '1px solid var(--db-blue-text)'
          : '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        padding: '12px 14px',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 12,
        transition: 'background 120ms ease, border-color 120ms ease',
        boxShadow: checked ? 'inset 0 0 0 1px var(--db-blue-text)' : undefined,
      }}
      onMouseEnter={(e) => {
        if (!checked) e.currentTarget.style.background = 'var(--db-bg-muted)';
      }}
      onMouseLeave={(e) => {
        if (!checked) e.currentTarget.style.background = 'var(--db-bg-white)';
      }}
    >
      <Checkbox
        checked={checked}
        onChange={(e) => {
          e.stopPropagation();
          onChange(e.currentTarget.checked);
        }}
        onClick={(e) => e.stopPropagation()}
        data-testid={`signal-checkbox-${signal}`}
        styles={{ root: { marginTop: 2 } }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              letterSpacing: '0.5px',
              padding: '2px 6px',
              borderRadius: 'var(--db-radius)',
              background: tokens.bg,
              color: tokens.color,
            }}
          >
            {method}
          </span>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--db-text-primary)' }}>
            {desc.name}
          </span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--db-text-secondary)', marginBottom: 2 }}>
          {desc.teaches}
        </div>
        <div style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>
          Source: {desc.source}
        </div>
        {warningText && (
          <div
            data-testid={`signal-warning-${signal}`}
            style={{
              marginTop: 8,
              padding: '6px 8px',
              borderRadius: 'var(--db-radius)',
              background: 'var(--db-amber-bg)',
              color: 'var(--db-amber-text)',
              fontSize: 11,
              lineHeight: 1.35,
            }}
          >
            {warningText}
          </div>
        )}
      </div>
    </div>
  );
}
