'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Badge, Button, Group, Loader, Select, Text, TextInput,
} from '@mantine/core';
import { IconAlertCircle, IconFilter, IconLock, IconRefresh } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { api, Project } from '@/lib/api';
import { useRole } from '@/lib/role';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { governanceApi, AuditEvent, AuditFilter } from '@/lib/governance-api';

export default function AuditPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  // Plan/license gate — render the upgrade page instead of firing gated calls
  // that would 404 when the feature isn't available on this deployment.
  const { enabled: featEnabled, loading: capsLoading } = useFeatureEnabled('audit-log');

  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Audit data
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [skip, setSkip] = useState(0);
  const limit = 50;

  // Filters
  const [userFilter, setUserFilter] = useState('');
  const [methodFilter, setMethodFilter] = useState('');
  const [pathFilter, setPathFilter] = useState('');

  const fetchAuditLogs = (filter: AuditFilter = {}) => {
    return governanceApi.listAuditLogs({
      user: filter.user || userFilter || undefined,
      method: filter.method || methodFilter || undefined,
      path: filter.path || pathFilter || undefined,
      limit,
      skip: filter.skip ?? skip,
    }).then((resp) => {
      setEvents(resp.events);
      setTotal(resp.total);
    }).catch((e) => {
      setError(e.message);
    });
  };

  useEffect(() => {
    if (capsLoading || !featEnabled) return;
    Promise.all([
      api.getProject(id),
      governanceApi.listAuditLogs({ limit, skip: 0 }).catch(() => ({ events: [], total: 0, limit: 50, skip: 0 })),
    ])
      .then(([proj, resp]) => {
        setProject(proj);
        setEvents(resp.events);
        setTotal(resp.total);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [id, capsLoading, featEnabled]);

  const handleFilter = () => {
    setSkip(0);
    fetchAuditLogs({ skip: 0 });
  };

  const handleClearFilters = () => {
    setUserFilter('');
    setMethodFilter('');
    setPathFilter('');
    setSkip(0);
    governanceApi.listAuditLogs({ limit, skip: 0 }).then((resp) => {
      setEvents(resp.events);
      setTotal(resp.total);
    }).catch((e) => setError(e.message));
  };

  const handleNextPage = () => {
    const newSkip = skip + limit;
    setSkip(newSkip);
    fetchAuditLogs({ skip: newSkip });
  };

  const handlePrevPage = () => {
    const newSkip = Math.max(0, skip - limit);
    setSkip(newSkip);
    fetchAuditLogs({ skip: newSkip });
  };

  const breadcrumb = project
    ? [{ label: 'Projects', href: '/' }, { label: project.name, href: `/projects/${id}` }, { label: 'Audit Log' }]
    : [{ label: 'Audit Log' }];

  if (roleLoading || capsLoading) return <Shell><Loader /></Shell>;
  if (!isAdmin) return <Shell breadcrumb={breadcrumb}><Alert color="red" icon={<IconLock size={16} />}>Access denied. Audit logs require the admin role.</Alert></Shell>;
  if (!featEnabled) return <Shell breadcrumb={breadcrumb}><FeatureUpgrade featureKey="audit-log" /></Shell>;
  if (loading) return <Shell><Loader /></Shell>;
  if (error && !project) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  return (
    <Shell breadcrumb={breadcrumb}>
      <div style={{
        background: 'var(--db-bg-white)',
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        padding: '20px',
      }}>
        <Group justify="space-between" mb="md">
          <div>
            <Text size="sm" fw={600}>API Audit Log</Text>
            <Text size="xs" c="dimmed">All API requests recorded by the enterprise audit middleware.</Text>
          </div>
          <Button size="xs" variant="subtle" leftSection={<IconRefresh size={14} />}
            onClick={() => fetchAuditLogs({})}>
            Refresh
          </Button>
        </Group>

        {/* Filters */}
        <div style={{
          background: 'var(--db-bg-muted)',
          borderRadius: 'var(--db-radius)',
          padding: '12px 16px',
          marginBottom: 16,
        }}>
          <Group gap="sm" align="end">
            <TextInput size="xs" label="User" placeholder="user@example.com"
              value={userFilter} onChange={(e) => setUserFilter(e.target.value)} style={{ flex: 2 }} />
            <Select size="xs" label="Method" clearable
              data={['GET', 'POST', 'PUT', 'DELETE', 'PATCH']}
              value={methodFilter} onChange={(v) => setMethodFilter(v || '')} style={{ flex: 1 }} />
            <TextInput size="xs" label="Path prefix" placeholder="/api/v1/projects"
              value={pathFilter} onChange={(e) => setPathFilter(e.target.value)} style={{ flex: 2 }} />
            <Button size="xs" leftSection={<IconFilter size={14} />} onClick={handleFilter}>Filter</Button>
            {(userFilter || methodFilter || pathFilter) && (
              <Button size="xs" variant="subtle" onClick={handleClearFilters}>Clear</Button>
            )}
          </Group>
        </div>

        {/* Results */}
        {events.length === 0 ? (
          <div style={{
            border: '2px dashed var(--db-border-strong)',
            borderRadius: 'var(--db-radius)',
            padding: '32px 20px',
            textAlign: 'center',
          }}>
            <Text size="xs" c="dimmed">
              {(userFilter || methodFilter || pathFilter)
                ? 'No events match your filters.'
                : 'No audit events recorded yet. Enable audit logging with AUDIT_ENABLED=true.'}
            </Text>
          </div>
        ) : (
          <>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                    <Th>Time</Th>
                    <Th>User</Th>
                    <Th>Method</Th>
                    <Th>Path</Th>
                    <Th>Status</Th>
                    <Th>Duration</Th>
                    <Th>IP</Th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.id} style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                      <Td><span style={{ whiteSpace: 'nowrap' }}>{formatTime(event.timestamp)}</span></Td>
                      <Td>{event.user_email}</Td>
                      <Td><MethodBadge method={event.method} /></Td>
                      <Td><code style={{ fontSize: 12 }}>{event.path}</code></Td>
                      <Td><StatusBadge status={event.status} /></Td>
                      <Td>{event.duration_ms}ms</Td>
                      <Td><span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{event.ip_address}</span></Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            <Group justify="space-between" mt="md">
              <Text size="xs" c="dimmed">
                Showing {skip + 1}-{Math.min(skip + limit, total)} of {total}
              </Text>
              <Group gap="xs">
                <Button size="xs" variant="default" disabled={skip === 0} onClick={handlePrevPage}>Previous</Button>
                <Button size="xs" variant="default" disabled={skip + limit >= total} onClick={handleNextPage}>Next</Button>
              </Group>
            </Group>
          </>
        )}
      </div>
    </Shell>
  );
}

// --- Components ---

function MethodBadge({ method }: { method: string }) {
  const colors: Record<string, string> = {
    GET: 'blue', POST: 'green', PUT: 'yellow', DELETE: 'red', PATCH: 'orange',
  };
  return <Badge size="xs" variant="light" color={colors[method] || 'gray'}>{method}</Badge>;
}

function StatusBadge({ status }: { status: number }) {
  let color = 'gray';
  if (status >= 200 && status < 300) color = 'green';
  else if (status >= 400 && status < 500) color = 'yellow';
  else if (status >= 500) color = 'red';
  return <Badge size="xs" variant="light" color={color}>{status}</Badge>;
}

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th style={{
      textAlign: 'left', padding: '8px 12px', fontSize: 11, fontWeight: 600,
      textTransform: 'uppercase', letterSpacing: '0.3px', color: 'var(--db-text-tertiary)',
    }}>
      {children}
    </th>
  );
}

function Td({ children }: { children: React.ReactNode }) {
  return <td style={{ padding: '8px 12px' }}>{children}</td>;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch {
    return iso;
  }
}
