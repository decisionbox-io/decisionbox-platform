'use client';

import { Tooltip } from '@mantine/core';
import {
  SampleExample,
  SIGNAL_LABELS,
  SignalType,
  ROLE_DESCRIPTIONS,
} from '@/lib/finetuning-api';

// DatasetSamplePreview renders one example as a stacked role/content
// transcript. Used in both the dataset detail page (Sample tab) and
// the wizard's signals step. Kept presentational: takes a SampleExample
// and renders. No fetch / no state.
//
// The lineage line in the header (project/discovery/area) reads from
// the example's `_metadata` bag — older builder outputs may omit
// individual fields, so every read is optional with a `—` fallback
// when nothing is available.
//
// Each role label carries a tooltip explaining what that role means
// in messages-JSONL (system / user / assistant). A first-time customer
// can hover and learn the role without leaving the wizard.

const ROLE_TOKENS: Record<string, { bg: string; color: string }> = {
  system:    { bg: 'var(--db-bg-muted)',  color: 'var(--db-text-secondary)' },
  user:      { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  assistant: { bg: 'var(--db-green-bg)',  color: 'var(--db-green-text)' },
};

function roleTokens(role: string): { bg: string; color: string } {
  return ROLE_TOKENS[role] ?? { bg: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)' };
}

export function DatasetSamplePreview({ ex, index }: { ex: SampleExample; index: number }) {
  const meta = ex._metadata ?? {};
  const signal = meta.source as SignalType | undefined;
  const projectId = typeof meta.project_id === 'string' ? meta.project_id : undefined;
  const discoveryId = typeof meta.discovery_id === 'string' ? meta.discovery_id : undefined;
  const step = typeof meta.step === 'number' ? meta.step : undefined;
  const areaId = typeof meta.area_id === 'string' ? meta.area_id : undefined;

  const lineageBits: string[] = [];
  if (projectId) lineageBits.push(projectId.slice(0, 8));
  if (discoveryId) lineageBits.push(`disc ${discoveryId.slice(0, 8)}`);
  if (step !== undefined) lineageBits.push(`step ${step}`);
  if (areaId) lineageBits.push(areaId);
  const lineage = lineageBits.length > 0 ? lineageBits.join(' · ') : '—';

  return (
    <div
      data-testid={`example-${index}`}
      style={{
        background: 'var(--db-bg-white)',
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        padding: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 8,
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--db-text-primary)' }}>
          #{index + 1} · {signal ? (SIGNAL_LABELS[signal] ?? signal) : 'example'}
        </span>
        <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{lineage}</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {ex.messages.map((m, i) => {
          const tokens = roleTokens(m.role);
          const desc = ROLE_DESCRIPTIONS[m.role];
          const roleChip = (
            <span
              style={{
                fontSize: 10,
                fontWeight: 600,
                letterSpacing: '0.5px',
                textTransform: 'uppercase',
                padding: '2px 6px',
                borderRadius: 'var(--db-radius)',
                background: tokens.bg,
                color: tokens.color,
                cursor: desc ? 'help' : 'default',
              }}
            >
              {m.role}
            </span>
          );
          return (
            <div key={i}>
              <div style={{ marginBottom: 4 }}>
                {desc ? <Tooltip label={desc} multiline w={260}>{roleChip}</Tooltip> : roleChip}
              </div>
              <div
                style={{
                  fontSize: 12,
                  whiteSpace: 'pre-wrap',
                  fontFamily: 'var(--mantine-font-family-monospace, monospace)',
                  maxHeight: 220,
                  overflowY: 'auto',
                  overflowX: 'auto',
                  background: 'var(--db-bg-muted)',
                  padding: '8px 10px',
                  borderRadius: 'var(--db-radius)',
                  color: 'var(--db-text-primary)',
                  wordBreak: 'break-word',
                  overflowWrap: 'anywhere',
                }}
              >
                {m.content}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
