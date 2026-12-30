'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Alert, Badge, Button, Card, Group, Loader, Stack, Table, Tabs, Text, Textarea,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle, IconCheck, IconKey, IconLicense, IconUpload,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useRole } from '@/lib/role';
import { useCapabilities } from '@/components/providers/CapabilitiesProvider';
import {
  licenseApi, PublicKeyFingerprint, StatusReport,
  statusColor, statusLabel,
} from '@/lib/license-api';
import { api, SystemComponent } from '@/lib/api';
import { SystemInventory, withDashboardSelf } from '@/components/system/SystemInventory';

// The running dashboard's own build, baked in at build time (community
// next.config.ts). It is the one component the API cannot report, since
// the dashboard ships as a separate image. Mirrors the community System
// page so the inventory looks identical wherever it is rendered.
const dashboardSelf: SystemComponent = {
  name: 'Dashboard',
  kind: 'service',
  version: process.env.NEXT_PUBLIC_DASHBOARD_VERSION || 'dev',
  build_date: process.env.NEXT_PUBLIC_DASHBOARD_BUILD_DATE || undefined,
};

export default function LicensePage() {
  const { isAdmin, loading: roleLoading } = useRole();
  const { refresh: refreshCapabilities } = useCapabilities();

  const [report, setReport] = useState<StatusReport | null>(null);
  const [keys, setKeys] = useState<PublicKeyFingerprint[]>([]);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Install form state
  const [jwtInput, setJwtInput] = useState('');
  const [installing, setInstalling] = useState(false);

  // System inventory (GET /api/v1/system) — fetched independently of the
  // license status so the System tab loads even while license loads, and
  // a system-info hiccup never blocks the license view (or vice versa).
  const [components, setComponents] = useState<SystemComponent[]>([]);
  const [systemError, setSystemError] = useState<string | null>(null);
  const [systemLoading, setSystemLoading] = useState(true);

  useEffect(() => {
    api.getSystemInfo()
      .then((info) => setComponents(info.components ?? []))
      .catch((e) => setSystemError((e as Error).message))
      .finally(() => setSystemLoading(false));
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    let statusOk = true;
    try {
      const r = await licenseApi.get();
      setReport(r);
    } catch (e) {
      statusOk = false;
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    // Short-circuit the admin public-keys fetch when the status
    // request failed — the page renders the global error state
    // and never reaches the Public keys tab anyway, so the extra
    // request is just wasted load on the API.
    if (isAdmin && statusOk) {
      // Fetch + display the keyset error on its own (admin-visible
      // tab) instead of swallowing into an empty list — admins need
      // to distinguish "no keys reported" from a real 5xx so they
      // can act on the failure.
      try {
        const k = await licenseApi.publicKeys();
        setKeys(k.keys);
        setKeysError(null);
      } catch (e) {
        setKeys([]);
        setKeysError((e as Error).message);
      }
    } else {
      setKeys([]);
      setKeysError(null);
    }
  }, [isAdmin]);

  // Defer the initial fetch until the role hook resolves. Without
  // this, refresh would fire once with isAdmin === false (loading
  // state) and then again once isAdmin resolves — the keys panel
  // would briefly miss its admin tab and the GET would round-trip
  // twice.
  useEffect(() => {
    if (roleLoading) return;
    void refresh();
  }, [refresh, roleLoading]);

  async function onInstall() {
    const trimmed = jwtInput.trim();
    if (!trimmed) {
      notifications.show({ color: 'red', title: 'License required', message: 'Paste a license JWT before installing.' });
      return;
    }
    setInstalling(true);
    try {
      const r = await licenseApi.install(trimmed);
      // POST returns the freshly-computed StatusReport, so we
      // update local state from the response and skip the extra
      // refresh round-trip + global-loader flash. Public-key
      // fingerprints don't change on install, so they stay as-is.
      setReport(r);
      setJwtInput('');
      // The install just changed entitlements — refresh the shared capability
      // map so gated nav/pages update immediately, without a full reload.
      refreshCapabilities();
      notifications.show({
        color: 'green', icon: <IconCheck size={16} />,
        title: 'License installed',
        message: `Status: ${statusLabel(r.status)}${r.claims?.dbx_customer_name ? ' — ' + r.claims.dbx_customer_name : ''}`,
      });
    } catch (e) {
      notifications.show({ color: 'red', title: 'Install failed', message: (e as Error).message });
    } finally {
      setInstalling(false);
    }
  }

  if (roleLoading || loading) {
    return (
      <Shell breadcrumb={[{ label: 'Settings' }, { label: 'System & License' }]}>
        <Group justify="center" mt="xl"><Loader /></Group>
      </Shell>
    );
  }

  if (error) {
    return (
      <Shell breadcrumb={[{ label: 'Settings' }, { label: 'System & License' }]}>
        <Alert icon={<IconAlertTriangle size={16} />} color="red" title="Failed to load license status">
          {error}
        </Alert>
      </Shell>
    );
  }

  const r = report!;
  const expiresAt = r.claims?.exp ? new Date(r.claims.exp * 1000) : null;
  const issuedAt = r.claims?.iat ? new Date(r.claims.iat * 1000) : null;

  return (
    <Shell breadcrumb={[{ label: 'Settings' }, { label: 'System & License' }]}>
      <Stack gap="lg">
        <Group justify="space-between" align="flex-start">
          <div>
            <Text size="xl" fw={600}>License</Text>
            <Text size="sm" c="dimmed">Manage the enterprise license that entitles this deployment.</Text>
          </div>
          <Badge color={statusColor(r.status)} size="lg" variant="filled">{statusLabel(r.status)}</Badge>
        </Group>

        {/* Banner-style alerts for non-active status */}
        {r.status === 'grace' && (
          <Alert color="yellow" icon={<IconAlertTriangle size={16} />} title="License in grace window">
            This license expired {Math.max(-r.days_until_expiry, 0)} day{Math.max(-r.days_until_expiry, 0) === 1 ? '' : 's'} ago and is in its grace window — read/write still works for {Math.max(r.days_until_grace_end, 0)} more day{Math.max(r.days_until_grace_end, 0) === 1 ? '' : 's'} before the deployment drops to read-only mode. Contact <a href="mailto:sales@decisionbox.io">sales@decisionbox.io</a> to renew.
          </Alert>
        )}
        {r.status === 'expired-past-grace' && (
          <Alert color="red" icon={<IconAlertTriangle size={16} />} title="License expired — read-only mode">
            The deployment has been in read-only mode since the grace window closed. Install a renewed license to restore write access.
          </Alert>
        )}
        {r.status === 'not-yet-valid' && (
          <Alert color="blue" icon={<IconAlertTriangle size={16} />} title="License not yet valid">
            This license activates on {r.claims ? new Date(r.claims.nbf * 1000).toLocaleDateString() : 'a future date'}.
          </Alert>
        )}
        {r.status === 'missing' && (
          <Alert color="gray" icon={<IconLicense size={16} />} title="No license installed">
            The deployment is running without a license — no enterprise features are active. Install a license below or set <code>DBX_LICENSE_FILE</code> / <code>DBX_LICENSE_KEY</code> in the environment and restart.
          </Alert>
        )}

        <Tabs defaultValue="overview">
          <Tabs.List>
            <Tabs.Tab value="overview">Overview</Tabs.Tab>
            <Tabs.Tab value="system">System</Tabs.Tab>
            {isAdmin && <Tabs.Tab value="install">Install / Renew</Tabs.Tab>}
            {isAdmin && <Tabs.Tab value="keys">Public keys</Tabs.Tab>}
          </Tabs.List>

          <Tabs.Panel value="overview" pt="md">
            <Card withBorder>
              <Stack gap="sm">
                {r.claims ? (
                  <>
                    <Group>
                      <Text fw={500} w={180}>Customer</Text>
                      <Text>{r.claims.dbx_customer_name || r.claims.sub}</Text>
                    </Group>
                    {r.claims.dbx_contact_email && (
                      <Group>
                        <Text fw={500} w={180}>Contact</Text>
                        <Text><a href={`mailto:${r.claims.dbx_contact_email}`}>{r.claims.dbx_contact_email}</a></Text>
                      </Group>
                    )}
                    <Group>
                      <Text fw={500} w={180}>License ID</Text>
                      <Text ff="monospace" size="sm">{r.claims.jti || '—'}</Text>
                    </Group>
                    <Group>
                      <Text fw={500} w={180}>Issued</Text>
                      <Text>{issuedAt?.toLocaleString()}</Text>
                    </Group>
                    <Group>
                      <Text fw={500} w={180}>Expires</Text>
                      <Text>
                        {expiresAt?.toLocaleString()}
                        {' '}
                        <Text component="span" c="dimmed" size="sm">
                          ({r.days_until_expiry >= 0 ? `in ${r.days_until_expiry} days` : `${Math.abs(r.days_until_expiry)} days ago`})
                        </Text>
                      </Text>
                    </Group>
                    <Group align="flex-start">
                      <Text fw={500} w={180}>Features</Text>
                      <Group gap={6}>
                        {r.claims.dbx_features.length === 0
                          ? <Text c="dimmed">none</Text>
                          : r.claims.dbx_features.map(f => <Badge key={f} variant="light">{f}</Badge>)}
                      </Group>
                    </Group>
                    <Group align="flex-start">
                      <Text fw={500} w={180}>Limits</Text>
                      <Stack gap={4}>
                        <Text size="sm">Users: {fmtCap(r.claims.dbx_max_users)}</Text>
                        <Text size="sm">Projects: {fmtCap(r.claims.dbx_max_projects)}</Text>
                        <Text size="sm">Data sources: {fmtCap(r.claims.dbx_max_data_sources)}</Text>
                        <Text size="sm">Deployments: {fmtCap(r.claims.dbx_max_deployments)} <Text component="span" c="dimmed">(advisory — sales/contract enforces)</Text></Text>
                      </Stack>
                    </Group>
                  </>
                ) : (
                  <Text c="dimmed">No license installed.</Text>
                )}
              </Stack>
            </Card>
          </Tabs.Panel>

          <Tabs.Panel value="system" pt="md">
            <Stack gap="md">
              <Text size="sm" c="dimmed">
                Components running in this deployment and the versions they report. Workers that ship as their own image self-report a version and a last-seen heartbeat; in-process plugins share the API image version.
              </Text>
              {systemError && (
                <Alert icon={<IconAlertTriangle size={16} />} color="red" title="Failed to load system inventory" variant="light">
                  {systemError}
                </Alert>
              )}
              {systemLoading && <Text c="dimmed">Loading…</Text>}
              {!systemLoading && !systemError && (
                <SystemInventory components={withDashboardSelf(components, dashboardSelf)} />
              )}
            </Stack>
          </Tabs.Panel>

          {isAdmin && (
            <Tabs.Panel value="install" pt="md">
              <Card withBorder>
                <Stack>
                  <Text size="sm" c="dimmed">
                    Paste the JWT you received from DecisionBox sales. The license will be verified against the keys baked into this binary, persisted in MongoDB, and applied immediately — no restart needed.
                  </Text>
                  <Textarea
                    placeholder="eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6ImsyMDI2LTAxIn0..."
                    minRows={6}
                    autosize
                    value={jwtInput}
                    onChange={(e) => setJwtInput(e.currentTarget.value)}
                  />
                  <Group justify="flex-end">
                    <Button leftSection={<IconUpload size={16} />} onClick={onInstall} loading={installing}>
                      Install license
                    </Button>
                  </Group>
                </Stack>
              </Card>
            </Tabs.Panel>
          )}

          {isAdmin && (
            <Tabs.Panel value="keys" pt="md">
              <Card withBorder>
                <Stack gap="sm">
                  <Text size="sm" c="dimmed">
                    Public-key fingerprints baked into this binary. DecisionBox support uses these to verify a license was signed by a key your binary trusts.
                  </Text>
                  {keysError && (
                    <Alert color="red" icon={<IconAlertTriangle size={16} />} title="Failed to load public keys">
                      {keysError}
                    </Alert>
                  )}
                  <Table>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>KID</Table.Th>
                        <Table.Th>Algorithm</Table.Th>
                        <Table.Th>Fingerprint</Table.Th>
                        <Table.Th>Status</Table.Th>
                        <Table.Th>Added</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {keys.length === 0 ? (
                        <Table.Tr><Table.Td colSpan={5}><Text c="dimmed">No keys reported.</Text></Table.Td></Table.Tr>
                      ) : (
                        keys.map(k => (
                          <Table.Tr key={k.kid}>
                            <Table.Td><Group gap={6}><IconKey size={14} />{k.kid}</Group></Table.Td>
                            <Table.Td>{k.alg}</Table.Td>
                            <Table.Td ff="monospace">{k.fingerprint}</Table.Td>
                            <Table.Td>
                              {k.revoked
                                ? <Badge color="red">revoked</Badge>
                                : k.active
                                  ? <Badge color="green">active</Badge>
                                  : <Badge color="gray">retired</Badge>}
                            </Table.Td>
                            <Table.Td>{k.added || '—'}</Table.Td>
                          </Table.Tr>
                        ))
                      )}
                    </Table.Tbody>
                  </Table>
                </Stack>
              </Card>
            </Tabs.Panel>
          )}
        </Tabs>
      </Stack>
    </Shell>
  );
}

function fmtCap(n: number): string {
  if (n === -1) return 'unlimited';
  return String(n);
}
