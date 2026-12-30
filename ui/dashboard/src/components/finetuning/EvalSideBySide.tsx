'use client';

import { Fragment } from 'react';
import { Badge, Card, Code, Grid, Group, Stack, Text, Title } from '@mantine/core';
import { Evaluation, SignalMetrics, SignalScores } from '@/lib/finetuning-api';

// EvalSideBySide renders the held-out evaluation card on the Job
// detail page. The card has two parts: a per-signal metric stack
// (one block per signal type with base/tuned/Δ for the metrics
// that signal type measures) and the sample-pair side-by-side
// inspector.
//
// Signal-specific metrics:
//   - SQL signals (sft_exploration, dpo_sql_fix): valid_sql
//   - Analysis signals (sft_analysis, sft_recommendation): schema_valid
//   - Ask signal (sft_ask): quality (LLM-judge, 1-5 rubric → [0,1])
//
// Numeric format: held-out metrics are rates in [0,1], so always
// three decimals. The Δ column colour-codes positive (green),
// negative (red), zero (dimmed) to make regressions jump.
function fmt(v: number | undefined): string {
  if (v === undefined || Number.isNaN(v)) return '—';
  return v.toFixed(3);
}

// signalLabel maps the internal SignalType slug onto a short
// human-readable label for the UI. Falls back to the raw slug if
// a new signal lands before the dashboard knows about it — better
// than swallowing the data.
function signalLabel(s: string): string {
  switch (s) {
    case 'sft_exploration': return 'Exploration (SQL)';
    case 'sft_analysis': return 'Analysis (JSON)';
    case 'sft_recommendation': return 'Recommendation (JSON)';
    case 'sft_ask': return 'Ask (free-form)';
    case 'dpo_sql_fix': return 'SQL fix (DPO)';
    case 'kto_feedback': return 'Feedback (KTO)';
    default: return s;
  }
}

// metricsFor returns the (key, base, tuned) rows to render for a
// given signal type. Keeps the row set tight to what the signal
// actually measures so the card doesn't render empty cells.
function metricsFor(sig: string, base: SignalScores, tuned: SignalScores): { key: string; label: string; base?: number; tuned?: number }[] {
  switch (sig) {
    case 'sft_exploration':
    case 'dpo_sql_fix':
      return [{ key: 'valid_sql', label: 'Valid SQL', base: base.valid_sql, tuned: tuned.valid_sql }];
    case 'sft_analysis':
    case 'sft_recommendation':
      return [{ key: 'schema_valid', label: 'JSON valid', base: base.schema_valid, tuned: tuned.schema_valid }];
    case 'sft_ask':
      return [
        { key: 'quality', label: 'Quality (LLM judge)', base: base.quality, tuned: tuned.quality },
      ];
    default:
      return [];
  }
}

// DELTA_EPSILON gates the sign/colour decision below the value
// the metric grid actually displays (3 decimal places via fmt()).
// Without it, raw float noise like 0.00037 would render as a green
// "+0.000" or red "-0.000" — confusing the reader. Any delta with
// |delta| < epsilon is treated as zero / dimmed.
const DELTA_EPSILON = 0.0005;

function PerSignalCard({ sm }: { sm: SignalMetrics }) {
  const rows = metricsFor(sm.signal_type, sm.base, sm.tuned);
  return (
    <Card withBorder radius="sm" p="md" data-testid={`per-signal-${sm.signal_type}`}>
      <Group justify="space-between" mb="sm" wrap="nowrap">
        <Title order={6}>{signalLabel(sm.signal_type)}</Title>
        <Group gap="xs">
          <Badge color="gray" variant="light">{sm.sample_count} sample{sm.sample_count === 1 ? '' : 's'}</Badge>
          <Badge color={sm.tuned_wins > sm.base_wins ? 'green' : sm.base_wins > sm.tuned_wins ? 'red' : 'gray'} variant="light">
            tuned {sm.tuned_wins} / base {sm.base_wins} / ties {sm.ties}
          </Badge>
        </Group>
      </Group>
      {rows.length === 0 ? (
        // Unknown / future signal type — metricsFor() returns an
        // empty row set rather than guess at which scorer applies.
        // Render an empty-state inside the card instead of a
        // headers-only grid that looks broken.
        <Text size="sm" c="dimmed" data-testid="no-metrics-defined">
          No metrics defined for this signal type yet. Upgrade the dashboard to surface them.
        </Text>
      ) : (
        <Grid>
          <Grid.Col span={3}><Text size="xs" c="dimmed">Metric</Text></Grid.Col>
          <Grid.Col span={3}><Text size="xs" c="dimmed">Base</Text></Grid.Col>
          <Grid.Col span={3}><Text size="xs" c="dimmed">Tuned</Text></Grid.Col>
          <Grid.Col span={3}><Text size="xs" c="dimmed">Δ</Text></Grid.Col>
          {rows.map((r) => {
            const delta = (typeof r.base === 'number' && typeof r.tuned === 'number') ? r.tuned - r.base : undefined;
            // Snap deltas below display precision to zero so the
            // sign/colour decision matches what the user actually
            // reads in fmt(delta).
            const effective = delta === undefined ? undefined : Math.abs(delta) < DELTA_EPSILON ? 0 : delta;
            const deltaColor = effective !== undefined && effective > 0 ? 'green' : effective !== undefined && effective < 0 ? 'red' : 'dimmed';
            return (
              <Fragment key={r.key}>
                <Grid.Col span={3}><Text size="sm">{r.label}</Text></Grid.Col>
                <Grid.Col span={3}><Code>{fmt(r.base)}</Code></Grid.Col>
                <Grid.Col span={3}><Code>{fmt(r.tuned)}</Code></Grid.Col>
                <Grid.Col span={3}>
                  <Text size="sm" c={deltaColor}>
                    {effective === undefined ? '—' : (effective > 0 ? '+' : '') + fmt(effective)}
                  </Text>
                </Grid.Col>
              </Fragment>
            );
          })}
        </Grid>
      )}
    </Card>
  );
}

export function EvalSideBySide({ ev }: { ev: Evaluation }) {
  const perSignal = ev.per_signal ?? [];

  return (
    <Stack gap="md" data-testid="eval-card">
      <Stack gap={4}>
        <Title order={5}>Held-out metrics (scored {ev.scored_count} of {ev.held_out_count} examples)</Title>
        <Text size="xs" c="dimmed">Base: <Code>{ev.base_model}</Code> · Tuned: <Code>{ev.tuned_model}</Code></Text>
      </Stack>

      {perSignal.length === 0 ? (
        <Card withBorder radius="sm" p="md">
          <Text size="sm" c="dimmed">No per-signal metrics recorded.</Text>
        </Card>
      ) : (
        <Stack gap="sm">
          {perSignal.map((sm) => (
            <PerSignalCard key={sm.signal_type} sm={sm} />
          ))}
        </Stack>
      )}

      {ev.sample_pairs && ev.sample_pairs.length > 0 && (
        <Card withBorder radius="sm" p="md">
          <Title order={5} mb="sm">Sample pairs (base vs tuned)</Title>
          <Stack gap="md">
            {ev.sample_pairs.map((p, i) => (
              <Card key={i} withBorder radius="sm" p="sm" data-testid={`eval-pair-${i}`}>
                <Text size="xs" fw={600} mb={4}>Prompt</Text>
                <Text size="xs" mb="sm" style={{ whiteSpace: 'pre-wrap' }}>{p.prompt}</Text>
                <Grid>
                  <Grid.Col span={6}>
                    <Text size="xs" fw={600} c="dimmed" tt="uppercase" mb={2}>Base output</Text>
                    <Text size="xs" style={{
                      whiteSpace: 'pre-wrap',
                      fontFamily: 'var(--mantine-font-family-monospace, monospace)',
                      maxHeight: 180,
                      overflowY: 'auto',
                    }}>{p.base_output}</Text>
                  </Grid.Col>
                  <Grid.Col span={6}>
                    <Text size="xs" fw={600} c="dimmed" tt="uppercase" mb={2}>Tuned output</Text>
                    <Text size="xs" style={{
                      whiteSpace: 'pre-wrap',
                      fontFamily: 'var(--mantine-font-family-monospace, monospace)',
                      maxHeight: 180,
                      overflowY: 'auto',
                    }}>{p.tuned_output}</Text>
                  </Grid.Col>
                </Grid>
                {p.judge_note && (
                  <Text size="xs" c="dimmed" mt="xs">Judge: {p.judge_note}</Text>
                )}
              </Card>
            ))}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}
