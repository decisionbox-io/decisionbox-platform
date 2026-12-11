'use client';

import { Card, Stack, Text, Title } from '@mantine/core';
import type { WebSource } from '@/lib/api';

/**
 * OutsideSources lists the web pages a finding rests on: outside facts, each a
 * link out with the date it was read, and a line saying they are not the
 * project's data. Renders nothing when there are none.
 */
export default function OutsideSources({ sources }: { sources?: WebSource[] }) {
  if (!sources || sources.length === 0) return null;
  return (
    <Card withBorder p="lg" data-testid="external-sources">
      <Title order={4} mb="xs">Outside sources</Title>
      <Text size="sm" c="dimmed" mb="xs">
        This finding also rests on pages from the public web. They are outside facts, not your data.
      </Text>
      <Stack gap={4}>
        {sources.map((src) => (
          <Text key={src.url} size="sm">
            <a href={src.url} target="_blank" rel="noopener noreferrer">{src.title || src.url}</a>
            {src.fetched_at && (
              <Text span size="xs" c="dimmed"> · read {new Date(src.fetched_at).toLocaleDateString()}</Text>
            )}
          </Text>
        ))}
      </Stack>
    </Card>
  );
}
