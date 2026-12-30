'use client';

// CalibrationStep is step 2: the real content. It shows a few of this
// deployment's actual insights, recommendations, open clarifying questions and
// example Ask questions, and asks only "is this your area?".
//
// Two people with the same job title are supposed to answer differently, and
// the offered set is diversified across analysis areas server-side so that is
// possible. Nothing here is invented: when there is nothing real to show, the
// step says which of the four reasons applies and is skipped.
//
// The analysis area is NOT shown. It is the server's grouping key, not a facet
// the person answering recognises — "sales-channel-quality" next to a sentence
// they can already read is internal vocabulary on screen. It still does its
// work, one layer down, choosing which five of these they see.

import { useMemo } from 'react';
import {
  Alert, Card, Group, Progress, SegmentedControl, Stack, Text,
} from '@mantine/core';
import {
  IconBulb, IconHelpCircle, IconInfoCircle, IconSparkles, IconTargetArrow,
} from '@tabler/icons-react';
import {
  PICK_KIND_TITLES,
  VERDICT_OPTIONS,
  answeredCount,
  calibrationGroups,
  calibrationMessage,
  withVerdict,
  type CalibrationSet,
  type Pick,
  type PickKind,
  type Verdict,
} from '@/lib/user-profile-api';

// What a chosen answer looks like. "Mine" is the only one that earns colour:
// it is the answer that puts something INTO the profile, and a screen where
// every state shouts is a screen where none of them do.
const VERDICT_TINT: Record<Verdict, { indicator: string; label: string; accent: string }> = {
  relevant: {
    indicator: 'var(--db-green-bg, #E1F5EE)',
    label: 'var(--db-green-text, #0F6E56)',
    accent: 'var(--db-green-text, #0F6E56)',
  },
  // Answered-but-not-mine still has to READ as answered. At the token's own
  // border grey it did not: four rows into the list you could not tell a "Not
  // mine" from one nobody had touched.
  not_my_area: {
    indicator: 'var(--db-bg-hover, #eeeee9)',
    label: 'var(--db-text-secondary, #6b6b6b)',
    accent: 'var(--db-text-tertiary, #999999)',
  },
  skipped: {
    indicator: 'var(--db-bg-hover, #eeeee9)',
    label: 'var(--db-text-tertiary, #999999)',
    accent: 'var(--db-border-strong, rgba(0,0,0,0.15))',
  },
};

// One colour and one icon per kind, from the dashboard's own token palette
// rather than a second one invented here. The point is navigation: four groups
// of five rows is a long scroll, and the eye needs a landmark that is not more
// bold text.
const KIND_META: Record<PickKind, {
  title: string;
  Icon: typeof IconBulb;
  bg: string;
  fg: string;
}> = {
  insight: {
    title: PICK_KIND_TITLES.insight,
    Icon: IconBulb,
    bg: 'var(--db-blue-bg, #E6F1FB)',
    fg: 'var(--db-blue-text, #185FA5)',
  },
  recommendation: {
    title: PICK_KIND_TITLES.recommendation,
    Icon: IconTargetArrow,
    bg: 'var(--db-green-bg, #E1F5EE)',
    fg: 'var(--db-green-text, #0F6E56)',
  },
  question: {
    title: PICK_KIND_TITLES.question,
    Icon: IconHelpCircle,
    bg: 'var(--db-amber-bg, #FAEEDA)',
    fg: 'var(--db-amber-text, #854F0B)',
  },
  ask_question: {
    title: PICK_KIND_TITLES.ask_question,
    Icon: IconSparkles,
    bg: 'var(--db-purple-bg, #EEEDFE)',
    fg: 'var(--db-purple-text, #534AB7)',
  },
};

export interface CalibrationStepProps {
  set: CalibrationSet;
  picks: Pick[];
  onChange: (picks: Pick[]) => void;
}

export function CalibrationStep({ set, picks, onChange }: CalibrationStepProps) {
  const groups = useMemo(() => calibrationGroups(set), [set]);
  const total = useMemo(() => groups.reduce((n, g) => n + g.rows.length, 0), [groups]);

  const answered = useMemo(() => answeredCount(groups, picks), [groups, picks]);

  if (!set.available) {
    return (
      <Alert
        variant="light"
        color="blue"
        icon={<IconInfoCircle size={18} />}
        data-testid="calibration-unavailable"
      >
        {calibrationMessage(set.reason)}
      </Alert>
    );
  }

  const verdictFor = (kind: PickKind, ref: string): Verdict | null =>
    picks.find((p) => p.kind === kind && p.ref === ref)?.verdict ?? null;

  const setVerdict = (kind: PickKind, ref: string, verdict: Verdict) => {
    onChange(withVerdict(picks, kind, ref, verdict));
  };

  return (
    <Stack gap="lg">
      <Stack gap={6}>
        <Text size="sm">
          Real findings from{' '}
          <Text span fw={600}>
            {set.project_name || 'your workspace'}
          </Text>
          . Which of these are yours? One tap each, and skip anything you like —
          there are no wrong answers.
        </Text>
        {/* A long list with no sense of an end is the thing that makes a form
            feel like work. The count is the reassurance; the bar is the one
            that reads without being read.
            NOT sticky: the modal's own header is already pinned to the top of
            the scroll container, so a second pinned row either hides behind it
            or covers the title. Measured in the browser, not assumed. */}
        <Group gap="xs" wrap="nowrap" align="center">
          <Progress
            value={total > 0 ? (answered / total) * 100 : 0}
            size="sm"
            radius="xl"
            color={answered === total && total > 0 ? 'teal' : 'dark'}
            style={{ flex: 1 }}
            aria-label="How many findings you have answered"
            data-testid="calibration-progress"
          />
          <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }} data-testid="calibration-progress-label">
            {answered} of {total}
          </Text>
        </Group>
      </Stack>

      {groups.map((g) => {
        const meta = KIND_META[g.kind];
        return (
          <Stack key={g.kind} gap="xs">
            <Group gap={8} align="center" wrap="nowrap">
              <span
                aria-hidden
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 24,
                  height: 24,
                  borderRadius: 'var(--db-radius, 8px)',
                  background: meta.bg,
                  color: meta.fg,
                  flexShrink: 0,
                }}
              >
                <meta.Icon size={15} stroke={2} />
              </span>
              <Text fw={600} size="sm">
                {meta.title}
              </Text>
              <Text size="xs" c="dimmed">
                {g.rows.length}
              </Text>
            </Group>

            {g.rows.map((row) => {
              const verdict = verdictFor(row.kind, row.ref);
              const tint = verdict ? VERDICT_TINT[verdict] : null;
              return (
                <Card
                  key={`${row.kind}:${row.ref}`}
                  withBorder
                  padding="sm"
                  radius="md"
                  style={{
                    // inset, not a real border: a left border would shift the
                    // text sideways the moment somebody answers.
                    boxShadow: tint ? `inset 3px 0 0 ${tint.accent}` : undefined,
                    transition: 'box-shadow 120ms ease',
                  }}
                >
                  <Group justify="space-between" align="center" wrap="nowrap" gap="md">
                    <Text size="sm" style={{ wordBreak: 'break-word', minWidth: 0 }}>
                      {row.label}
                    </Text>
                    <SegmentedControl
                      size="xs"
                      data={VERDICT_OPTIONS}
                      value={verdict ?? ''}
                      onChange={(v) => setVerdict(row.kind, row.ref, v as Verdict)}
                      aria-label={`Is this your area: ${row.label}`}
                      data-testid={`verdict-${row.kind}-${row.ref}`}
                      // The row does not wrap, so without this a long finding
                      // squeezes the control and "Skip" renders as "Sk" — a
                      // choice the person cannot read. Seen in the browser, not
                      // guessed: the labels are short enough that it only bites
                      // on the longest two-line findings.
                      style={{ flexShrink: 0 }}
                      styles={
                        tint
                          ? {
                            indicator: { backgroundColor: tint.indicator },
                            label: { color: tint.label },
                          }
                          : undefined
                      }
                    />
                  </Group>
                </Card>
              );
            })}
          </Stack>
        );
      })}
    </Stack>
  );
}

export default CalibrationStep;
