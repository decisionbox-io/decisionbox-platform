'use client';

// The card body for the two analysis-area proposal types. It is what somebody
// reads before approving a change to the Playbook a discovery run executes, so
// it shows the whole area — and, for a rewrite, what it looked like before.
//
// A merge gets its own block, named and listed: it is the only destructive
// operation in the feature, and the areas it removes have to be visible in the
// thing being approved rather than inferable from the title.

import { useState } from 'react';
import { Badge, Button, Group, Stack, Text } from '@mantine/core';
import { IconChevronDown, IconChevronRight, IconTrash } from '@tabler/icons-react';
import { Proposal } from '@/lib/ask-api';
import { bsonToPlain } from '@/lib/bson';

export interface AnalysisArea {
  id: string;
  name: string;
  description?: string;
  keywords?: string[];
  priority?: number;
  prompt?: string;
}

interface AreaPayload {
  pack_slug?: string;
  datasource_id?: string;
  bucket?: string;
  edit?: boolean;
  area?: AnalysisArea;
  before?: AnalysisArea;
  removed?: AnalysisArea[];
}

// readAreaPayload pulls the typed shape out of the proposal's generic payload.
// It goes through bsonToPlain because a payload that has been persisted and
// re-read arrives with its nested documents in the driver's ordered-pair
// shape, not as objects.
export function readAreaPayload(p: Proposal): AreaPayload {
  const plain = bsonToPlain(p.payload) as Record<string, unknown> | null;
  if (!plain || typeof plain !== 'object') return {};
  return plain as AreaPayload;
}

export interface AnalysisAreaProposalBodyProps {
  proposal: Proposal;
}

export default function AnalysisAreaProposalBody({ proposal }: AnalysisAreaProposalBodyProps) {
  const [promptOpen, setPromptOpen] = useState(false);
  const payload = readAreaPayload(proposal);
  const area = payload.area;
  if (!area || !area.id) return null;

  const before = payload.before;
  const removed = payload.removed ?? [];
  const lines = before ? diffLines(before.prompt ?? '', area.prompt ?? '') : [];

  return (
    <Stack gap={8} data-testid="analysis-area-proposal-body">
      <Group gap={6} wrap="wrap">
        <Badge variant="light" color="gray" size="sm">{area.id}</Badge>
        {typeof area.priority === 'number' && (
          <Badge variant="light" color="blue" size="sm">priority {area.priority}</Badge>
        )}
        {payload.bucket && payload.bucket !== 'base' && (
          <Badge variant="light" color="violet" size="sm">{payload.bucket}</Badge>
        )}
        {payload.datasource_id && (
          <Badge variant="outline" color="gray" size="sm">{payload.datasource_id}</Badge>
        )}
      </Group>

      {before && (
        <FieldChange label="Name" before={before.name} after={area.name} />
      )}
      {before && (before.keywords || []).join(', ') !== (area.keywords || []).join(', ') && (
        <FieldChange label="Keywords" before={(before.keywords || []).join(', ')} after={(area.keywords || []).join(', ')} />
      )}
      {before && before.priority !== area.priority && (
        <FieldChange label="Priority" before={String(before.priority ?? '')} after={String(area.priority ?? '')} />
      )}

      {removed.length > 0 && (
        <div data-testid="analysis-area-removals" style={{
          border: '1px solid var(--db-border-default)', borderRadius: 6,
          background: 'var(--db-red-bg)', padding: '8px 10px',
        }}>
          <Group gap={6} mb={4}>
            <IconTrash size={13} />
            <Text size="xs" fw={600} c="var(--db-red-text)">
              These areas are removed from the Playbook
            </Text>
          </Group>
          <Stack gap={2}>
            {removed.map(r => (
              <Text key={r.id} size="xs" c="var(--db-red-text)">
                {r.name || r.id} <span style={{ opacity: 0.7 }}>({r.id})</span>
              </Text>
            ))}
          </Stack>
        </div>
      )}

      <Button
        variant="subtle"
        size="compact-xs"
        onClick={() => setPromptOpen(o => !o)}
        leftSection={promptOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
        data-testid="analysis-area-prompt-toggle"
      >
        {promptOpen ? 'Hide the analysis prompt' : before ? 'Show the analysis prompt (changed lines)' : 'Show the analysis prompt'}
      </Button>

      {promptOpen && (
        <div data-testid="analysis-area-prompt" style={{
          maxHeight: 320, overflowY: 'auto', fontFamily: 'var(--db-font-mono, monospace)',
          fontSize: 11, lineHeight: 1.5, border: '1px solid var(--db-border-default)',
          borderRadius: 6, padding: '8px 10px', background: 'var(--db-bg-muted)',
          whiteSpace: 'pre-wrap',
        }}>
          {before
            ? lines.map((l, i) => (
              <div key={i} style={{
                background: l.kind === 'added' ? 'var(--db-green-bg)'
                  : l.kind === 'removed' ? 'var(--db-red-bg)' : 'transparent',
                color: l.kind === 'removed' ? 'var(--db-red-text)' : 'inherit',
                textDecoration: l.kind === 'removed' ? 'line-through' : 'none',
              }}>
                {l.kind === 'added' ? '+ ' : l.kind === 'removed' ? '- ' : '  '}{l.text || ' '}
              </div>
            ))
            : area.prompt}
        </div>
      )}
    </Stack>
  );
}

function FieldChange({ label, before, after }: { label: string; before: string; after: string }) {
  if (before === after) return null;
  return (
    <Group gap={6} wrap="nowrap" align="flex-start">
      <Text size="xs" c="dimmed" style={{ minWidth: 64 }}>{label}</Text>
      <Text size="xs" style={{ textDecoration: 'line-through', opacity: 0.7 }}>{before || '—'}</Text>
      <Text size="xs">→</Text>
      <Text size="xs" fw={600}>{after || '—'}</Text>
    </Group>
  );
}

type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string };

// diffLines is a line-level diff by longest common subsequence.
//
// Line-level rather than word-level because an analysis prompt is a structured
// document — headings, a query-results placeholder, a JSON output block — and
// what a reviewer needs to see is which of those moved. A word diff of a
// rewritten paragraph is noise.
//
// Bounded: a prompt runs to thousands of characters, and an LCS table is
// quadratic. Past the cap the two versions are shown whole rather than diffed,
// which is honest about what is being shown instead of silently diffing a
// truncated copy.
export function diffLines(before: string, after: string, maxLines = 400): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length > maxLines || b.length > maxLines) {
    return [
      ...a.map((text): DiffLine => ({ kind: 'removed', text })),
      ...b.map((text): DiffLine => ({ kind: 'added', text })),
    ];
  }

  // lcs[i][j] = length of the longest common subsequence of a[i:] and b[j:].
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: 'removed', text: a[i] });
      i++;
    } else {
      out.push({ kind: 'added', text: b[j] });
      j++;
    }
  }
  while (i < a.length) out.push({ kind: 'removed', text: a[i++] });
  while (j < b.length) out.push({ kind: 'added', text: b[j++] });
  return out;
}
