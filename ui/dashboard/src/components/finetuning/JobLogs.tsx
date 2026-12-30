'use client';

import { Badge, Code, Stack, Table, Text } from '@mantine/core';
import { JobLogEntry } from '@/lib/finetuning-api';

// JobLogs renders the timeline-style log table for a job. Each row is
// one phase event the worker (or the API at job-creation time) wrote
// to the job-logs collection.
//
// Level → colour: info=blue, warn=yellow, error=red, anything else
// stays neutral. Detail is rendered inline as compact JSON in a
// dimmed monospace block when present.
const LEVEL_COLORS: Record<string, string> = {
  info: 'blue',
  warn: 'yellow',
  warning: 'yellow',
  error: 'red',
  debug: 'gray',
};

export function JobLogs({ logs }: { logs: JobLogEntry[] }) {
  if (!logs || logs.length === 0) {
    return <Text c="dimmed" data-testid="job-logs-empty">No log entries yet.</Text>;
  }
  return (
    <Stack gap="xs" data-testid="job-logs">
      <Table striped fz="xs">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Time</Table.Th>
            <Table.Th>Phase</Table.Th>
            <Table.Th>Level</Table.Th>
            <Table.Th>Message</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {logs.map((l) => (
            <Table.Tr key={l.id}>
              <Table.Td>{new Date(l.timestamp).toLocaleTimeString()}</Table.Td>
              <Table.Td><Code>{l.phase}</Code></Table.Td>
              <Table.Td>
                <Badge size="xs" color={LEVEL_COLORS[l.level] ?? 'gray'} variant="light">
                  {l.level}
                </Badge>
              </Table.Td>
              <Table.Td>
                <Text size="xs">{l.message}</Text>
                {l.detail && (
                  <Text
                    size="xs"
                    c="dimmed"
                    style={{
                      fontFamily: 'var(--mantine-font-family-monospace, monospace)',
                      whiteSpace: 'pre-wrap',
                      marginTop: 2,
                    }}
                  >
                    {JSON.stringify(l.detail)}
                  </Text>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}
