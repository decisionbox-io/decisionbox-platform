'use client';

// The frame every Usage screen shares (#539): the admin and feature gates with
// their own states, and the filter row whose values live in the URL.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Alert, Group, Loader, SegmentedControl, Select, Stack, Text } from '@mantine/core';
import { DatePickerInput } from '@mantine/dates';
import { IconCalendar, IconLock, IconPlugConnectedX } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';
import {
  PRESETS, filterParams, parseFilters, rangeDates, toQuery,
  type RangePreset, type UsageFilters,
} from '@/components/usage/filters';
import { usageApi, type UsageBucket, type UsageQuery } from '@/lib/usage-api';

export function useUsageFilters(): {
  filters: UsageFilters;
  query: UsageQuery;
  setFilters: (next: Partial<UsageFilters>) => void;
  hrefWith: (path: string, extra?: Record<string, string>) => string;
} {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = useMemo(() => parseFilters(new URLSearchParams(params.toString())), [params]);
  // The range is computed once per filter change, not per render, so "today"
  // does not move under a page that is being read.
  const query = useMemo(() => toQuery(filters), [filters]);

  const hrefWith = useCallback(
    (path: string, extra?: Record<string, string>) => {
      const p = filterParams(filters);
      for (const [k, v] of Object.entries(extra ?? {})) p.set(k, v);
      const qs = p.toString();
      return qs ? `${path}?${qs}` : path;
    },
    [filters],
  );

  const setFilters = useCallback(
    (next: Partial<UsageFilters>) => {
      const merged = { ...filters, ...next };
      const p = filterParams(merged);
      if (merged.tab !== 'overview') p.set('tab', merged.tab);
      // Keep anything else the screen carries (e.g. the person's sub).
      for (const [k, v] of params.entries()) {
        if (!['range', 'start', 'end', 'bucket', 'project', 'tab'].includes(k)) p.set(k, v);
      }
      const qs = p.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [filters, params, pathname, router],
  );

  return { filters, query, setFilters, hrefWith };
}

// A toggle row wider than a phone scrolls inside itself instead of pushing
// the page sideways.
const SCROLLER: React.CSSProperties = { maxWidth: '100%', overflowX: 'auto' };

function FilterRow() {
  const { filters, query, setFilters } = useUsageFilters();
  const [projects, setProjects] = useState<{ value: string; label: string }[]>([]);
  const [customDraft, setCustomDraft] = useState<[string | null, string | null]>(() => rangeDates(query));

  useEffect(() => {
    let cancelled = false;
    usageApi
      .projects()
      .then((rows) => {
        if (!cancelled) setProjects(rows.map((p) => ({ value: p.id, label: p.name })));
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Group gap="sm" align="end" wrap="wrap" data-testid="usage-filters" style={{ minWidth: 0, maxWidth: '100%' }}>
      <div style={SCROLLER}>
      <SegmentedControl
        size="xs"
        aria-label="Date range"
        value={filters.preset}
        data={PRESETS}
        onChange={(v) => {
          const preset = v as RangePreset;
          if (preset === 'custom') {
            const [start, end] = rangeDates(query);
            setCustomDraft([start, end]);
            setFilters({ preset, start, end });
          } else {
            setFilters({ preset, start: undefined, end: undefined });
          }
        }}
      />
      </div>
      {filters.preset === 'custom' && (
        <DatePickerInput
          type="range"
          size="xs"
          aria-label="Custom range"
          leftSection={<IconCalendar size={14} />}
          value={customDraft}
          maxDate={rangeDates(toQuery({ ...filters, preset: 'today' }))[1]}
          onChange={(v) => {
            setCustomDraft(v as [string | null, string | null]);
            const [start, end] = v as [string | null, string | null];
            if (start && end) setFilters({ preset: 'custom', start, end });
          }}
          style={{ width: 240, maxWidth: '100%' }}
        />
      )}
      <SegmentedControl
        size="xs"
        aria-label="Group by"
        value={filters.bucket}
        data={[{ value: 'day', label: 'Daily' }, { value: 'week', label: 'Weekly' }]}
        onChange={(v) => setFilters({ bucket: v as UsageBucket })}
      />
      <Select
        size="xs"
        aria-label="Project"
        placeholder="All projects"
        clearable
        searchable
        data={projects}
        value={filters.projectId ?? null}
        onChange={(v) => setFilters({ projectId: v ?? undefined })}
        style={{ width: 220, maxWidth: '100%' }}
      />
    </Group>
  );
}

/**
 * Gates and frames a Usage screen. Children render only for an admin on a
 * deployment with the feature on.
 */
export default function UsageFrame({
  breadcrumb,
  title,
  subtitle,
  children,
  showFilters = true,
}: {
  breadcrumb: { label: string; href?: string }[];
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  showFilters?: boolean;
}) {
  // Usage is the usage.view permission — admins and owners by default, and
  // any role an admin grants it to on the roles screen.
  const { can, loading: roleLoading } = usePermissions();
  const mayView = can('usage.view', 'admin');
  const { enabled, loading: capsLoading } = useFeatureEnabled('usage-analytics');

  if (roleLoading || capsLoading) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Loader size="sm" />
      </Shell>
    );
  }
  if (!mayView) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="gray" icon={<IconLock size={16} />} title="You don't have access to Usage" data-testid="usage-no-access">
          Usage shows how everyone in your organisation uses DecisionBox, so it needs the View usage analytics permission. Ask an admin if you need these numbers.
        </Alert>
      </Shell>
    );
  }
  if (!enabled) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="gray" icon={<IconPlugConnectedX size={16} />} title="Usage is switched off" data-testid="usage-off">
          Usage analytics is turned off on this deployment, so nothing is being recorded. Whoever runs your DecisionBox installation can turn it back on.
        </Alert>
      </Shell>
    );
  }
  return (
    <Shell breadcrumb={breadcrumb} wide>
      <Stack gap="md">
        <Group justify="space-between" align="end" wrap="wrap" gap="sm" style={{ minWidth: 0 }}>
          <div style={{ minWidth: 0 }}>
            <Text fw={600} size="lg">{title}</Text>
            {subtitle && <Text size="sm" c="dimmed">{subtitle}</Text>}
          </div>
          {showFilters && <FilterRow />}
        </Group>
        {children}
      </Stack>
    </Shell>
  );
}
