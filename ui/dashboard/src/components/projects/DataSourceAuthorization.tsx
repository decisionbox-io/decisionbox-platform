'use client';

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Group, Loader, Select, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconCheck, IconPlugConnected } from '@tabler/icons-react';
import type { AuthMethod } from '@/lib/api';
import { useRole } from '@/lib/role';
import { CREDENTIAL_REF } from '@/lib/datasource-oauth-api';
import { useDataSourceConnections } from '@/lib/datasource-connections';
import { Warehouse, warehousesApi } from '@/lib/warehouses-api';

// How a data source that signs in gets its credential.
//
// It does not have one. The credential is the grant a connection holds, so this
// picks a connection rather than starting a consent — and one consent can serve
// several data sources, which is the whole reason the grant lives there.
//
// Two things can be missing, and different people fix them. The deployment may
// have no registered OAuth client, which is an administrator's job; and this
// project may have no connection yet, which needs someone who can make one.

/** CONNECT is the Select sentinel for "authorize a new account". */
const CONNECT = '__connect__';

interface Props {
  projectId: string;
  warehouseId: string;
  /** The data source as saved, so its current connection can be preselected. */
  warehouse: Warehouse;
  /** The provider's declared three-legged method. */
  method: AuthMethod;
  /** Refresh the caller's view once the data source has been rewritten. */
  onChanged?: () => void;
}

export default function DataSourceAuthorization({
  projectId, warehouseId, warehouse, method, onChanged,
}: Props) {
  const { isAdmin } = useRole();
  // `provider` is the data source (ga4) — what a connection was obtained FOR,
  // and what its scopes cover. Whose app registration redeems the code (google)
  // is the method's business, and the hook's.
  const provider = warehouse.provider;
  const saved = warehouse.config?.[CREDENTIAL_REF] || '';

  const { connections, loading, error, connecting, connect, reload } =
    useDataSourceConnections(projectId, provider, method);
  const [selected, setSelected] = useState(saved);

  // The data source is no longer the only writer of this reference: the
  // add/edit form can save one too, and the page reuses this component for the
  // same warehouse afterwards. Seeded once, the card would keep showing the
  // connection that was there before the edit — or the "no connection yet"
  // warning for a source that now has one.
  const seeded = useRef(saved);
  useEffect(() => {
    setSelected(saved);
    if (saved === seeded.current) return;
    seeded.current = saved;
    // The form may have made this connection after our list was fetched, in
    // which case the Select has no option for it and shows nothing at all —
    // a data source that looks unconnected the moment it was connected.
    reload();
  }, [saved, reload]);
  const [attaching, setAttaching] = useState(false);
  const busy = attaching || connecting;

  // attach rewrites the data source to read the chosen connection's grant. The
  // reference is the connection's id: the agent composes the secret slot from
  // it, so nothing here names a key.
  const attach = async (connectionId: string) => {
    setAttaching(true);
    try {
      await warehousesApi.edit(projectId, warehouseId, {
        provider,
        label: warehouse.label,
        description: warehouse.description,
        card: warehouse.card,
        domain: warehouse.domain,
        project_id: warehouse.project_id,
        datasets: warehouse.datasets || [],
        location: warehouse.location,
        filter_field: warehouse.filter_field,
        filter_value: warehouse.filter_value,
        config: { ...(warehouse.config || {}), [CREDENTIAL_REF]: connectionId },
      });
      setSelected(connectionId);
      notifications.show({
        color: 'green', icon: <IconCheck />, title: 'Connected',
        message: 'This data source now reads the connection you chose.',
      });
      onChanged?.();
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Could not attach the connection',
        message: (e as Error).message,
      });
    } finally {
      setAttaching(false);
    }
  };

  // connectAndAttach turns a fresh consent into a connection this data source
  // reads. Unlike the add/edit form there is a data source to write to, so the
  // choice takes effect immediately rather than waiting for a Save.
  const connectAndAttach = async () => {
    try {
      const created = await connect();
      await attach(created.id);
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Could not connect',
        message: (e as Error).message,
      });
    }
  };

  if (loading) {
    return <Group gap="xs"><Loader size="xs" /><Text size="xs" c="dimmed">Loading connections…</Text></Group>;
  }

  const options = [
    ...connections.map((c) => ({
      value: c.id,
      label: c.status === 'degraded'
        ? `${c.display_name} (reconnect needed)`
        : c.display_name,
    })),
    ...(isAdmin ? [{ value: CONNECT, label: `${method.name}…` }] : []),
  ];

  return (
    <Stack gap="xs">
      {error && <Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert>}

      <Group gap="xs" align="flex-end" wrap="nowrap">
        <Select
          size="xs"
          style={{ flex: 1 }}
          label="Connection"
          description="The authorized account this data source reads as. One connection can serve several data sources."
          placeholder={connections.length === 0 ? 'No connection yet' : 'Choose a connection'}
          data={options}
          value={selected || null}
          disabled={busy}
          onChange={(value) => {
            if (!value) return;
            if (value === CONNECT) {
              void connectAndAttach();
              return;
            }
            void attach(value);
          }}
          data-testid="datasource-connection-select"
        />
        {isAdmin && connections.length === 0 && (
          <Button
            size="xs"
            leftSection={<IconPlugConnected size={14} />}
            loading={busy}
            onClick={() => void connectAndAttach()}
            data-testid="datasource-connect"
          >
            {method.name}
          </Button>
        )}
      </Group>

      {!selected && (
        <Alert color="yellow" icon={<IconAlertCircle size={16} />} p="xs">
          <Text size="xs">
            This data source has no connection yet, so it cannot authenticate.{' '}
            {isAdmin
              ? 'Authorize an account above, or choose one this project already has.'
              : 'Ask an administrator to authorize an account for it.'}
          </Text>
        </Alert>
      )}
    </Stack>
  );
}
