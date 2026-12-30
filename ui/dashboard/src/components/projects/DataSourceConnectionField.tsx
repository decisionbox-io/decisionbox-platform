'use client';

import { useEffect, useRef } from 'react';
import { Alert, Group, Loader, Select, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle } from '@tabler/icons-react';
import type { AuthMethod } from '@/lib/api';
import { useRole } from '@/lib/role';
import { useDataSourceConnections } from '@/lib/datasource-connections';

// The connection a data source will read, chosen while it is being added.
//
// A three-legged method has no credential to type, and the community form says
// so — authorize the source once it has been saved. That leaves the customer
// adding a source that cannot authenticate and then hunting for where to fix
// it, so this replaces the notice wherever a connection can be chosen up front.
//
// It differs from the card's picker in the one way that matters: there is no
// data source yet to attach anything to, so it records the choice in the form
// and lets Save carry it. Making the connection itself still happens now —
// a connection does not need a data source to exist, which is the point of
// holding the grant on the connection rather than on the source.

/** CONNECT is the Select sentinel for "authorize a new account". */
const CONNECT = '__connect__';

interface Props {
  projectId: string;
  /** The data source (ga4): what a connection is obtained FOR. */
  provider: string;
  /** The provider's declared three-legged method. */
  method: AuthMethod;
  /** The connection id currently recorded in the form, if any. */
  value: string;
  onChange: (connectionId: string) => void;
  /** Reports a consent in flight, so the form can refuse to save under it.
   *  The popup can stay open for as long as it takes someone to choose an
   *  account, and a save during that window writes the source without the
   *  connection and then closes over the answer. */
  onBusyChange?: (busy: boolean) => void;
}

export default function DataSourceConnectionField({
  projectId, provider, method, value, onChange, onBusyChange,
}: Props) {
  const { isAdmin } = useRole();
  const { connections, loading, error, connecting, connect } =
    useDataSourceConnections(projectId, provider, method);

  // A consent that no longer has anywhere to land must not keep the form
  // blocked. Changing the auth method unmounts this field with the popup still
  // open, and without the cleanup the parent stays busy for good — Save
  // disabled on a form that has nothing to wait for.
  useEffect(() => {
    onBusyChange?.(connecting);
    return () => onBusyChange?.(false);
  }, [connecting, onBusyChange]);

  // Whether this field is still the one the form is showing. The popup outlives
  // it easily — it is open for as long as choosing an account takes — and a
  // completion that arrives afterwards is answering a question nobody is
  // asking any more.
  const mounted = useRef(true);
  useEffect(() => {
    // Set on setup, not merely cleared on teardown: React's development mode
    // mounts, unmounts and remounts to probe for exactly this kind of state,
    // and a ref that is only ever cleared stays cleared — after which every
    // consent would be discarded as stale.
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (loading) {
    return <Group gap="xs"><Loader size="xs" /><Text size="xs" c="dimmed">Loading connections…</Text></Group>;
  }

  const options = [
    ...connections.map((c) => ({
      value: c.id,
      label: c.status === 'degraded' ? `${c.display_name} (reconnect needed)` : c.display_name,
    })),
    ...(isAdmin ? [{ value: CONNECT, label: `${method.name}…` }] : []),
  ];

  const choose = async (chosen: string) => {
    if (chosen !== CONNECT) {
      onChange(chosen);
      return;
    }
    try {
      const created = await connect();
      if (!mounted.current) return;
      onChange(created.id);
    } catch (e) {
      if (!mounted.current) return;
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Could not connect',
        message: (e as Error).message,
      });
    }
  };

  return (
    <Stack gap="xs">
      {error && <Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert>}

      <Select
        label="Connection"
        description="The authorized account this data source reads as. One connection can serve several data sources."
        placeholder={connections.length === 0 ? 'No connection yet' : 'Choose a connection'}
        data={options}
        value={value || null}
        disabled={connecting}
        onChange={(v) => { if (v) void choose(v); }}
        data-testid="datasource-connection-field"
      />

      {!value && (
        <Text size="xs" c="dimmed">
          {isAdmin
            ? 'You can save without one and authorize later, but the data source cannot read anything until you do.'
            : 'You can save without one, but an administrator has to authorize an account before this data source can read anything.'}
        </Text>
      )}
    </Stack>
  );
}
