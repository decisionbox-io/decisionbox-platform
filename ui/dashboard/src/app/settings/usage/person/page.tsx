'use client';

// Administration → Usage → one person (#539): what they asked (each question
// opens its conversation), the reports they generated, the executive
// summaries they opened, and where their time went.

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Alert, Badge, Button, Group, Loader, Stack, Table, Text } from '@mantine/core';
import { IconAlertCircle, IconArrowLeft } from '@tabler/icons-react';
import UsageFrame, { useUsageFilters } from '@/components/usage/UsageFrame';
import { StatTiles } from '@/components/usage/UsageOverview';
import { AREA_LABELS, formatDate, formatDuration, personLabel } from '@/components/usage/format';
import { usageApi, type UsagePersonDetail, type UsageTotals } from '@/lib/usage-api';

// Questions per page on this screen; the API caps it too.
const PAGE = 50;

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <div style={{
      background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)', padding: 16,
    }}>
      <Group gap={8} mb="sm">
        <Text fw={600} size="sm">{title}</Text>
        {count !== undefined && <Badge color="gray" size="sm">{count}</Badge>}
      </Group>
      {children}
    </div>
  );
}

function None({ children }: { children: React.ReactNode }) {
  return <Text size="sm" c="dimmed">{children}</Text>;
}

function totalsOf(d: UsagePersonDetail): UsageTotals {
  const p = d.person;
  return {
    active_people: 0,
    questions: p.questions,
    charts: p.charts,
    reports: p.reports,
    summaries_opened: p.summaries_opened,
    summaries_read: p.summaries_read,
    seconds_active: p.seconds_active,
  };
}

function AreaBars({ rows }: { rows: UsagePersonDetail['time_by_area'] }) {
  const max = Math.max(...rows.map((r) => r.seconds), 1);
  const sorted = [...rows].sort((a, b) => b.seconds - a.seconds);
  return (
    <Stack gap={8} data-testid="usage-person-areas">
      {sorted.map((r) => (
        <div key={r.area} style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 180px) 1fr auto', gap: 12, alignItems: 'center' }}>
          <Text size="sm">{AREA_LABELS[r.area] ?? r.area}</Text>
          <div style={{ height: 8, background: 'var(--db-bg-muted)', borderRadius: 4 }}>
            <div style={{ width: `${(r.seconds / max) * 100}%`, height: 8, background: 'var(--db-blue-text)', borderRadius: 4 }} />
          </div>
          <Text size="sm" style={{ fontVariantNumeric: 'tabular-nums' }}>{formatDuration(r.seconds)}</Text>
        </div>
      ))}
    </Stack>
  );
}

function PersonContent() {
  const params = useSearchParams();
  const sub = params.get('sub') ?? '';
  const { query, hrefWith } = useUsageFilters();
  // The page of questions belongs to one person, range and project: any change
  // to those starts again from the newest.
  const base = `${sub}|${query.from.getTime()}|${query.to.getTime()}|${query.projectId ?? ''}`;
  const [paging, setPaging] = useState({ base, skip: 0 });
  const skip = paging.base === base ? paging.skip : 0;
  const setSkip = (n: number) => setPaging({ base, skip: n });
  const [detail, setDetail] = useState<UsagePersonDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = `${base}|${skip}`;

  useEffect(() => {
    if (!sub) return;
    let cancelled = false;
    setDetail(null);
    setError(null);
    usageApi
      .person(query, sub, PAGE, skip)
      .then((d) => { if (!cancelled) setDetail(d); })
      .catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` captures every input
  }, [key]);

  const back = (
    <Button component={Link} href={hrefWith('/settings/usage', { tab: 'people' })} variant="subtle" size="xs" leftSection={<IconArrowLeft size={14} />}>
      All people
    </Button>
  );

  if (!sub) return <Stack>{back}<None>No person was chosen.</None></Stack>;
  if (error) {
    return (
      <Stack>
        {back}
        <Alert color="red" icon={<IconAlertCircle size={16} />} title="This person's usage could not be loaded" data-testid="usage-error">{error}</Alert>
      </Stack>
    );
  }
  if (!detail) return <Stack>{back}<Loader size="sm" /></Stack>;

  const p = detail.person;
  return (
    <Stack gap="md" data-testid="usage-person">
      <Group justify="space-between">
        {back}
      </Group>
      <div>
        <Text fw={600} size="lg" data-testid="usage-person-name">{personLabel(p.email, p.sub, p.known)}</Text>
        <Text size="sm" c="dimmed">
          {p.first_seen_at ? `First seen ${formatDate(p.first_seen_at)}` : 'Not seen since usage tracking began'}
          {p.last_active_at ? ` · last active ${formatDate(p.last_active_at, true)}` : ''}
        </Text>
      </div>

      <StatTiles totals={totalsOf(detail)} keys={['questions', 'charts', 'reports', 'summaries_read', 'seconds_active']} />

      <Section title="Questions" count={detail.questions_total}>
        {detail.questions.length === 0 ? <None>No questions in this range.</None> : (
          <>
            <Table verticalSpacing="xs" fz="sm" highlightOnHover data-testid="usage-person-questions">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Question</Table.Th>
                  <Table.Th>Project</Table.Th>
                  <Table.Th>Asked</Table.Th>
                  <Table.Th style={{ textAlign: 'right' }}>Charts</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {detail.questions.map((q) => (
                  <Table.Tr key={`${q.session_id}-${q.message_index}`}>
                    <Table.Td>
                      <Link
                        href={hrefWith(`/settings/usage/conversations/${encodeURIComponent(q.session_id)}`, { sub, m: String(q.message_index) })}
                        style={{ color: 'var(--db-text-link)', textDecoration: 'none' }}
                      >
                        {q.question || '(empty question)'}
                      </Link>
                    </Table.Td>
                    <Table.Td>{q.project_name || '—'}</Table.Td>
                    <Table.Td style={{ whiteSpace: 'nowrap' }}>{formatDate(q.asked_at, true)}</Table.Td>
                    <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{q.charts || '—'}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            {detail.questions_total > PAGE && (
              <Group justify="space-between" mt="sm">
                <Text size="xs" c="dimmed">
                  {skip + 1}–{skip + detail.questions.length} of {detail.questions_total}
                </Text>
                <Group gap="xs">
                  <Button size="compact-xs" variant="default" disabled={skip === 0} onClick={() => setSkip(Math.max(0, skip - PAGE))}>Newer</Button>
                  <Button size="compact-xs" variant="default" disabled={skip + PAGE >= detail.questions_total} onClick={() => setSkip(skip + PAGE)}>Older</Button>
                </Group>
              </Group>
            )}
          </>
        )}
      </Section>

      <Section title="Reports" count={detail.reports.length}>
        {detail.reports.length === 0 ? <None>No reports in this range.</None> : (
          <Table verticalSpacing="xs" fz="sm" data-testid="usage-person-reports">
            <Table.Tbody>
              {detail.reports.map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.title || 'Untitled report'}</Table.Td>
                  <Table.Td><Badge color="gray" size="sm">{r.format.toUpperCase()}</Badge></Table.Td>
                  <Table.Td>{r.project_name || '—'}</Table.Td>
                  <Table.Td>{r.versions > 1 ? `${r.versions} versions` : '1 version'}</Table.Td>
                  <Table.Td style={{ whiteSpace: 'nowrap' }}>{formatDate(r.created_at, true)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>

      <Section title="Executive summaries" count={detail.summaries.length}>
        {detail.summaries.length === 0 ? <None>No executive summaries opened in this range.</None> : (
          <Table verticalSpacing="xs" fz="sm" data-testid="usage-person-summaries">
            <Table.Tbody>
              {detail.summaries.map((s) => (
                <Table.Tr key={s.discovery_id}>
                  <Table.Td>{s.summary_found ? (s.title || 'Executive summary') : 'A summary that no longer exists'}</Table.Td>
                  <Table.Td>{s.project_name || '—'}</Table.Td>
                  <Table.Td>{s.read ? <Badge color="green" size="sm">Read</Badge> : <Badge color="gray" size="sm">Opened</Badge>}</Table.Td>
                  <Table.Td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{formatDuration(s.seconds)}</Table.Td>
                  <Table.Td style={{ whiteSpace: 'nowrap' }}>{formatDate(s.first_opened_at)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>

      <Section title="Where their time went">
        {detail.time_by_area.length === 0 ? <None>No time recorded in this range.</None> : <AreaBars rows={detail.time_by_area} />}
      </Section>
    </Stack>
  );
}

export default function UsagePersonPage() {
  return (
    <Suspense fallback={<Loader size="sm" />}>
      <UsageFrame
        breadcrumb={[{ label: 'Administration' }, { label: 'Usage', href: '/settings/usage' }, { label: 'Person' }]}
        title="Usage"
      >
        <PersonContent />
      </UsageFrame>
    </Suspense>
  );
}
