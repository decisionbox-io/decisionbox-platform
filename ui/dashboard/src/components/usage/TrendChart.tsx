'use client';

// One measure over the chosen range, one bar per day or week (#539). A single
// series: one hue, no legend (the heading names it), thin columns with rounded
// data ends on the baseline, a recessive grid, and a per-bar tooltip. A table
// of the same numbers sits behind a toggle for anyone who cannot read the
// chart.

import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Button, Table } from '@mantine/core';
import type { UsagePoint } from '@/lib/usage-api';
import { formatDuration, toHours } from '@/components/usage/format';

export type TrendMeasure = 'active_people' | 'questions' | 'charts' | 'reports' | 'seconds_active';

// One series, so one hue: the dashboard's blue token.
const SERIES_COLOR = 'var(--db-blue-text)';
const CHART_HEIGHT = 240;

function bucketLabel(iso: string, bucket: 'day' | 'week'): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return bucket === 'week' ? `Week of ${day}` : day;
}

function value(p: UsagePoint, m: TrendMeasure): number {
  return m === 'seconds_active' ? toHours(p.seconds_active) : p[m];
}

function display(p: UsagePoint, m: TrendMeasure): string {
  return m === 'seconds_active' ? formatDuration(p.seconds_active) : p[m].toLocaleString();
}

export default function TrendChart({
  series, measure, bucket, label,
}: {
  series: UsagePoint[];
  measure: TrendMeasure;
  bucket: 'day' | 'week';
  label: string;
}) {
  const [asTable, setAsTable] = useState(false);
  const data = series.map((p) => ({ name: bucketLabel(p.start, bucket), v: value(p, measure), point: p }));

  return (
    <div data-testid="usage-trend">
      {asTable ? (
        <Table striped withTableBorder fz="sm" data-testid="usage-trend-table">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{bucket === 'week' ? 'Week' : 'Day'}</Table.Th>
              <Table.Th style={{ textAlign: 'right' }}>{label}</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {data.map((d) => (
              <Table.Tr key={d.point.start}>
                <Table.Td>{d.name}</Table.Td>
                <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{display(d.point, measure)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      ) : (
        <div style={{ width: '100%', height: CHART_HEIGHT }} role="img" aria-label={`${label} per ${bucket}`}>
          <ResponsiveContainer>
            <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap={2}>
              <CartesianGrid vertical={false} stroke="var(--db-border-default)" />
              <XAxis
                dataKey="name"
                tickLine={false}
                axisLine={{ stroke: 'var(--db-border-strong)' }}
                tick={{ fontSize: 11, fill: 'var(--db-text-secondary)' }}
                interval="preserveStartEnd"
                minTickGap={16}
              />
              <YAxis
                allowDecimals={measure === 'seconds_active'}
                tickLine={false}
                axisLine={false}
                width={40}
                tick={{ fontSize: 11, fill: 'var(--db-text-secondary)' }}
                tickFormatter={(n: number) => (measure === 'seconds_active' ? `${Number(n.toFixed(1))} h` : String(n))}
              />
              <Tooltip
                cursor={{ fill: 'var(--db-bg-muted)' }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const row = payload[0].payload as (typeof data)[number];
                  return (
                    <div style={{
                      background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
                      borderRadius: 6, padding: '6px 10px', fontSize: 12, color: 'var(--db-text-primary)',
                    }}>
                      <div style={{ color: 'var(--db-text-secondary)' }}>{row.name}</div>
                      <div style={{ fontWeight: 600 }}>{label}: {display(row.point, measure)}</div>
                    </div>
                  );
                }}
              />
              <Bar dataKey="v" fill={SERIES_COLOR} radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
      <Button size="compact-xs" variant="subtle" mt={6} onClick={() => setAsTable((t) => !t)}>
        {asTable ? 'Show as chart' : 'Show as table'}
      </Button>
    </div>
  );
}
