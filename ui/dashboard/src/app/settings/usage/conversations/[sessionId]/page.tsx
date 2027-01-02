'use client';

// Administration → Usage → one conversation (#539), read-only: every question
// and answer as the person saw them, with the charts, the steps Ask took and
// any document it produced. With audit logging on, opening it is recorded.

import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useParams, useSearchParams } from 'next/navigation';
import { Alert, Button, Group, Loader, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconArrowLeft, IconEye } from '@tabler/icons-react';
import UsageFrame, { useUsageFilters } from '@/components/usage/UsageFrame';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import Markdown from '@/components/common/Markdown';
import StepsPanel from '@/components/projects/StepsPanel';
import { chartEventsOf } from '@/lib/ask-api';
import { reportArtifactsOf } from '@/lib/reports-api';
import { bsonToPlain } from '@/lib/bson';
import { formatDate, personLabel } from '@/components/usage/format';
import { usageApi, UsageApiError, type UsageConversation } from '@/lib/usage-api';

const ChartCard = dynamic(() => import('@/components/projects/ChartCard'), { ssr: false });

// Stored tool outputs come back in BSON's ordered-pair shape; the chart and
// report helpers read plain objects (the same repair the Ask panel applies).
function plainConversation(d: UsageConversation): UsageConversation {
  return {
    ...d,
    conversation: {
      ...d.conversation,
      messages: d.conversation.messages.map((m) => ({
        ...m,
        tool_events: m.tool_events?.map((ev) => ({
          ...ev,
          args: bsonToPlain(ev.args) as typeof ev.args,
          output: bsonToPlain(ev.output),
        })),
      })),
    },
  };
}

function ConversationContent() {
  const { sessionId } = useParams<{ sessionId: string }>();
  const params = useSearchParams();
  const sub = params.get('sub');
  const focus = Number(params.get('m') ?? '-1');
  const { hrefWith } = useUsageFilters();
  const { enabled: auditOn } = useFeatureEnabled('audit-log');
  const [data, setData] = useState<UsageConversation | null>(null);
  const [error, setError] = useState<{ notFound: boolean; message: string } | null>(null);
  const focusRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    usageApi
      .conversation(sessionId)
      .then((d) => { if (!cancelled) setData(plainConversation(d)); })
      .catch((e: unknown) => {
        if (cancelled) return;
        const notFound = e instanceof UsageApiError && e.status === 404;
        setError({ notFound, message: e instanceof Error ? e.message : String(e) });
      });
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    if (data && focusRef.current) focusRef.current.scrollIntoView({ block: 'start' });
  }, [data]);

  const back = (
    <Button
      component={Link}
      href={sub ? hrefWith('/settings/usage/person', { sub }) : hrefWith('/settings/usage', { tab: 'people' })}
      variant="subtle"
      size="xs"
      leftSection={<IconArrowLeft size={14} />}
    >
      {sub ? 'Back to this person' : 'All people'}
    </Button>
  );

  if (error) {
    return (
      <Stack>
        {back}
        {error.notFound
          ? <Alert color="gray" title="This conversation is no longer available" data-testid="usage-conversation-gone">The person may have deleted it.</Alert>
          : <Alert color="red" icon={<IconAlertCircle size={16} />} title="The conversation could not be loaded" data-testid="usage-error">{error.message}</Alert>}
      </Stack>
    );
  }
  if (!data) return <Stack>{back}<Loader size="sm" /></Stack>;

  const conv = data.conversation;
  return (
    <Stack gap="md" data-testid="usage-conversation">
      <Group justify="space-between">{back}</Group>
      <div>
        <Text fw={600} size="lg">{conv.title || 'Conversation'}</Text>
        <Text size="sm" c="dimmed">
          {personLabel(data.person.email, data.person.sub, data.person.known)} · {data.project_name} · started {formatDate(conv.created_at, true)}
        </Text>
      </div>
      <Alert color="gray" variant="light" icon={<IconEye size={16} />}>
        Read-only.{auditOn ? ' Opening a conversation is recorded in the audit log.' : ''}
      </Alert>

      {conv.messages.map((m, i) => {
        const charts = chartEventsOf(m.tool_events);
        const reports = reportArtifactsOf(m.tool_events, conv.project_id);
        return (
          <div
            key={i}
            ref={i === focus ? focusRef : undefined}
            data-testid="usage-conversation-turn"
            style={{
              background: 'var(--db-bg-white)',
              border: `1px solid ${i === focus ? 'var(--db-blue-text)' : 'var(--db-border-default)'}`,
              borderRadius: 'var(--db-radius-lg)',
              padding: 16,
              scrollMarginTop: 80,
            }}
          >
            <Group justify="space-between" align="flex-start" wrap="nowrap" mb="sm">
              <Text fw={600} size="sm">{m.question}</Text>
              <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{formatDate(m.created_at, true)}</Text>
            </Group>
            {m.tool_events && m.tool_events.length > 0 && <StepsPanel events={m.tool_events} />}
            <Markdown>{m.answer}</Markdown>
            {charts.length > 0 && (
              <Stack gap="sm" mt="sm">
                {charts.map((spec, ci) => <ChartCard key={ci} spec={spec} />)}
              </Stack>
            )}
            {/* Named, not offered for download: a report belongs to the
                person who made it, and the Reports API serves it to them. */}
            {reports.length > 0 && (
              <Stack gap={4} mt="sm" data-testid="usage-conversation-reports">
                {reports.map((a) => (
                  <Text key={`${a.reportId}-${a.version}`} size="sm">
                    Generated a report: <strong>{a.title || 'Untitled report'}</strong> ({a.format.toUpperCase()}, version {a.version})
                  </Text>
                ))}
              </Stack>
            )}
            {m.sources && m.sources.length > 0 && (
              <Text size="xs" c="dimmed" mt="sm">
                Sources: {m.sources.map((s) => s.name).join(' · ')}
              </Text>
            )}
          </div>
        );
      })}
    </Stack>
  );
}

export default function UsageConversationPage() {
  return (
    <Suspense fallback={<Loader size="sm" />}>
      <UsageFrame
        breadcrumb={[{ label: 'Administration' }, { label: 'Usage', href: '/settings/usage' }, { label: 'Conversation' }]}
        title="Usage"
        showFilters={false}
      >
        <ConversationContent />
      </UsageFrame>
    </Suspense>
  );
}
