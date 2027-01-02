'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  Alert, Button, Group, Loader, Select, Stack, Switch, Tabs, Text, TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconBrandGoogle, IconBrandSlack, IconCheck, IconMail, IconPlugConnected, IconSend, IconShieldCheck, IconTrash,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { api, Project } from '@/lib/api';
import { useRole } from '@/lib/role';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { slackApi, SlackConfig, ProjectChannel } from '@/lib/slack-api';
import EmailIntegration from '@/components/integrations/EmailIntegration';
import GoogleIntegration from '@/components/integrations/GoogleIntegration';
import { connectorsApi } from '@/lib/connectors-api';

const SEVERITY_OPTIONS = [
  { value: 'critical', label: 'Critical only' },
  { value: 'high', label: 'High and above' },
  { value: 'medium', label: 'Medium and above' },
  { value: 'low', label: 'All severities' },
];

export default function IntegrationsPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin } = useRole();
  // Plan/license gate — Integrations gates on the connectors surface; render the
  // upgrade page instead of firing its (gated) fetches when unavailable.
  const { enabled: integrationsEnabled, loading: capsLoading } = useFeatureEnabled('integrations');

  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // The Google tab holds the deployment's Google app registration, which only
  // an admin may read — the route 403s for everyone else. And the connection
  // routes it sits beside are off by default, so they 404 unless the operator
  // enabled a feature that uses them. The tab appears only when both are
  // satisfied, so it never opens onto an error page.
  const [googleAvailable, setGoogleAvailable] = useState(false);
  useEffect(() => {
    // Don't probe /connections until Integrations is confirmed available — the
    // upgrade page renders otherwise, and the probe would be a gated 404 in the
    // audit trail for a deployment without the feature.
    if (!id || !isAdmin || capsLoading || !integrationsEnabled) {
      setGoogleAvailable(false);
      return;
    }
    let cancelled = false;
    connectorsApi.available(id).then((ok) => {
      if (!cancelled) setGoogleAvailable(ok);
    });
    return () => { cancelled = true; };
  }, [id, isAdmin, capsLoading, integrationsEnabled]);

  // Slack instance config
  const [slackConfig, setSlackConfig] = useState<SlackConfig | null>(null);
  const [botToken, setBotToken] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const [dashboardUrl, setDashboardUrl] = useState('');
  const [defaultChannel, setDefaultChannel] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  // Slack project channel
  const [projectChannel, setProjectChannel] = useState<ProjectChannel | null>(null);
  const [channelId, setChannelId] = useState('');
  const [channelEnabled, setChannelEnabled] = useState(true);
  const [notifySeverity, setNotifySeverity] = useState('high');
  const [notifyOnFailure, setNotifyOnFailure] = useState(true);
  const [savingChannel, setSavingChannel] = useState(false);

  // Test
  const [testChannelId, setTestChannelId] = useState('');
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (capsLoading || !integrationsEnabled) return;
    Promise.all([
      api.getProject(id),
      slackApi.getConfig().catch(() => null),
      slackApi.listChannels().catch(() => []),
    ])
      .then(([proj, cfg, channels]) => {
        setProject(proj);
        if (cfg) {
          setSlackConfig(cfg);
          setDashboardUrl(cfg.dashboard_url || '');
          setDefaultChannel(cfg.default_channel || '');
        }
        const ch = (channels || []).find(c => c.project_id === (proj.id || id));
        if (ch) {
          setProjectChannel(ch);
          setChannelId(ch.channel_id);
          setChannelEnabled(ch.enabled);
          setNotifySeverity(ch.notify_severity || 'high');
          setNotifyOnFailure(ch.notify_on_failure);
          setTestChannelId(ch.channel_id);
        }
      })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false));
  }, [id, capsLoading, integrationsEnabled]);

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const data: Record<string, string> = { dashboard_url: dashboardUrl, default_channel: defaultChannel };
      if (botToken) data.bot_token = botToken;
      if (signingSecret) data.signing_secret = signingSecret;

      const result = await slackApi.saveConfig(data);
      setBotToken('');
      setSigningSecret('');

      const updated = await slackApi.getConfig();
      setSlackConfig(updated);

      notifications.show({
        title: result.configured ? 'Connected' : 'Saved',
        message: result.configured ? 'Slack bot token verified and saved' : 'Config saved but bot token could not be verified',
        color: result.configured ? 'green' : 'yellow',
      });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveChannel = async () => {
    setSavingChannel(true);
    try {
      await slackApi.saveChannel({
        project_id: project?.id || id,
        project_name: project?.name || '',
        channel_id: channelId,
        enabled: channelEnabled,
        notify_severity: notifySeverity,
        notify_on_failure: notifyOnFailure,
      });
      setTestChannelId(channelId);
      notifications.show({ title: 'Saved', message: 'Project notification channel updated', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingChannel(false);
    }
  };

  const handleDeleteChannel = async () => {
    setSavingChannel(true);
    try {
      await slackApi.deleteChannel(project?.id || id);
      setProjectChannel(null);
      setChannelId('');
      setChannelEnabled(true);
      setNotifySeverity('high');
      setNotifyOnFailure(true);
      notifications.show({ title: 'Removed', message: 'Slack notifications disabled for this project', color: 'gray' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingChannel(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await slackApi.testNotification(testChannelId || channelId);
      notifications.show({ title: 'Sent', message: 'Test message sent to Slack channel', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setTesting(false);
    }
  };

  const breadcrumb = project
    ? [{ label: 'Projects', href: '/' }, { label: project.name, href: `/projects/${id}` }, { label: 'Integrations' }]
    : [{ label: 'Integrations' }];

  if (capsLoading) return <Shell><Loader /></Shell>;
  if (!integrationsEnabled) return <Shell breadcrumb={breadcrumb}><FeatureUpgrade featureKey="integrations" /></Shell>;
  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  return (
    <Shell breadcrumb={breadcrumb}>
      <Tabs defaultValue="slack" styles={{
        tab: { fontSize: 13, fontWeight: 500, padding: '8px 16px' },
        panel: { paddingTop: 20 },
      }}>
        <Tabs.List>
          <Tabs.Tab value="slack" leftSection={<IconBrandSlack size={16} />}>Slack</Tabs.Tab>
          <Tabs.Tab value="email" leftSection={<IconMail size={16} />}>Email</Tabs.Tab>
          {googleAvailable && (
            <Tabs.Tab value="google" leftSection={<IconBrandGoogle size={16} />}>Google</Tabs.Tab>
          )}
        </Tabs.List>

        <Tabs.Panel value="slack">
          <Stack gap="xl">
            {/* Instance Configuration (admin only) */}
            {isAdmin && (
              <div style={{
                border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius)',
                padding: 20,
              }}>
                <Group gap="xs" mb="md">
                  <IconPlugConnected size={18} />
                  <Text fw={600} size="sm">Slack App Configuration</Text>
                  {slackConfig?.configured && (
                    <div style={{
                      display: 'inline-flex', alignItems: 'center', gap: 4,
                      background: 'var(--db-green-bg)', color: 'var(--db-green-text)',
                      padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 500,
                    }}>
                      <IconCheck size={12} /> Connected
                    </div>
                  )}
                </Group>
                <Text size="xs" c="dimmed" mb="md">
                  Connect your Slack workspace to DecisionBox. Create a Slack app at api.slack.com/apps
                  with <code>chat:write</code> and <code>commands</code> bot scopes.
                </Text>

                <Stack gap="sm">
                  {slackConfig?.has_bot_token && (
                    <div style={{ borderRadius: 'var(--db-radius)', background: 'var(--db-bg-muted)', padding: 8 }}>
                      <Group gap="xs">
                        <IconShieldCheck size={14} color="var(--db-green-text)" />
                        <Text size="xs" fw={500}>Bot token saved</Text>
                      </Group>
                    </div>
                  )}
                  <TextInput
                    size="xs"
                    label="Bot Token"
                    placeholder="xoxb-..."
                    description={slackConfig?.has_bot_token ? 'Leave empty to keep current token' : 'Required — from OAuth & Permissions'}
                    value={botToken}
                    onChange={e => setBotToken(e.target.value)}
                    type="password"
                  />

                  {slackConfig?.has_signing_secret && (
                    <div style={{ borderRadius: 'var(--db-radius)', background: 'var(--db-bg-muted)', padding: 8 }}>
                      <Group gap="xs">
                        <IconShieldCheck size={14} color="var(--db-green-text)" />
                        <Text size="xs" fw={500}>Signing secret saved</Text>
                      </Group>
                    </div>
                  )}
                  <TextInput
                    size="xs"
                    label="Signing Secret"
                    placeholder="Enter signing secret"
                    description={slackConfig?.has_signing_secret ? 'Leave empty to keep current secret' : 'Required — from Basic Information > App Credentials'}
                    value={signingSecret}
                    onChange={e => setSigningSecret(e.target.value)}
                    type="password"
                  />

                  <TextInput
                    size="xs"
                    label="Dashboard URL"
                    placeholder="https://dashboard.example.com"
                    description="Used for 'View in Dashboard' links in Slack messages"
                    value={dashboardUrl}
                    onChange={e => setDashboardUrl(e.target.value)}
                  />

                  <TextInput
                    size="xs"
                    label="Default Channel"
                    placeholder="C0123456789"
                    description="Fallback channel if no per-project channel is configured"
                    value={defaultChannel}
                    onChange={e => setDefaultChannel(e.target.value)}
                  />

                  <Group>
                    <Button size="xs" loading={savingConfig} onClick={handleSaveConfig}>
                      Save Slack Configuration
                    </Button>
                  </Group>
                </Stack>
              </div>
            )}

            {/* Per-project channel configuration */}
            <div style={{
              border: '1px solid var(--db-border-default)',
              borderRadius: 'var(--db-radius)',
              padding: 20,
            }}>
              <Group gap="xs" mb="md">
                <IconBrandSlack size={18} />
                <Text fw={600} size="sm">Project Notifications</Text>
              </Group>
              <Text size="xs" c="dimmed" mb="md">
                Configure which Slack channel receives discovery notifications for this project.
                Right-click a channel in Slack &gt; View channel details to find the Channel ID.
              </Text>

              {!slackConfig?.configured && (
                <Alert color="yellow" icon={<IconAlertCircle size={16} />} mb="md">
                  Slack is not configured yet. {isAdmin ? 'Set up the bot token above first.' : 'Ask an admin to configure the Slack integration.'}
                </Alert>
              )}

              <Stack gap="sm">
                <TextInput
                  size="xs"
                  label="Channel ID"
                  placeholder="C0123456789"
                  description="The Slack channel to send notifications to"
                  value={channelId}
                  onChange={e => setChannelId(e.target.value)}
                  disabled={!slackConfig?.configured}
                />

                <Select
                  size="xs"
                  label="Minimum Severity"
                  description="Only notify for insights at or above this severity"
                  data={SEVERITY_OPTIONS}
                  value={notifySeverity}
                  onChange={v => setNotifySeverity(v || 'high')}
                  disabled={!slackConfig?.configured}
                />

                <Switch
                  size="xs"
                  label="Notify on failure"
                  description="Send a notification when discovery fails"
                  checked={notifyOnFailure}
                  onChange={e => setNotifyOnFailure(e.currentTarget.checked)}
                  disabled={!slackConfig?.configured}
                />

                <Switch
                  size="xs"
                  label="Enabled"
                  description="Enable or disable notifications for this project"
                  checked={channelEnabled}
                  onChange={e => setChannelEnabled(e.currentTarget.checked)}
                  disabled={!slackConfig?.configured}
                />

                <Group>
                  <Button size="xs" loading={savingChannel} onClick={handleSaveChannel}
                    disabled={!slackConfig?.configured || !channelId}>
                    {projectChannel ? 'Update Channel' : 'Enable Notifications'}
                  </Button>
                  {projectChannel && (
                    <Button size="xs" variant="subtle" color="red" loading={savingChannel}
                      onClick={handleDeleteChannel} leftSection={<IconTrash size={14} />}>
                      Remove
                    </Button>
                  )}
                </Group>
              </Stack>
            </div>

            {/* Test notification */}
            {slackConfig?.configured && (
              <div style={{
                border: '1px solid var(--db-border-default)',
                borderRadius: 'var(--db-radius)',
                padding: 20,
              }}>
                <Group gap="xs" mb="md">
                  <IconSend size={18} />
                  <Text fw={600} size="sm">Test Notification</Text>
                </Group>
                <Text size="xs" c="dimmed" mb="md">
                  Send a test message to verify the integration is working.
                  Make sure the DecisionBox bot is invited to the channel first.
                </Text>

                <Group>
                  <TextInput
                    size="xs"
                    placeholder="C0123456789"
                    value={testChannelId}
                    onChange={e => setTestChannelId(e.target.value)}
                    style={{ flex: 1, maxWidth: 300 }}
                  />
                  <Button size="xs" loading={testing} onClick={handleTest}
                    disabled={!testChannelId} leftSection={<IconSend size={14} />}>
                    Send Test Message
                  </Button>
                </Group>
              </div>
            )}
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="email">
          <EmailIntegration projectId={project.id || id} projectName={project.name || ''} isAdmin={isAdmin} />
        </Tabs.Panel>

        {googleAvailable && (
          <Tabs.Panel value="google">
            <GoogleIntegration />
          </Tabs.Panel>
        )}
      </Tabs>
    </Shell>
  );
}
