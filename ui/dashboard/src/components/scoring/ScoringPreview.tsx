'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Alert, Button, Collapse, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core';
import { IconArrowDown, IconArrowUp } from '@tabler/icons-react';
import { priorityMeta } from '@/components/scoring/priorityMeta';
import type { MovedInsight, ScoringPreview as Preview } from '@/lib/insight-scoring-api';

// The top priority tier, named as every priority badge names it.
const TOP_TIER = 'critical';

function MovedList({ projectId, discoveryId, title, items, up }: {
  projectId: string;
  discoveryId: string;
  title: string;
  items: MovedInsight[];
  up: boolean;
}) {
  if (items.length === 0) return null;
  const Icon = up ? IconArrowUp : IconArrowDown;
  return (
    <Stack gap={4} data-testid={up ? 'preview-moved-up' : 'preview-moved-down'}>
      <Text size="sm" fw={500}>{title}</Text>
      {items.map((m) => (
        <Group key={m.id} gap={6} wrap="nowrap">
          <Icon size={14} />
          <Text size="sm" component={Link} href={`/projects/${projectId}/discoveries/${discoveryId}/insights/${m.id}`}>
            {m.name || m.id}
          </Text>
          <Text size="xs" c="dimmed">
            {priorityMeta(m.tier_before).label} → {priorityMeta(m.tier_after).label}
            {m.severity_before !== m.severity_after && ` · severity ${m.severity_before} → ${m.severity_after}`}
            {' '}· ×{m.weight_before} → ×{m.weight_after}
          </Text>
        </Group>
      ))}
    </Stack>
  );
}

/**
 * What the edited table would do to the project's last run. Re-scored on the
 * server through the same engine code a run uses; nothing is written, and a
 * past run never changes.
 */
export default function ScoringPreview({ projectId, preview, loading, error }: {
  projectId: string;
  preview: Preview | null;
  loading: boolean;
  error: string | null;
}) {
  const [showChanges, setShowChanges] = useState(false);
  const moved = preview ? preview.moved_up.length + preview.moved_down.length : 0;
  const comparable = preview ? preview.insights - preview.not_scored - preview.other_engine : 0;
  const leftOut = preview ? preview.not_scored + preview.other_engine : 0;
  // Direction first. Per-tier counts were tried and read wrongly: a tier that
  // gains insights looks like an improvement when they fell into it. What a
  // weight edit does is move findings up or down, so that is what is said,
  // with the top tier -- the list a team works from -- called out.
  const leaveTop = preview ? preview.moved_down.filter((m) => m.tier_before === TOP_TIER && m.tier_after !== TOP_TIER).length : 0;
  const enterTop = preview ? preview.moved_up.filter((m) => m.tier_after === TOP_TIER && m.tier_before !== TOP_TIER).length : 0;
  const topLabel = priorityMeta(TOP_TIER).label;

  return (
    <Paper withBorder p="md" data-testid="scoring-preview">
      <Group gap="xs" mb="xs">
        <Title order={5}>
          Preview against your last run
          {preview?.run && ` (${new Date(preview.run.discovery_date).toLocaleDateString()})`}
        </Title>
        {loading && <Loader size="xs" />}
      </Group>
      {error && (
        <Alert color="orange" mb="xs" data-testid="preview-error">
          The preview could not be computed: {error}. Saving is not affected.
        </Alert>
      )}
      {preview && !preview.run && (
        <Text size="sm" c="dimmed">No completed run yet, so there is nothing to preview against.</Text>
      )}
      {preview?.run && (
        <Stack gap="sm">
          {comparable === 0 ? (
            <Text size="sm" c="dimmed" data-testid="preview-nothing-comparable">
              None of the last run&apos;s insights can be re-weighed here.
            </Text>
          ) : moved === 0 ? (
            <Text size="sm" c="dimmed">No insight would change tier or severity.</Text>
          ) : (
            <>
              <Text size="sm" data-testid="preview-summary">
                {preview.moved_down.length} would move down{leaveTop > 0 && ` (${leaveTop} out of ${topLabel})`},{' '}
                {preview.moved_up.length} would move up{enterTop > 0 && ` (${enterTop} into ${topLabel})`}
              </Text>
              <Button
                variant="subtle"
                size="compact-sm"
                w="fit-content"
                onClick={() => setShowChanges((v) => !v)}
                data-testid="preview-toggle-changes"
              >
                {showChanges ? 'Hide changes' : `Show ${moved} ${moved === 1 ? 'change' : 'changes'}`}
              </Button>
              <Collapse in={showChanges}>
                <Stack gap="sm">
                  <MovedList projectId={projectId} discoveryId={preview.run.discovery_id} title="Would move up" items={preview.moved_up} up />
                  <MovedList projectId={projectId} discoveryId={preview.run.discovery_id} title="Would move down" items={preview.moved_down} up={false} />
                </Stack>
              </Collapse>
            </>
          )}
          {leftOut > 0 && (
            <Text size="xs" c="dimmed" data-testid="preview-excluded">
              {leftOut} of {preview.insights} insights left out: scored before grounded severity, or by another engine version.
            </Text>
          )}
        </Stack>
      )}
    </Paper>
  );
}
