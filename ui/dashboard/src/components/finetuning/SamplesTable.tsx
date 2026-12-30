'use client';

import { useState } from 'react';
import { Tooltip } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import {
  SampleExample,
  SignalType,
  SIGNAL_DESCRIPTIONS,
  SIGNAL_METHODS,
  ROLE_DESCRIPTIONS,
} from '@/lib/finetuning-api';
import { Th } from '@/components/common/UIComponents';
import { FineTuningTable, Td } from './Table';

// SamplesTable renders the sample-examples preview as a compact
// table with one row per example. Click a row to expand a second
// row showing the full role/content transcript. Replaces the
// stacked vertical-card layout so the Signals step doesn't grow
// into a 10-screen scroll.

const METHOD_TOKENS = {
  SFT: { bg: 'var(--db-blue-bg)',  color: 'var(--db-blue-text)' },
  DPO: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
  KTO: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
} as const;

const ROLE_TOKENS: Record<string, { bg: string; color: string }> = {
  system:    { bg: 'var(--db-bg-muted)',  color: 'var(--db-text-secondary)' },
  user:      { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  assistant: { bg: 'var(--db-green-bg)',  color: 'var(--db-green-text)' },
};

// snippet trims a multi-line content string to a single line for the
// table preview. Replaces newlines with spaces, collapses whitespace,
// then truncates with an ellipsis.
function snippet(s: string, len = 100): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= len) return flat;
  return flat.slice(0, len) + '…';
}

function lineageBits(ex: SampleExample): string {
  const m = ex._metadata ?? {};
  const bits: string[] = [];
  if (typeof m.project_id === 'string')   bits.push(m.project_id.slice(0, 8));
  if (typeof m.discovery_id === 'string') bits.push(`disc ${m.discovery_id.slice(0, 8)}`);
  if (typeof m.step === 'number')         bits.push(`step ${m.step}`);
  if (typeof m.area_id === 'string')      bits.push(m.area_id);
  return bits.length ? bits.join(' · ') : '—';
}

function previewContent(ex: SampleExample): string {
  // Show the last assistant turn when present (the target answer);
  // fall back to the last user turn so the row isn't blank for
  // examples that haven't reached an assistant turn yet.
  for (let i = ex.messages.length - 1; i >= 0; i--) {
    if (ex.messages[i].role === 'assistant') return snippet(ex.messages[i].content);
  }
  for (let i = ex.messages.length - 1; i >= 0; i--) {
    if (ex.messages[i].role === 'user') return snippet(ex.messages[i].content);
  }
  return '—';
}

export function SamplesTable({
  samples,
  totalCount,
}: {
  samples: SampleExample[];
  totalCount: number;
}) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set([0]));
  const toggle = (i: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <div data-testid="samples-table">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          marginBottom: 6,
        }}
      >
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--db-text-primary)' }}>
          Sample examples
        </span>
        <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>
          Showing {samples.length} of {totalCount.toLocaleString()} total · click a row to expand
        </span>
      </div>
      <div style={{ fontSize: 11, color: 'var(--db-text-tertiary)', marginBottom: 8 }}>
        Each row is one training example. <b>system</b> sets the model&apos;s context,{' '}
        <b>user</b> is the question or instruction, <b>assistant</b> is the target answer.
      </div>
      <FineTuningTable
        headers={
          <>
            <Th width="32px"> </Th>
            <Th>Signal</Th>
            <Th>Source</Th>
            <Th>Target preview</Th>
          </>
        }
      >
        {samples.map((ex, i) => {
          const signal = ex._metadata?.source as SignalType | undefined;
          const method = signal ? SIGNAL_METHODS[signal] : undefined;
          const tokens = method ? METHOD_TOKENS[method] : undefined;
          const desc = signal ? SIGNAL_DESCRIPTIONS[signal] : undefined;
          const isOpen = expanded.has(i);
          return (
            <SampleRow
              key={i}
              isOpen={isOpen}
              onToggle={() => toggle(i)}
              signalLabel={desc?.name ?? 'example'}
              methodChip={
                method && tokens ? (
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      letterSpacing: '0.5px',
                      padding: '1px 5px',
                      borderRadius: 'var(--db-radius)',
                      background: tokens.bg,
                      color: tokens.color,
                      marginRight: 6,
                    }}
                  >
                    {method}
                  </span>
                ) : null
              }
              lineage={lineageBits(ex)}
              preview={previewContent(ex)}
              ex={ex}
            />
          );
        })}
      </FineTuningTable>
    </div>
  );
}

// SampleRow renders one example's collapsed row plus, when open,
// a second row containing the full role/content transcript.
function SampleRow({
  isOpen,
  onToggle,
  signalLabel,
  methodChip,
  lineage,
  preview,
  ex,
}: {
  isOpen: boolean;
  onToggle: () => void;
  signalLabel: string;
  methodChip: React.ReactNode;
  lineage: string;
  preview: string;
  ex: SampleExample;
}) {
  return (
    <>
      <tr
        // The row is clickable for pointer convenience, but the
        // keyboard-accessible affordance is the chevron <button> in
        // the first cell — it carries `aria-expanded` and is
        // tab-focusable. aria-rowindex isn't used because the
        // FineTuningTable doesn't expose a grid role; assistive
        // tech treats this as a regular table row with an
        // expandable trigger inside the first cell.
        style={{ borderBottom: isOpen ? 'none' : '1px solid var(--db-border-default)', cursor: 'pointer' }}
        onClick={onToggle}
        onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
      >
        <Td>
          <button
            type="button"
            onClick={(e) => {
              // Stop the synthetic event from bubbling to the <tr>'s
              // onClick — without this the toggle fires twice and the
              // row visibly snaps shut again.
              e.stopPropagation();
              onToggle();
            }}
            aria-expanded={isOpen}
            aria-label={isOpen ? 'Collapse transcript' : 'Expand transcript'}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'transparent',
              border: 'none',
              padding: 4,
              margin: -4,
              cursor: 'pointer',
              color: 'var(--db-text-secondary)',
              borderRadius: 'var(--db-radius)',
            }}
          >
            {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          </button>
        </Td>
        <Td nowrap>
          {methodChip}
          <span style={{ fontSize: 13, color: 'var(--db-text-primary)' }}>{signalLabel}</span>
        </Td>
        <Td>
          <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{lineage}</span>
        </Td>
        <Td>
          <span style={{ fontSize: 12, color: 'var(--db-text-secondary)' }}>{preview}</span>
        </Td>
      </tr>
      {isOpen && (
        <tr style={{ borderBottom: '1px solid var(--db-border-default)' }}>
          <td colSpan={4} style={{ padding: 12, background: 'var(--db-bg-muted)' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ex.messages.map((m, j) => {
                const rt = ROLE_TOKENS[m.role] ?? { bg: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)' };
                const help = ROLE_DESCRIPTIONS[m.role];
                const chip = (
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      letterSpacing: '0.5px',
                      textTransform: 'uppercase',
                      padding: '2px 6px',
                      borderRadius: 'var(--db-radius)',
                      background: rt.bg,
                      color: rt.color,
                      cursor: help ? 'help' : 'default',
                    }}
                  >
                    {m.role}
                  </span>
                );
                return (
                  <div key={j}>
                    <div style={{ marginBottom: 4 }}>
                      {help ? <Tooltip label={help} multiline w={260}>{chip}</Tooltip> : chip}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        whiteSpace: 'pre-wrap',
                        fontFamily: 'var(--mantine-font-family-monospace, monospace)',
                        background: 'var(--db-bg-white)',
                        padding: '8px 10px',
                        border: '1px solid var(--db-border-default)',
                        borderRadius: 'var(--db-radius)',
                        color: 'var(--db-text-primary)',
                        maxHeight: 200,
                        overflowY: 'auto',
                        overflowX: 'auto',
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
          </td>
        </tr>
      )}
    </>
  );
}
