'use client';

// The Usage page's overview (#539): one row of headline numbers, each against
// the previous period of the same length, and the trend of one chosen measure.

import { useState } from 'react';
import dynamic from 'next/dynamic';
import { SegmentedControl, Group, Text } from '@mantine/core';
import { IconArrowDownRight, IconArrowUpRight, IconMinus } from '@tabler/icons-react';
import type { UsageOverview as Overview, UsageTotals } from '@/lib/usage-api';
import { formatDelta, formatDuration, type Delta } from '@/components/usage/format';
import type { TrendMeasure } from '@/components/usage/TrendChart';

const TrendChart = dynamic(() => import('@/components/usage/TrendChart'), { ssr: false });

interface Tile {
  key: keyof UsageTotals;
  label: string;
  hint: string;
  format?: (n: number) => string;
}

const TILES: Tile[] = [
  { key: 'active_people', label: 'Active people', hint: 'Spent time in DecisionBox or asked a question' },
  { key: 'questions', label: 'Questions asked', hint: 'Questions sent in Ask' },
  { key: 'charts', label: 'Charts', hint: 'Charts Ask drew in its answers' },
  { key: 'reports', label: 'Reports', hint: 'Documents generated from Ask' },
  { key: 'summaries_read', label: 'Summaries read', hint: 'Executive summaries someone spent real time on' },
  { key: 'seconds_active', label: 'Time spent', hint: 'Active time, idle tabs not counted', format: formatDuration },
];

const MEASURES: { value: TrendMeasure; label: string }[] = [
  { value: 'active_people', label: 'Active people' },
  { value: 'questions', label: 'Questions' },
  { value: 'charts', label: 'Charts' },
  { value: 'reports', label: 'Reports' },
  { value: 'seconds_active', label: 'Time spent' },
];

function DeltaLine({ delta }: { delta: Delta }) {
  const Icon = delta.direction === 'up' ? IconArrowUpRight : delta.direction === 'down' ? IconArrowDownRight : IconMinus;
  return (
    <Group gap={4} wrap="nowrap" style={{ color: 'var(--db-text-secondary)', fontSize: 12 }}>
      {delta.direction !== 'new' && <Icon size={12} aria-hidden />}
      <span>{delta.text}</span>
    </Group>
  );
}

/**
 * The headline numbers. `previous` adds the change against the previous
 * period; `keys` limits which tiles show (a single person has no "active
 * people").
 */
export function StatTiles({
  totals, previous, keys,
}: {
  totals: UsageTotals;
  previous?: UsageTotals;
  keys?: (keyof UsageTotals)[];
}) {
  const tiles = keys ? TILES.filter((t) => keys.includes(t.key)) : TILES;
  return (
    <div
      data-testid="usage-tiles"
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))',
        gap: 12,
      }}
    >
      {tiles.map((t) => (
        <div
          key={t.key}
          title={t.hint}
          style={{
            background: 'var(--db-bg-white)',
            border: '1px solid var(--db-border-default)',
            borderRadius: 'var(--db-radius-lg)',
            padding: '14px 16px',
          }}
        >
          <Text size="xs" c="dimmed" fw={500}>{t.label}</Text>
          <Text fw={600} style={{ fontSize: 26, lineHeight: 1.2, margin: '4px 0', fontVariantNumeric: 'tabular-nums' }} data-testid={`tile-${t.key}`}>
            {t.format ? t.format(totals[t.key]) : totals[t.key].toLocaleString()}
          </Text>
          {previous && <DeltaLine delta={formatDelta(totals[t.key], previous[t.key])} />}
        </div>
      ))}
    </div>
  );
}

export default function UsageOverview({ overview, bucket }: { overview: Overview; bucket: 'day' | 'week' }) {
  const [measure, setMeasure] = useState<TrendMeasure>('active_people');
  const label = MEASURES.find((m) => m.value === measure)?.label ?? '';
  return (
    <>
      <StatTiles totals={overview.totals} previous={overview.previous} />
      <div
        style={{
          background: 'var(--db-bg-white)',
          border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius-lg)',
          padding: 16,
        }}
      >
        <Group justify="space-between" mb="sm" wrap="wrap" gap="sm" style={{ minWidth: 0 }}>
          <Text fw={600} size="sm">{label} per {bucket === 'week' ? 'week' : 'day'}</Text>
          <div style={{ maxWidth: '100%', overflowX: 'auto' }}>
            <SegmentedControl
              size="xs"
              aria-label="Measure"
              value={measure}
              data={MEASURES}
              onChange={(v) => setMeasure(v as TrendMeasure)}
            />
          </div>
        </Group>
        <TrendChart series={overview.series} measure={measure} bucket={bucket} label={label} />
      </div>
    </>
  );
}
