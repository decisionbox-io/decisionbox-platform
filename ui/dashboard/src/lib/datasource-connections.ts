'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AuthMethod } from '@/lib/api';
import { Connection, connectorsApi } from '@/lib/connectors-api';
import { datasourceOAuthApi } from '@/lib/datasource-oauth-api';
import { consentScopes, requestGoogleCode } from '@/lib/google-signin';

// The connections a data source that signs in can read, and the consent that
// makes another one.
//
// It is a hook rather than a component because the same two operations are
// needed in two shapes: the data source's own card, which attaches a
// connection immediately, and the add/edit form, which only records the
// choice until Save. Sharing the list-and-consent half is what keeps those
// two from drifting into two different answers about which connections a
// source may use.

export interface DataSourceConnections {
  connections: Connection[];
  loading: boolean;
  /** A failure to LIST. A failure to connect is thrown by connect instead,
   *  because the caller raised that action and has somewhere to report it. */
  error: string | null;
  connecting: boolean;
  /** Opens the provider's consent popup and returns the new connection. */
  connect: () => Promise<Connection>;
  /** Fetches the list again. For a caller that learns a connection was made
   *  somewhere else — the add/edit form, say — and whose own list predates it. */
  reload: () => void;
}

export function useDataSourceConnections(
  projectId: string,
  /** The data source (ga4): what a connection was obtained FOR. */
  provider: string,
  method: AuthMethod,
): DataSourceConnections {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((n) => n + 1), []);

  // The list is fetched per consumer, and a form can change consumer while a
  // request is in flight — at which point the older response is not merely
  // late, it is wrong: it was filtered for the source the customer just moved
  // off, and choosing from it would name a connection this source cannot use.
  // The guard drops it rather than letting it win by arriving last.
  useEffect(() => {
    let current = true;
    setLoading(true);
    (async () => {
      try {
        const { connections: all } = await connectorsApi.listConnections(projectId);
        if (!current) return;
        // A grant covers the scopes its consent asked for. One made for
        // something else would authenticate and read nothing, so it is not
        // offered here.
        setConnections((all || []).filter((c) => c.consumer === provider));
        setError(null);
      } catch (e) {
        if (current) setError((e as Error).message);
      } finally {
        if (current) setLoading(false);
      }
    })();
    return () => { current = false; };
  }, [projectId, provider, refresh]);

  // The client id comes from the deployment's own registration — an admin-only
  // read, which is why connecting is an admin action.
  const connect = useCallback(async (): Promise<Connection> => {
    setConnecting(true);
    try {
      const auth = method.authorization;
      if (!auth?.provider) {
        throw new Error('this data source does not declare which OAuth application it signs in with');
      }
      const app = await datasourceOAuthApi.getApp(auth.provider);
      if (!app.configured) {
        throw new Error(`this deployment has no complete OAuth app registered for ${auth.provider} — add one under Integrations first`);
      }
      const code = await requestGoogleCode(app.client_id, consentScopes(auth));
      const { connection } = await connectorsApi.createConnection(projectId, { consumer: provider, code });
      setConnections((prev) => [connection, ...prev]);
      return connection;
    } finally {
      setConnecting(false);
    }
  }, [projectId, provider, method]);

  return { connections, loading, error, connecting, connect, reload };
}
