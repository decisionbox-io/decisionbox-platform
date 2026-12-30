'use client';

import {
  DatasetStats,
  SignalType,
  ALL_SIGNALS,
  SIGNAL_DESCRIPTIONS,
  SIGNAL_METHODS,
} from '@/lib/finetuning-api';
import { Th } from '@/components/common/UIComponents';
import { FineTuningTable, Tr, Td } from './Table';

// SignalsPreviewTable renders the preview stats as a compact per-
// signal table instead of stacked stat cards: one row per selected
// signal showing how many examples it contributes. A footer summary
// shows totals + held-out + discoveries scanned.
//
// Rows are derived from the `by_signal_per_area` map when present
// (the worker writes it whenever it could attribute examples to an
// analysis area); falls back to the per-method aggregate counts.

const METHOD_TOKENS = {
  SFT: { bg: 'var(--db-blue-bg)',  color: 'var(--db-blue-text)' },
  DPO: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
  KTO: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
} as const;

// methodCountFromStats returns the per-method aggregate count from
// DatasetStats for a given method ("SFT" / "DPO" / "KTO").
function methodCountFromStats(method: 'SFT' | 'DPO' | 'KTO', stats: DatasetStats): number {
  switch (method) {
    case 'SFT': return stats.sft_count;
    case 'DPO': return stats.dpo_count;
    case 'KTO': return stats.kto_count;
  }
}

// signalRowCount returns the per-signal count from
// `stats.by_signal_per_area` when the worker wrote one, or `null`
// to mean "we can't attribute counts to this signal" — the table
// renders `—` in that case rather than fabricating an approximation.
// Earlier drafts divided the per-method total across selected signals
// to estimate per-signal rows; that misleads users when multiple
// signals share a method, so honest "we don't know" beats a
// plausible-looking but wrong number.
function signalRowCount(signal: SignalType, stats: DatasetStats): number | null {
  const perArea = stats.by_signal_per_area ?? {};
  let total = 0;
  let foundAny = false;
  for (const k of Object.keys(perArea)) {
    if (k.startsWith(`${signal}:`)) {
      total += perArea[k];
      foundAny = true;
    }
  }
  return foundAny ? total : null;
}

// hasPerSignalBreakdown reports whether the worker emitted any
// signal-keyed entries in by_signal_per_area. When false, the
// preview table groups by METHOD rather than by SIGNAL — at least
// every row in that fallback has an exact, defensible count.
function hasPerSignalBreakdown(stats: DatasetStats): boolean {
  const perArea = stats.by_signal_per_area ?? {};
  for (const k of Object.keys(perArea)) {
    if (k.includes(':')) return true;
  }
  return false;
}

export function SignalsPreviewTable({
  stats,
  heldOut,
  scanned,
  selectedSignals,
}: {
  stats: DatasetStats;
  heldOut: number;
  scanned: number;
  selectedSignals: SignalType[];
}) {
  // Render every selected signal as its own row, even when its
  // count is zero — gives the customer immediate feedback when a
  // signal contributes nothing. When the worker didn't emit a
  // per-signal breakdown (older builds), the table groups by
  // METHOD instead so each row carries an exact count.
  const total = stats.sft_count + stats.dpo_count + stats.kto_count;
  const perSignal = hasPerSignalBreakdown(stats);
  return (
    <div data-testid="signals-preview-table">
      <FineTuningTable
        headers={
          <>
            <Th>{perSignal ? 'Signal' : 'Method'}</Th>
            <Th width="80px">Method</Th>
            <Th align="right">Examples</Th>
          </>
        }
      >
        {perSignal
          ? ALL_SIGNALS.filter((s) => selectedSignals.includes(s)).map((s) => {
              const method = SIGNAL_METHODS[s];
              const desc = SIGNAL_DESCRIPTIONS[s];
              const tokens = METHOD_TOKENS[method];
              const count = signalRowCount(s, stats);
              return (
                <Tr key={s}>
                  <Td>
                    <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--db-text-primary)' }}>
                      {desc.name}
                    </span>
                  </Td>
                  <Td>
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
                  </Td>
                  <Td numeric>{count === null ? '—' : count.toLocaleString()}</Td>
                </Tr>
              );
            })
          : (['SFT', 'DPO', 'KTO'] as const)
              .filter((m) => methodCountFromStats(m, stats) > 0 || selectedSignals.some((s) => SIGNAL_METHODS[s] === m))
              .map((m) => {
                const tokens = METHOD_TOKENS[m];
                return (
                  <Tr key={m}>
                    <Td>
                      <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--db-text-primary)' }}>
                        {m === 'SFT' ? 'Supervised examples' : m === 'DPO' ? 'Preference pairs' : 'Binary-feedback examples'}
                      </span>
                    </Td>
                    <Td>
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
                        {m}
                      </span>
                    </Td>
                    <Td numeric>{methodCountFromStats(m, stats).toLocaleString()}</Td>
                  </Tr>
                );
              })}
      </FineTuningTable>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 16,
          fontSize: 12,
          color: 'var(--db-text-secondary)',
        }}
      >
        <span>
          <span style={{ color: 'var(--db-text-tertiary)' }}>Total examples:</span>{' '}
          <b style={{ color: 'var(--db-text-primary)', fontVariantNumeric: 'tabular-nums' }}>
            {total.toLocaleString()}
          </b>
        </span>
        <span>
          <span style={{ color: 'var(--db-text-tertiary)' }}>Held out for evaluation:</span>{' '}
          <b style={{ color: 'var(--db-text-primary)', fontVariantNumeric: 'tabular-nums' }}>
            {heldOut.toLocaleString()}
          </b>
        </span>
        <span>
          <span style={{ color: 'var(--db-text-tertiary)' }}>Discoveries scanned:</span>{' '}
          <b style={{ color: 'var(--db-text-primary)', fontVariantNumeric: 'tabular-nums' }}>
            {scanned.toLocaleString()}
          </b>
        </span>
      </div>
    </div>
  );
}
