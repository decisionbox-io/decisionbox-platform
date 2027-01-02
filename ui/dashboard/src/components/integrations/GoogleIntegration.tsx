'use client';

import { useCallback, useEffect, useState } from 'react';
import { Alert, Anchor, Badge, Button, Group, List, Loader, Stack, Text, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconBrandGoogle, IconBrandGoogleDrive, IconCheck } from '@tabler/icons-react';
import {
  ConnectorConfig, ConnectorConfigField, GDRIVE_KIND, connectorsApi,
} from '@/lib/connectors-api';
import { OAuthAppRegistration, datasourceOAuthApi } from '@/lib/datasource-oauth-api';

// The deployment's Google setup, in the order an administrator does it.
//
// One OAuth client, registered once, used by everything on the deployment that
// authenticates against Google — Drive and an Analytics data source alike. A
// customer who registers a client for one should never be asked to register a
// second for the next.
//
// Each consumer then needs whatever is its own. Drive needs the Picker's API key
// and project number; a data source needs neither. So readiness is reported per
// consumer rather than once: the registration can be complete while Drive is
// still missing a field, and saying "not configured" for both would send an
// admin back to a form that is already done.

/** GOOGLE_PROVIDER is the OAuth provider these consumers share. */
export const GOOGLE_PROVIDER = 'google';

// ownFields narrows a connector's config to the fields it actually declares.
//
// The GET body carries one value that is NOT the connector's: client_id, read
// from the shared Google registration because Google Identity Services needs it
// in the browser. Seeding the form from the whole body would post it back on
// save, and the connector's PUT refuses the shared registration's fields on
// purpose — one connector's form must not be able to rewrite the client every
// other Google feature authenticates with.
function ownFields(cfg: ConnectorConfig): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of cfg.config_fields || []) {
    out[f.key] = cfg.config[f.key] || '';
  }
  return out;
}

const cardStyle = {
  border: '1px solid var(--db-border-default)',
  borderRadius: 'var(--db-radius)',
  padding: 20,
};

export default function GoogleIntegration() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [app, setApp] = useState<OAuthAppRegistration | null>(null);
  const [appFields, setAppFields] = useState<Record<string, string>>({});
  const [savingApp, setSavingApp] = useState(false);

  // Drive is one consumer of the registration, and an optional one: a
  // deployment that runs Analytics without knowledge sources has no Drive
  // connector at all, and its absence is not an error.
  const [drive, setDrive] = useState<ConnectorConfig | null>(null);
  const [driveFields, setDriveFields] = useState<Record<string, string>>({});
  const [savingDrive, setSavingDrive] = useState(false);

  // The origin the OAuth client must have registered. Showing it removes the
  // commonest cause of a failed exchange: a redirect URI that differs from the
  // one the code was issued against, rejected with an error naming nothing.
  const expectedOrigin = typeof window === 'undefined' ? '' : window.location.origin;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const registration = await datasourceOAuthApi.getApp(GOOGLE_PROVIDER);
      setApp(registration);
      setAppFields({
        client_id: registration.client_id,
        client_secret: '',
        redirect_uri: registration.redirect_uri || expectedOrigin,
      });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
      return;
    }

    try {
      const cfg = await connectorsApi.getConfig(GDRIVE_KIND);
      setDrive(cfg);
      setDriveFields(ownFields(cfg));
    } catch {
      // No Drive connector on this deployment. The registration above still
      // stands on its own, so this is a card that does not render rather than a
      // failure to report.
      setDrive(null);
    }
    setLoading(false);
  }, [expectedOrigin]);

  useEffect(() => { void load(); }, [load]);

  const saveApp = async () => {
    setSavingApp(true);
    try {
      const result = await datasourceOAuthApi.saveApp(GOOGLE_PROVIDER, appFields);
      setApp(result);
      setAppFields((prev) => ({ ...prev, client_secret: '' }));
      // Drive's readiness depends on this, so re-read it rather than leave a
      // stale pill next to a registration that just changed.
      await load();
      notifications.show({
        color: result.configured ? 'green' : 'yellow',
        icon: result.configured ? <IconCheck /> : <IconAlertCircle />,
        title: result.configured ? 'Google app registered' : 'Registration incomplete',
        message: result.configured
          ? 'Everything on this deployment that connects to Google uses this client.'
          : 'A client ID, client secret and redirect URI are all required.',
      });
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Save failed', message: (e as Error).message,
      });
    } finally {
      setSavingApp(false);
    }
  };

  const saveDrive = async () => {
    setSavingDrive(true);
    try {
      const result = await connectorsApi.saveConfig(GDRIVE_KIND, driveFields);
      const refreshed = await connectorsApi.getConfig(GDRIVE_KIND);
      setDrive(refreshed);
      setDriveFields(ownFields(refreshed));
      notifications.show({
        color: result.configured ? 'green' : 'yellow',
        icon: result.configured ? <IconCheck /> : <IconAlertCircle />,
        title: result.configured ? 'Google Drive ready' : 'Google Drive not ready yet',
        message: result.configured
          ? 'Project admins can now connect Drive accounts.'
          : 'The Picker needs both an API key and an App ID.',
      });
    } catch (e) {
      notifications.show({
        color: 'red', icon: <IconAlertCircle />, title: 'Save failed', message: (e as Error).message,
      });
    } finally {
      setSavingDrive(false);
    }
  };

  const renderDriveField = (field: ConnectorConfigField) => (
    <TextInput
      key={field.key}
      size="xs"
      label={field.label}
      placeholder={field.placeholder}
      type={field.type === 'credential' ? 'password' : 'text'}
      value={driveFields[field.key] || ''}
      // Read the value out of the event before the state updater runs. React
      // nulls currentTarget as soon as the handler returns, and the functional
      // updater is invoked later, in the render phase — reading it in there
      // throws "Cannot read properties of null".
      onChange={(e) => {
        const { value } = e.currentTarget;
        setDriveFields((prev) => ({ ...prev, [field.key]: value }));
      }}
      required={field.required}
      data-testid={`gdrive-field-${field.key}`}
      description={field.description || undefined}
    />
  );

  if (loading) {
    return <Group justify="center" my="xl"><Loader /></Group>;
  }

  if (error) {
    return (
      <Alert color="red" icon={<IconAlertCircle />} title="Failed to load configuration">
        {error}
      </Alert>
    );
  }

  return (
    <Stack gap="md">
      <div style={cardStyle}>
        <Stack gap="sm">
          <Group justify="space-between">
            <Group gap="xs">
              <IconBrandGoogle size={18} />
              <Text fw={600} size="sm">Google app registration</Text>
            </Group>
            {app?.configured && (
              <Badge size="sm" color="green" variant="light" data-testid="google-registered-pill">
                Registered
              </Badge>
            )}
          </Group>

          <Text size="xs" c="dimmed">
            One OAuth client for this deployment, shared by everything that connects to
            Google. You own it, so consent screens carry your organization&apos;s name and no
            data flows through a DecisionBox-owned app. In the{' '}
            <Anchor size="xs" href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">
              Google Cloud console
            </Anchor>:
          </Text>

          <List size="xs" c="dimmed" type="ordered" spacing={4}>
            <List.Item>Pick or create a Google Cloud project.</List.Item>
            <List.Item>
              Configure the <b>OAuth consent screen</b>, adding the scopes each feature you
              use asks for. Choose <b>Internal</b> if all users share one Google Workspace
              organization — an External app needs Google&apos;s annual security assessment
              for a restricted scope such as <code>drive.readonly</code>.
            </List.Item>
            <List.Item>
              Create an <b>OAuth 2.0 Client ID → Web application</b>. Add this dashboard&apos;s
              origin (no path, no trailing slash) as <b>both</b> an authorized JavaScript
              origin <b>and</b> an authorized redirect URI — Google rejects the code exchange
              with <code>invalid_grant</code> otherwise.
            </List.Item>
          </List>

          <TextInput
            size="xs"
            label="OAuth Client ID"
            required
            value={appFields.client_id || ''}
            onChange={(e) => {
              const { value } = e.currentTarget;
              setAppFields((prev) => ({ ...prev, client_id: value }));
            }}
            data-testid="google-app-client-id"
          />
          <TextInput
            size="xs"
            label="OAuth Client Secret"
            type="password"
            required={!app?.has_client_secret}
            placeholder={app?.has_client_secret ? 'Stored — leave empty to keep it' : ''}
            description={app?.has_client_secret
              ? 'A secret is stored. Leave this empty to keep it.'
              : 'Stored encrypted; never returned.'}
            value={appFields.client_secret || ''}
            onChange={(e) => {
              const { value } = e.currentTarget;
              setAppFields((prev) => ({ ...prev, client_secret: value }));
            }}
            data-testid="google-app-client-secret"
          />
          <TextInput
            size="xs"
            label="Redirect URI"
            required
            description={
              <>
                The dashboard origin, registered on the OAuth client. For this deployment
                that is <Anchor component="span" fw={600}>{expectedOrigin}</Anchor>.
              </>
            }
            value={appFields.redirect_uri || ''}
            onChange={(e) => {
              const { value } = e.currentTarget;
              setAppFields((prev) => ({ ...prev, redirect_uri: value }));
            }}
            data-testid="google-app-redirect-uri"
          />

          <Alert color="yellow" variant="light" icon={<IconAlertCircle />} p="xs">
            <Text size="xs">
              Rotating or removing this client invalidates every existing grant — Drive
              connections and Analytics data sources alike, since they all authenticate
              with it. Everyone affected has to reconnect.
            </Text>
          </Alert>

          <Group justify="flex-end">
            <Button size="xs" onClick={saveApp} loading={savingApp} data-testid="google-save-app">
              Save registration
            </Button>
          </Group>
        </Stack>
      </div>

      {drive && (
        <div style={cardStyle}>
          <Stack gap="sm">
            <Group justify="space-between">
              <Group gap="xs">
                <IconBrandGoogleDrive size={18} />
                <Text fw={600} size="sm">Google Drive</Text>
              </Group>
              <Badge
                size="sm"
                color={drive.configured ? 'green' : 'gray'}
                variant="light"
                data-testid="gdrive-configured-pill"
              >
                {drive.configured ? 'Ready' : 'Not ready'}
              </Badge>
            </Group>

            {!drive.registration_complete && (
              <Alert color="yellow" variant="light" icon={<IconAlertCircle />} p="xs">
                <Text size="xs">Register the Google app above first — Drive signs in with it.</Text>
              </Alert>
            )}

            <Text size="xs" c="dimmed">
              What the native Picker needs on top of the shared client. Enable the{' '}
              <b>Google Drive API</b> and the <b>Google Picker API</b> on the same Google Cloud
              project, create an <b>API key</b> restricted to the Picker API and this
              dashboard&apos;s HTTP referrer, and use your Google Cloud <b>project number</b>{' '}
              (not the project ID) as the App ID.
            </Text>

            {(drive.config_fields || []).map(renderDriveField)}

            <Group justify="flex-end">
              <Button size="xs" onClick={saveDrive} loading={savingDrive} data-testid="gdrive-save-config">
                Save Drive settings
              </Button>
            </Group>
          </Stack>
        </div>
      )}
    </Stack>
  );
}
