'use client';

// Administration → Usage (#539): how people in the organisation use
// DecisionBox. Admin-only; the API enforces the same gate.

import { Suspense, useEffect, useState } from 'react';
import { Alert, Loader, Tabs, Text } from '@mantine/core';
import { IconAlertCircle, IconInfoCircle } from '@tabler/icons-react';
import UsageFrame, { useUsageFilters } from '@/components/usage/UsageFrame';
import UsageOverview from '@/components/usage/UsageOverview';
import PeopleTable from '@/components/usage/PeopleTable';
import SummariesTable from '@/components/usage/SummariesTable';
import { formatDate } from '@/components/usage/format';
import type { UsageTab } from '@/components/usage/filters';
import {
  usageApi, type UsageOverview as Overview, type UsagePerson, type UsageSummaryRow,
} from '@/lib/usage-api';

const BREADCRUMB = [{ label: 'Administration' }, { label: 'Usage' }];

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; data: T };

function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const [result, setResult] = useState<Loaded<T>>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setResult({ state: 'loading' });
    load()
      .then((data) => {
        if (!cancelled) setResult({ state: 'ready', data });
      })
      .catch((e: unknown) => {
        if (!cancelled) setResult({ state: 'error', message: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are the caller's query inputs
  }, deps);
  return result;
}

function Problem({ message }: { message: string }) {
  return (
    <Alert color="red" icon={<IconAlertCircle size={16} />} title="Usage could not be loaded" data-testid="usage-error">
      {message}
    </Alert>
  );
}

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)', padding: 16,
    }}>
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <Panel>
      <Text size="sm" c="dimmed" ta="center" py="lg" data-testid="usage-empty">{children}</Text>
    </Panel>
  );
}

/** Says when time and summary reading began, if the range reaches back before it. */
function TrackingNote({ since, from }: { since?: string; from: Date }) {
  if (since && new Date(since) <= from) return null;
  return (
    <Alert color="blue" variant="light" icon={<IconInfoCircle size={16} />} data-testid="usage-tracking-note">
      {since
        ? `Time spent and summary reading are recorded from ${formatDate(since)}. Earlier days show questions, charts and reports only.`
        : 'Time spent and summary reading start being recorded as people use DecisionBox. Questions, charts and reports already show their full history.'}
    </Alert>
  );
}

function UsageContent() {
  const { filters, query, setFilters, hrefWith } = useUsageFilters();
  const key = [query.from.getTime(), query.to.getTime(), query.bucket, query.projectId ?? ''];
  const overview = useLoad<Overview>(() => usageApi.overview(query), key);
  const people = useLoad<UsagePerson[]>(
    () => (filters.tab === 'people' ? usageApi.people(query) : Promise.resolve([])),
    [...key, filters.tab],
  );
  const summaries = useLoad<UsageSummaryRow[]>(
    () => (filters.tab === 'summaries' ? usageApi.summaries(query) : Promise.resolve([])),
    [...key, filters.tab],
  );
  const personHref = (sub: string) => hrefWith('/settings/usage/person', { sub });

  return (
    <>
      {overview.state === 'ready' && <TrackingNote since={overview.data.tracking_since} from={query.from} />}
      <Tabs
        value={filters.tab}
        onChange={(v) => setFilters({ tab: (v ?? 'overview') as UsageTab })}
        keepMounted={false}
        // On a phone a tab narrower than its label wraps the label rather
        // than pushing the page sideways.
        styles={{ tab: { maxWidth: '100%' }, tabLabel: { whiteSpace: 'normal' } }}
      >
        <Tabs.List mb="md">
          <Tabs.Tab value="overview">Overview</Tabs.Tab>
          <Tabs.Tab value="people">People</Tabs.Tab>
          <Tabs.Tab value="summaries">Executive summaries</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="overview">
          {overview.state === 'loading' && <Loader size="sm" />}
          {overview.state === 'error' && <Problem message={overview.message} />}
          {overview.state === 'ready' && (
            overview.data.totals.active_people === 0 && overview.data.totals.questions === 0 && overview.data.totals.reports === 0
              ? <Empty>No activity in this range. Try a longer range or another project.</Empty>
              : <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                  <UsageOverview overview={overview.data} bucket={query.bucket} />
                </div>
          )}
        </Tabs.Panel>

        <Tabs.Panel value="people">
          {people.state === 'loading' && <Loader size="sm" />}
          {people.state === 'error' && <Problem message={people.message} />}
          {people.state === 'ready' && (people.data.length === 0
            ? <Empty>Nobody used DecisionBox in this range. Try a longer range or another project.</Empty>
            : <Panel><PeopleTable people={people.data} personHref={personHref} /></Panel>)}
        </Tabs.Panel>

        <Tabs.Panel value="summaries">
          {summaries.state === 'loading' && <Loader size="sm" />}
          {summaries.state === 'error' && <Problem message={summaries.message} />}
          {summaries.state === 'ready' && (summaries.data.length === 0
            ? <Empty>No executive summaries were generated or opened in this range.</Empty>
            : <Panel><SummariesTable summaries={summaries.data} personHref={personHref} /></Panel>)}
        </Tabs.Panel>
      </Tabs>
    </>
  );
}

export default function UsagePage() {
  return (
    <Suspense fallback={<Loader size="sm" />}>
      <UsageFrame
        breadcrumb={BREADCRUMB}
        title="Usage"
        subtitle="How people in your organisation use DecisionBox."
      >
        <UsageContent />
      </UsageFrame>
    </Suspense>
  );
}
