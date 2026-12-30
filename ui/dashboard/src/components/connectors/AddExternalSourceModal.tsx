'use client';

import { useEffect, useState } from 'react';
import {
  Alert, Button, Checkbox, Group, Loader, Modal, Select, Stack, Text, TextInput,
} from '@mantine/core';
import { IconAlertCircle, IconBrandGoogleDrive, IconFolder, IconPlus } from '@tabler/icons-react';
import {
  Connection, ConnectorConfig, GDRIVE_KIND, connectorsApi, summarizeSelections,
} from '@/lib/connectors-api';
import { PickedItem, Source, sourcesApi } from '@/lib/sources-api';
import { createGoogleDrivePicker } from './google-drive-picker';

// NEW_CONNECTION is the Select sentinel for "sign in to another account".
const NEW_CONNECTION = '__new__';

export interface AddExternalSourceModalProps {
  opened: boolean;
  onClose: () => void;
  projectId: string;
  // onCreated receives the pending group source so the caller can show it
  // immediately — ingestion continues asynchronously in the worker.
  onCreated: (source: Source) => void;
}

// AddExternalSourceModal walks an admin through: pick (or create) a Google Drive
// connection → open the native Picker → name the selection and acknowledge that
// every project member will be able to see its content → create the source.
export default function AddExternalSourceModal({
  opened, onClose, projectId, onCreated,
}: AddExternalSourceModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [config, setConfig] = useState<ConnectorConfig | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionId, setConnectionId] = useState<string>('');

  const [picking, setPicking] = useState(false);
  const [selections, setSelections] = useState<PickedItem[]>([]);

  const [name, setName] = useState('');
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!opened) return;
    let cancelled = false;

    setLoading(true);
    setError(null);
    setSelections([]);
    setName('');
    setConsent(false);

    Promise.all([
      connectorsApi.getConfig(GDRIVE_KIND),
      connectorsApi.listConnections(projectId),
    ])
      .then(([cfg, list]) => {
        if (cancelled) return;
        setConfig(cfg);
        // A project's connections are not all Drive's. A data source that
        // signs in holds one through the same routes, for the same provider,
        // and its grant covers Analytics rather than files — offering it here
        // would hand the picker a connection no connector can even be built
        // for. Every picker filters by the consumer it is picking for.
        const conns = (list.connections || []).filter((c) => c.consumer === GDRIVE_KIND);
        setConnections(conns);
        setConnectionId(conns.length > 0 ? conns[0].id : NEW_CONNECTION);
      })
      .catch((e) => !cancelled && setError((e as Error).message))
      .finally(() => !cancelled && setLoading(false));

    return () => { cancelled = true; };
  }, [opened, projectId]);

  // openPicker resolves a picker token — by signing in to a new account, or by
  // minting one for an existing connection — and then opens the native Picker.
  const openPicker = async () => {
    if (!config) return;
    setPicking(true);
    setError(null);
    try {
      const adapter = createGoogleDrivePicker({
        client_id: config.config.client_id,
        api_key: config.config.api_key,
        app_id: config.config.app_id,
      });

      let activeConnectionId = connectionId;
      let accessToken: string;

      if (connectionId === NEW_CONNECTION) {
        const { code } = await adapter.signIn();
        const created = await connectorsApi.createConnection(projectId, {
          consumer: GDRIVE_KIND, code,
        });
        setConnections((prev) => [created.connection, ...prev]);
        activeConnectionId = created.connection.id;
        setConnectionId(activeConnectionId);
        accessToken = created.picker_token?.access_token
          // The connection is durable even if minting failed; mint one now.
          || (await connectorsApi.pickerToken(projectId, activeConnectionId)).access_token;
      } else {
        accessToken = (await connectorsApi.pickerToken(projectId, activeConnectionId)).access_token;
      }

      const picked = await adapter.pick(accessToken);
      if (picked.length === 0) return; // cancelled
      setSelections(picked);
      // A new pick is a different set of files, so any prior consent no longer
      // applies — the admin must re-acknowledge for what they just chose, or the
      // submit could vouch for files they never saw.
      setConsent(false);
      if (!name.trim()) {
        setName(picked.length === 1 ? picked[0].name : `${picked.length} items from Google Drive`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPicking(false);
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await sourcesApi.createExternal(projectId, {
        connection_id: connectionId,
        name: name.trim(),
        selections,
        consent: true,
      });
      onCreated(created);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const connectionOptions = [
    ...connections.map((c) => ({
      value: c.id,
      label: c.status === 'degraded'
        ? `${c.display_name} (reconnect needed)`
        : c.display_name,
    })),
    { value: NEW_CONNECTION, label: 'Sign in to another Google account…' },
  ];

  const canSubmit =
    !!connectionId && connectionId !== NEW_CONNECTION &&
    selections.length > 0 && name.trim().length > 0 && consent && !submitting;

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={
        <Group gap="xs">
          <IconBrandGoogleDrive size={18} />
          <Text fw={600}>Add from Google Drive</Text>
        </Group>
      }
      centered
      size="lg"
    >
      {loading ? (
        <Group justify="center" my="xl"><Loader /></Group>
      ) : (
        <Stack gap="md">
          {error && (
            <Alert color="red" icon={<IconAlertCircle />} title="Something went wrong" data-testid="external-source-error">
              {error}
            </Alert>
          )}

          {/* When the config never loaded (config is null), the error Alert
              above is the whole story — rendering the picker controls would just
              give a button that silently no-ops, since openPicker needs config. */}
          {!config ? null : !config.configured ? (
            <Alert color="yellow" icon={<IconAlertCircle />} title="Google Drive is not configured">
              An instance administrator must register a Google Cloud OAuth app before
              projects can connect Drive accounts. The setup steps are on the
              Integrations → Google Drive tab, which only an instance administrator
              can open.
            </Alert>
          ) : (
            <>
              <Select
                label="Google account"
                description="A connection is authorized once and reused across sources."
                data={connectionOptions}
                value={connectionId}
                onChange={(v) => { setConnectionId(v || NEW_CONNECTION); setSelections([]); setConsent(false); }}
                allowDeselect={false}
                data-testid="connection-select"
              />

              <Group gap="xs" align="center">
                <Button
                  variant="default"
                  leftSection={selections.length > 0 ? <IconFolder size={16} /> : <IconPlus size={16} />}
                  onClick={openPicker}
                  loading={picking}
                  data-testid="open-picker-button"
                >
                  {selections.length > 0 ? 'Change selection' : 'Choose files and folders'}
                </Button>
                {selections.length > 0 && (
                  <Text size="sm" c="dimmed" data-testid="selection-summary">
                    {summarizeSelections(selections)} selected
                  </Text>
                )}
              </Group>

              <TextInput
                label="Source name"
                placeholder="e.g. Marketing handbook"
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                disabled={selections.length === 0}
                data-testid="external-source-name"
              />

              <Checkbox
                checked={consent}
                onChange={(e) => setConsent(e.currentTarget.checked)}
                disabled={selections.length === 0}
                data-testid="consent-checkbox"
                label={
                  <Text size="sm">
                    I understand that <strong>every member of this project</strong> will be able
                    to see this content through the agent&apos;s answers and citations, even if they
                    cannot open these files in Google Drive. File contents are also sent to the
                    project&apos;s embedding provider.
                  </Text>
                }
              />

              <Text size="xs" c="dimmed">
                Google Docs, Sheets and Slides are converted automatically. PDFs and other
                unsupported files are skipped and listed in the sync summary.
              </Text>

              <Group justify="flex-end">
                <Button variant="default" onClick={onClose}>Cancel</Button>
                <Button onClick={submit} loading={submitting} disabled={!canSubmit} data-testid="create-external-source">
                  Add source
                </Button>
              </Group>
            </>
          )}
        </Stack>
      )}
    </Modal>
  );
}
