'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Group, Loader, Select, Stack, Switch, Text, Textarea, TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconCheck, IconMail, IconSend, IconShieldCheck, IconTrash } from '@tabler/icons-react';
import {
  CategoryConfig, emailApi, EmailAuthMethod, EmailCategory, EmailConfig, EmailConfigField,
  EmailProviderMeta, EmailRecipients,
} from '@/lib/email-api';

const SEVERITY_OPTIONS = [
  { value: 'critical', label: 'Critical only' },
  { value: 'high', label: 'High and above' },
  { value: 'medium', label: 'Medium and above' },
  { value: 'low', label: 'All severities' },
];

const cardStyle = {
  border: '1px solid var(--db-border-default)',
  borderRadius: 'var(--db-radius)',
  padding: 20,
};

const subCardStyle = {
  border: '1px solid var(--db-border-default)',
  borderRadius: 'var(--db-radius)',
  padding: 14,
  background: 'var(--db-bg-muted)',
};

// Per-category form state (recipients held as a single editable string).
interface CatForm {
  enabled: boolean;
  recipients: string;
  minSeverity: string;
}

interface Props {
  projectId: string;
  projectName: string;
  isAdmin: boolean;
}

export default function EmailIntegration({ projectId, projectName, isAdmin }: Props) {
  const [loading, setLoading] = useState(true);
  const [providers, setProviders] = useState<EmailProviderMeta[]>([]);
  const [config, setConfig] = useState<EmailConfig | null>(null);

  // Instance config form state.
  const [provider, setProvider] = useState('');
  const [authMethod, setAuthMethod] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [fromAddress, setFromAddress] = useState('');
  const [dashboardUrl, setDashboardUrl] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  // Per-category recipients form state.
  const [categories, setCategories] = useState<EmailCategory[]>([]);
  const [catForms, setCatForms] = useState<Record<string, CatForm>>({});
  const [hasExisting, setHasExisting] = useState(false);
  const [savingRecipients, setSavingRecipients] = useState(false);

  // Test.
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    Promise.all([
      emailApi.listProviders().catch(() => [] as EmailProviderMeta[]),
      emailApi.getConfig().catch(() => null),
      emailApi.listCategories().catch(() => [] as EmailCategory[]),
      emailApi.listRecipients().catch(() => [] as EmailRecipients[]),
    ])
      .then(([provs, cfg, cats, recips]) => {
        setProviders(provs || []);
        if (cfg) {
          setConfig(cfg);
          setProvider(cfg.provider || (provs[0]?.id ?? ''));
          setFields({ ...cfg.config });
          setAuthMethod(cfg.config?.auth_method || '');
          setFromAddress(cfg.from_address || '');
          setDashboardUrl(cfg.dashboard_url || '');
        } else if (provs.length > 0) {
          setProvider(provs[0].id);
        }

        setCategories(cats || []);
        const mine = (recips || []).find((r) => r.project_id === projectId);
        setHasExisting(!!mine);
        const forms: Record<string, CatForm> = {};
        (cats || []).forEach((c) => {
          const cc = mine?.categories?.[c.id];
          forms[c.id] = {
            enabled: cc?.enabled ?? false,
            recipients: (cc?.recipients || []).join(', '),
            minSeverity: cc?.min_severity || 'high',
          };
        });
        setCatForms(forms);
      })
      .finally(() => setLoading(false));
  }, [projectId]);

  const activeProvider = useMemo(() => providers.find((p) => p.id === provider), [providers, provider]);
  const authMethods = activeProvider?.auth_methods ?? [];
  const activeAuthMethod: EmailAuthMethod | undefined = useMemo(() => {
    const methods = activeProvider?.auth_methods ?? [];
    if (methods.length === 0) return undefined;
    return methods.find((m) => m.id === authMethod) ?? methods[0];
  }, [activeProvider, authMethod]);

  const setField = (key: string, value: string) => setFields((f) => ({ ...f, [key]: value }));
  const setCat = (id: string, patch: Partial<CatForm>) =>
    setCatForms((c) => ({ ...c, [id]: { ...c[id], ...patch } }));

  const renderField = (field: EmailConfigField) => {
    const credentialSaved = config?.has_credentials?.[field.key];
    if (field.type === 'boolean') {
      return (
        <Switch
          key={field.key}
          size="xs"
          label={field.label}
          description={field.description}
          checked={fields[field.key] === 'true'}
          onChange={(e) => setField(field.key, e.currentTarget.checked ? 'true' : 'false')}
        />
      );
    }
    if (field.type === 'select') {
      return (
        <Select
          key={field.key}
          size="xs"
          label={field.label}
          description={field.description}
          data={(field.options ?? []).map((o) => ({ value: o, label: o }))}
          value={fields[field.key] ?? field.default ?? ''}
          onChange={(v) => setField(field.key, v ?? '')}
        />
      );
    }
    if (field.type === 'textarea') {
      return (
        <Textarea
          key={field.key}
          size="xs"
          label={field.label}
          description={field.description}
          placeholder={field.placeholder}
          autosize
          minRows={3}
          value={fields[field.key] ?? field.default ?? ''}
          onChange={(e) => setField(field.key, e.target.value)}
        />
      );
    }
    return (
      <TextInput
        key={field.key}
        size="xs"
        label={field.label}
        description={field.type === 'credential' && credentialSaved ? 'Saved — leave empty to keep current value' : field.description}
        placeholder={field.placeholder}
        type={field.type === 'credential' ? 'password' : field.type === 'number' ? 'number' : 'text'}
        value={fields[field.key] ?? field.default ?? ''}
        onChange={(e) => setField(field.key, e.target.value)}
      />
    );
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const merged: Record<string, string> = { ...fields };
      if (activeAuthMethod) merged.auth_method = activeAuthMethod.id;
      const result = await emailApi.saveConfig({
        provider,
        from_address: fromAddress,
        dashboard_url: dashboardUrl,
        config: merged,
      });
      const updated = await emailApi.getConfig();
      setConfig(updated);
      setFields({ ...updated.config });
      notifications.show({
        title: result.configured ? 'Connected' : 'Saved',
        message: result.configured
          ? 'Email provider verified and saved'
          : `Saved, but verification failed: ${result.validation_error || 'unknown error'}`,
        color: result.configured ? 'green' : 'yellow',
      });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveRecipients = async () => {
    setSavingRecipients(true);
    try {
      const payload: Record<string, CategoryConfig> = {};
      categories.forEach((c) => {
        const f = catForms[c.id] ?? { enabled: false, recipients: '', minSeverity: 'high' };
        const list = f.recipients.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
        payload[c.id] = {
          enabled: f.enabled,
          recipients: list,
          ...(c.supports_severity ? { min_severity: f.minSeverity } : {}),
        };
      });
      await emailApi.saveRecipients({ project_id: projectId, project_name: projectName, categories: payload });
      setHasExisting(true);
      notifications.show({ title: 'Saved', message: 'Notification recipients updated', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingRecipients(false);
    }
  };

  const handleDeleteRecipients = async () => {
    setSavingRecipients(true);
    try {
      await emailApi.deleteRecipients(projectId);
      setHasExisting(false);
      setCatForms((prev) => {
        const reset: Record<string, CatForm> = {};
        Object.keys(prev).forEach((id) => { reset[id] = { enabled: false, recipients: '', minSeverity: 'high' }; });
        return reset;
      });
      notifications.show({ title: 'Removed', message: 'Email notifications disabled for this project', color: 'gray' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingRecipients(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      await emailApi.test(testTo);
      notifications.show({ title: 'Sent', message: `Test email sent to ${testTo}`, color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setTesting(false);
    }
  };

  if (loading) return <Loader />;

  return (
    <Stack gap="xl">
      {isAdmin && !config?.managed && (
        <div style={cardStyle}>
          <Group gap="xs" mb="md">
            <IconMail size={18} />
            <Text fw={600} size="sm">Email Provider</Text>
            {config?.configured && (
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
            Configure the email provider DecisionBox uses to send notifications. Credentials are stored
            encrypted via the secret provider.
          </Text>

          <Stack gap="sm">
            <Select
              size="xs"
              label="Provider"
              data={providers.map((p) => ({ value: p.id, label: p.name }))}
              value={provider}
              onChange={(v) => { setProvider(v ?? ''); setFields({}); setAuthMethod(''); }}
            />

            {activeProvider?.config_fields.map(renderField)}

            <TextInput
              size="xs"
              label="From Address"
              placeholder="decisionbox@example.com"
              description="Sender address for outgoing email"
              value={fromAddress}
              onChange={(e) => setFromAddress(e.target.value)}
            />

            <TextInput
              size="xs"
              label="Dashboard URL"
              placeholder="https://dashboard.example.com"
              description="Used for links in emails"
              value={dashboardUrl}
              onChange={(e) => setDashboardUrl(e.target.value)}
            />

            {authMethods.length > 1 && (
              <Select
                size="xs"
                label="Authentication"
                data={authMethods.map((m) => ({ value: m.id, label: m.name }))}
                value={activeAuthMethod?.id ?? ''}
                onChange={(v) => setAuthMethod(v ?? '')}
              />
            )}
            {(activeAuthMethod?.fields ?? []).map(renderField)}

            {config?.has_credentials && Object.values(config.has_credentials).some(Boolean) && (
              <div style={{ borderRadius: 'var(--db-radius)', background: 'var(--db-bg-muted)', padding: 8 }}>
                <Group gap="xs">
                  <IconShieldCheck size={14} color="var(--db-green-text)" />
                  <Text size="xs" fw={500}>Credential saved</Text>
                </Group>
              </div>
            )}

            <Group>
              <Button size="xs" loading={savingConfig} onClick={handleSaveConfig} disabled={!provider || !fromAddress}>
                Save Email Configuration
              </Button>
            </Group>
          </Stack>
        </div>
      )}

      <div style={cardStyle}>
        <Group gap="xs" mb="md">
          <IconMail size={18} />
          <Text fw={600} size="sm">Project Notifications</Text>
        </Group>
        <Text size="xs" c="dimmed" mb="md">
          Send each notification category to its own recipients — e.g. analysts on completed discoveries,
          on-call on failures, and leadership on executive summaries.
        </Text>

        {config?.managed && (
          <Text size="xs" c="dimmed" mb="md" data-testid="email-managed-note">
            DecisionBox sends this workspace&apos;s email. Until you choose recipients here, the workspace admins hear when a
            discovery finishes or fails.
          </Text>
        )}

        {!config?.configured && (
          <Alert color="yellow" icon={<IconAlertCircle size={16} />} mb="md">
            Email is not configured yet. {isAdmin ? 'Set up the provider above first.' : 'Ask an admin to configure email.'}
          </Alert>
        )}

        <Stack gap="md">
          {categories.map((c) => {
            const f = catForms[c.id] ?? { enabled: false, recipients: '', minSeverity: 'high' };
            return (
              <div key={c.id} style={subCardStyle}>
                <Group justify="space-between" align="flex-start" mb="xs">
                  <div>
                    <Text fw={600} size="sm">{c.label}</Text>
                    <Text size="xs" c="dimmed">{c.description}</Text>
                  </div>
                  <Switch
                    size="xs"
                    checked={f.enabled}
                    onChange={(e) => setCat(c.id, { enabled: e.currentTarget.checked })}
                    disabled={!config?.configured}
                  />
                </Group>
                <Stack gap="xs">
                  <Textarea
                    size="xs"
                    label="Recipients"
                    placeholder="alice@example.com, bob@example.com"
                    description="Comma- or newline-separated email addresses"
                    autosize
                    minRows={2}
                    value={f.recipients}
                    onChange={(e) => setCat(c.id, { recipients: e.target.value })}
                    disabled={!config?.configured || !f.enabled}
                  />
                  {c.supports_severity && (
                    <Select
                      size="xs"
                      label="Minimum Severity"
                      description="Only email when the discovery has an insight at or above this severity"
                      data={SEVERITY_OPTIONS}
                      value={f.minSeverity}
                      onChange={(v) => setCat(c.id, { minSeverity: v || 'high' })}
                      disabled={!config?.configured || !f.enabled}
                    />
                  )}
                </Stack>
              </div>
            );
          })}

          <Group>
            <Button size="xs" loading={savingRecipients} onClick={handleSaveRecipients} disabled={!config?.configured}>
              Save Notifications
            </Button>
            {hasExisting && (
              <Button size="xs" variant="subtle" color="red" loading={savingRecipients}
                onClick={handleDeleteRecipients} leftSection={<IconTrash size={14} />}>
                Remove all
              </Button>
            )}
          </Group>
        </Stack>
      </div>

      {isAdmin && config?.configured && (
        <div style={cardStyle}>
          <Group gap="xs" mb="md">
            <IconSend size={18} />
            <Text fw={600} size="sm">Test Email</Text>
          </Group>
          <Text size="xs" c="dimmed" mb="md">Send a test email to verify the integration is working.</Text>
          <Group>
            <TextInput
              size="xs"
              placeholder="you@example.com"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              style={{ flex: 1, maxWidth: 300 }}
            />
            <Button size="xs" loading={testing} onClick={handleTest} disabled={!testTo} leftSection={<IconSend size={14} />}>
              Send Test Email
            </Button>
          </Group>
        </div>
      )}
    </Stack>
  );
}
