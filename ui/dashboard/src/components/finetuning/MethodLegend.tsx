'use client';

import { METHOD_DEFINITIONS } from '@/lib/finetuning-api';

// MethodLegend is the once-per-step explainer that maps the SFT /
// DPO / KTO method chips a SignalCard renders to plain English. We
// render it at the top of the Signals step so the customer reads
// the definitions before they look at the row cards.
const METHOD_TOKENS = {
  SFT: { bg: 'var(--db-blue-bg)',  color: 'var(--db-blue-text)' },
  DPO: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
  KTO: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
} as const;

export function MethodLegend() {
  return (
    <div
      style={{
        background: 'var(--db-bg-muted)',
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        padding: '12px 14px',
      }}
      data-testid="method-legend"
    >
      <div style={{ fontSize: 12, color: 'var(--db-text-secondary)', marginBottom: 8 }}>
        DecisionBox can teach a model from three kinds of training signal:
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {(['SFT', 'DPO', 'KTO'] as const).map((m) => {
          const tokens = METHOD_TOKENS[m];
          const def = METHOD_DEFINITIONS[m];
          return (
            <div key={m} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  letterSpacing: '0.5px',
                  padding: '2px 6px',
                  borderRadius: 'var(--db-radius)',
                  background: tokens.bg,
                  color: tokens.color,
                  flexShrink: 0,
                  marginTop: 1,
                }}
              >
                {m}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--db-text-primary)' }}>
                  {def.name}.
                </span>{' '}
                <span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>
                  {def.blurb}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
