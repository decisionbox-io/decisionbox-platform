'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  ActionIcon, Alert, Badge, Button, Group, Loader, Modal, Select, Stack,
  Switch, Tabs, Text, TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconLock, IconPlus, IconShield, IconTrash,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { api, Project } from '@/lib/api';
import { useRole } from '@/lib/role';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import {
  governanceApi, GovernancePolicy, GovernanceRule, DataClassification,
  GovernanceAuditEntry, RULE_TYPES, CLASSIFICATION_LEVELS,
} from '@/lib/governance-api';

export default function GovernancePage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  // Plan/license gate — render the upgrade page instead of firing gated calls
  // that would 404 when the feature isn't available on this deployment.
  const { enabled: featEnabled, loading: capsLoading } = useFeatureEnabled('governance');

  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Policies state
  const [policies, setPolicies] = useState<GovernancePolicy[]>([]);
  const [showAddPolicy, setShowAddPolicy] = useState(false);

  // Classifications state
  const [classifications, setClassifications] = useState<DataClassification[]>([]);
  const [showAddClassification, setShowAddClassification] = useState(false);

  // Audit log state
  const [auditEntries, setAuditEntries] = useState<GovernanceAuditEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);

  useEffect(() => {
    if (capsLoading || !featEnabled) return;
    Promise.all([
      api.getProject(id),
      governanceApi.listPolicies(id).catch(() => []),
      governanceApi.listClassifications(id).catch(() => []),
      governanceApi.listGovernanceAuditLog(id).catch(() => ({ entries: [], total: 0 })),
    ])
      .then(([proj, pols, cls, audit]) => {
        setProject(proj);
        setPolicies(pols);
        setClassifications(cls);
        setAuditEntries(audit.entries);
        setAuditTotal(audit.total);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [id, capsLoading, featEnabled]);

  const refreshPolicies = () => governanceApi.listPolicies(id).then(setPolicies).catch(() => {});
  const refreshClassifications = () => governanceApi.listClassifications(id).then(setClassifications).catch(() => {});
  const refreshAuditLog = () => governanceApi.listGovernanceAuditLog(id).then((r) => {
    setAuditEntries(r.entries);
    setAuditTotal(r.total);
  }).catch(() => {});

  const breadcrumb = project
    ? [{ label: 'Projects', href: '/' }, { label: project.name, href: `/projects/${id}` }, { label: 'Governance' }]
    : [{ label: 'Governance' }];

  if (roleLoading || capsLoading) return <Shell><Loader /></Shell>;
  if (!isAdmin) return <Shell breadcrumb={breadcrumb}><Alert color="red" icon={<IconLock size={16} />}>Access denied. Data governance requires the admin role.</Alert></Shell>;
  if (!featEnabled) return <Shell breadcrumb={breadcrumb}><FeatureUpgrade featureKey="governance" /></Shell>;
  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  return (
    <Shell breadcrumb={breadcrumb}>
      <Tabs defaultValue="policies" styles={{
        tab: { fontSize: 13, fontWeight: 500, padding: '8px 16px' },
        panel: { paddingTop: 20 },
      }}>
        <Tabs.List>
          <Tabs.Tab value="policies">Policies ({policies.length})</Tabs.Tab>
          <Tabs.Tab value="classifications">Classifications ({classifications.length})</Tabs.Tab>
          <Tabs.Tab value="audit-log">Audit Log ({auditTotal})</Tabs.Tab>
        </Tabs.List>

        {/* Policies */}
        <Tabs.Panel value="policies">
          <Section>
            <Group justify="space-between" mb="md">
              <div>
                <Text size="sm" fw={600}>Access Policies</Text>
                <Text size="xs" c="dimmed">Define rules to exclude datasets, tables, or columns from AI discovery.</Text>
              </div>
              <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setShowAddPolicy(true)}>
                Add Policy
              </Button>
            </Group>

            {policies.length === 0 ? (
              <EmptyState>No governance policies defined. The AI agent can access all data.</EmptyState>
            ) : (
              <Stack gap="sm">
                {policies.map((policy) => (
                  <PolicyCard key={policy.id} policy={policy} onRefresh={refreshPolicies} />
                ))}
              </Stack>
            )}
          </Section>

          <AddPolicyModal
            opened={showAddPolicy}
            onClose={() => setShowAddPolicy(false)}
            projectId={id}
            onCreated={() => { refreshPolicies(); setShowAddPolicy(false); }}
          />
        </Tabs.Panel>

        {/* Classifications */}
        <Tabs.Panel value="classifications">
          <Section>
            <Group justify="space-between" mb="md">
              <div>
                <Text size="sm" fw={600}>Data Classifications</Text>
                <Text size="xs" c="dimmed">Tag columns with sensitivity levels. PII and Restricted columns are automatically excluded.</Text>
              </div>
              <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setShowAddClassification(true)}>
                Add Classification
              </Button>
            </Group>

            {classifications.length === 0 ? (
              <EmptyState>No data classifications defined.</EmptyState>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                      <Th>Dataset</Th><Th>Table</Th><Th>Column</Th><Th>Level</Th><Th style={{ width: 40 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {classifications.map((c) => (
                      <tr key={c.id} style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                        <Td>{c.dataset}</Td>
                        <Td>{c.table}</Td>
                        <Td><code style={{ fontSize: 12 }}>{c.column}</code></Td>
                        <Td><LevelBadge level={c.level} /></Td>
                        <Td>
                          <ActionIcon size="xs" variant="subtle" color="red"
                            onClick={async () => {
                              try {
                                await governanceApi.deleteClassification(c.id);
                                refreshClassifications();
                                notifications.show({ message: 'Classification removed', color: 'green' });
                              } catch (e: unknown) {
                                notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
                              }
                            }}>
                            <IconTrash size={14} />
                          </ActionIcon>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <AddClassificationModal
            opened={showAddClassification}
            onClose={() => setShowAddClassification(false)}
            projectId={id}
            onCreated={() => { refreshClassifications(); setShowAddClassification(false); }}
          />
        </Tabs.Panel>

        {/* Audit Log */}
        <Tabs.Panel value="audit-log">
          <Section>
            <Text size="sm" fw={600} mb="md">Governance Decisions</Text>
            {auditEntries.length === 0 ? (
              <EmptyState>No governance decisions recorded yet. Run a discovery with policies enabled.</EmptyState>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                      <Th>Time</Th><Th>Action</Th><Th>Dataset</Th><Th>Table</Th><Th>Column</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditEntries.map((entry) => (
                      <tr key={entry.id} style={{ borderBottom: '1px solid var(--db-border-default)' }}>
                        <Td><span style={{ whiteSpace: 'nowrap' }}>{formatTime(entry.timestamp)}</span></Td>
                        <Td><ActionBadge action={entry.action} /></Td>
                        <Td>{entry.dataset || '-'}</Td>
                        <Td>{entry.table || '-'}</Td>
                        <Td>{entry.column || '-'}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {auditTotal > auditEntries.length && (
              <Button size="xs" variant="subtle" mt="sm"
                onClick={() => governanceApi.listGovernanceAuditLog(id, 500).then((r) => {
                  setAuditEntries(r.entries);
                  setAuditTotal(r.total);
                }).catch(() => {
                  notifications.show({ title: 'Error', message: 'Failed to load audit log', color: 'red' });
                })}>
                Load more ({auditTotal - auditEntries.length} remaining)
              </Button>
            )}
          </Section>
        </Tabs.Panel>
      </Tabs>
    </Shell>
  );
}

// --- Policy Card ---

function PolicyCard({ policy, onRefresh }: { policy: GovernancePolicy; onRefresh: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleToggle = async (enabled: boolean) => {
    try {
      await governanceApi.updatePolicy(policy.id, { ...policy, enabled });
      onRefresh();
    } catch {
      notifications.show({ title: 'Error', message: 'Failed to update policy', color: 'red' });
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await governanceApi.deletePolicy(policy.id);
      onRefresh();
      notifications.show({ message: 'Policy deleted', color: 'green' });
    } catch {
      notifications.show({ title: 'Error', message: 'Failed to delete policy', color: 'red' });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div style={{
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius)',
      padding: '12px 16px',
      background: policy.enabled ? 'var(--db-bg-white)' : 'var(--db-bg-muted)',
    }}>
      <Group justify="space-between">
        <div style={{ cursor: 'pointer', flex: 1 }} onClick={() => setExpanded(!expanded)}>
          <Group gap="sm">
            <IconShield size={16} style={{ opacity: 0.5 }} />
            <Text size="sm" fw={500}>{policy.name}</Text>
            <Badge size="xs" variant="light" color={policy.mode === 'strict' ? 'red' : 'blue'}>
              {policy.mode}
            </Badge>
            <Badge size="xs" variant="light" color="gray">
              {policy.rules.length} rule{policy.rules.length !== 1 ? 's' : ''}
            </Badge>
          </Group>
        </div>
        <Group gap="xs">
          <Switch size="xs" checked={policy.enabled} onChange={(e) => handleToggle(e.currentTarget.checked)} />
          <ActionIcon size="xs" variant="subtle" color="red" loading={deleting} onClick={handleDelete}>
            <IconTrash size={14} />
          </ActionIcon>
        </Group>
      </Group>

      {expanded && (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--db-border-default)' }}>
          {policy.rules.length === 0 ? (
            <Text size="xs" c="dimmed">No rules defined.</Text>
          ) : (
            <Stack gap={6}>
              {policy.rules.map((rule, i) => (
                <div key={i} style={{
                  fontSize: 12,
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  padding: '4px 8px',
                  background: 'var(--db-bg-muted)',
                  borderRadius: 4,
                }}>
                  <Badge size="xs" variant="outline" color="gray">{rule.type}</Badge>
                  {rule.dataset && <span>dataset: <code>{rule.dataset}</code></span>}
                  {rule.table && <span>table: <code>{rule.table}</code></span>}
                  {rule.column && <span>column: <code>{rule.column}</code></span>}
                  {rule.pattern && <span>pattern: <code>{rule.pattern}</code></span>}
                  {rule.reason && <span style={{ color: 'var(--db-text-tertiary)' }}>({rule.reason})</span>}
                </div>
              ))}
            </Stack>
          )}
        </div>
      )}
    </div>
  );
}

// --- Add Policy Modal ---

function AddPolicyModal({ opened, onClose, projectId, onCreated }: {
  opened: boolean; onClose: () => void; projectId: string; onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const [mode, setMode] = useState('permissive');
  const [rules, setRules] = useState<GovernanceRule[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (opened) { setName(''); setMode('permissive'); setRules([]); }
  }, [opened]);

  const addRule = () => setRules([...rules, { id: '', type: 'exclude_table', table: '' }]);
  const removeRule = (idx: number) => setRules(rules.filter((_, i) => i !== idx));
  const updateRule = (idx: number, updates: Partial<GovernanceRule>) => {
    const updated = [...rules];
    updated[idx] = { ...updated[idx], ...updates };
    setRules(updated);
  };

  const handleCreate = async () => {
    setSaving(true);
    try {
      await governanceApi.createPolicy({
        project_id: projectId, name, mode, enabled: true, rules,
      });
      notifications.show({ message: 'Policy created', color: 'green' });
      setName(''); setMode('permissive'); setRules([]);
      onCreated();
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Add Governance Policy" size="lg">
      <Stack gap="md">
        <TextInput label="Policy Name" required value={name} onChange={(e) => setName(e.target.value)}
          placeholder="e.g., HIPAA Compliance, PII Protection" />
        <Select label="Mode" data={[
          { value: 'permissive', label: 'Permissive (redact query results)' },
          { value: 'strict', label: 'Strict (AI rewrites queries)' },
        ]} value={mode} onChange={(v) => setMode(v || 'permissive')} />

        <div>
          <Group justify="space-between" mb="xs">
            <Text size="sm" fw={500}>Rules</Text>
            <Button size="xs" variant="light" leftSection={<IconPlus size={12} />} onClick={addRule}>
              Add Rule
            </Button>
          </Group>
          <Stack gap="xs">
            {rules.map((rule, idx) => (
              <Group key={idx} gap="xs" align="end" wrap="nowrap">
                <Select size="xs" style={{ flex: 2 }} data={RULE_TYPES}
                  value={rule.type} onChange={(v) => updateRule(idx, { type: v || 'exclude_table' })} />
                {(rule.type === 'exclude_dataset') && (
                  <TextInput size="xs" style={{ flex: 2 }} placeholder="Dataset name or glob"
                    value={rule.dataset || ''} onChange={(e) => updateRule(idx, { dataset: e.target.value })} />
                )}
                {(rule.type === 'exclude_table') && (
                  <TextInput size="xs" style={{ flex: 2 }} placeholder="Table name"
                    value={rule.table || ''} onChange={(e) => updateRule(idx, { table: e.target.value })} />
                )}
                {(rule.type === 'exclude_table_pattern') && (
                  <TextInput size="xs" style={{ flex: 2 }} placeholder="Regex pattern"
                    value={rule.pattern || ''} onChange={(e) => updateRule(idx, { pattern: e.target.value })} />
                )}
                {(rule.type === 'exclude_column') && (
                  <TextInput size="xs" style={{ flex: 2 }} placeholder="Column name"
                    value={rule.column || ''} onChange={(e) => updateRule(idx, { column: e.target.value })} />
                )}
                {(rule.type === 'exclude_column_pattern') && (
                  <TextInput size="xs" style={{ flex: 2 }} placeholder="Regex pattern"
                    value={rule.pattern || ''} onChange={(e) => updateRule(idx, { pattern: e.target.value })} />
                )}
                <TextInput size="xs" style={{ flex: 1 }} placeholder="Reason"
                  value={rule.reason || ''} onChange={(e) => updateRule(idx, { reason: e.target.value })} />
                <ActionIcon size="sm" variant="subtle" color="red" onClick={() => removeRule(idx)}>
                  <IconTrash size={14} />
                </ActionIcon>
              </Group>
            ))}
            {rules.length === 0 && (
              <Text size="xs" c="dimmed" ta="center" py="sm">No rules yet. Click &quot;Add Rule&quot; to start.</Text>
            )}
          </Stack>
        </div>

        <Group justify="flex-end">
          <Button variant="default" size="xs" onClick={onClose}>Cancel</Button>
          <Button size="xs" loading={saving} disabled={!name} onClick={handleCreate}>Create Policy</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// --- Add Classification Modal ---

function AddClassificationModal({ opened, onClose, projectId, onCreated }: {
  opened: boolean; onClose: () => void; projectId: string; onCreated: () => void;
}) {
  const [dataset, setDataset] = useState('');
  const [table, setTable] = useState('');
  const [column, setColumn] = useState('');
  const [level, setLevel] = useState('pii');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (opened) { setDataset(''); setTable(''); setColumn(''); setLevel('pii'); }
  }, [opened]);

  const handleCreate = async () => {
    setSaving(true);
    try {
      await governanceApi.setClassification({
        project_id: projectId, dataset, table, column, level,
      });
      notifications.show({ message: 'Classification added', color: 'green' });
      setDataset(''); setTable(''); setColumn('');
      onCreated();
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Add Data Classification">
      <Stack gap="md">
        <TextInput label="Dataset" required value={dataset} onChange={(e) => setDataset(e.target.value)} placeholder="e.g., public" />
        <TextInput label="Table" required value={table} onChange={(e) => setTable(e.target.value)} placeholder="e.g., users" />
        <TextInput label="Column" required value={column} onChange={(e) => setColumn(e.target.value)} placeholder="e.g., ssn" />
        <Select label="Classification Level" data={CLASSIFICATION_LEVELS}
          value={level} onChange={(v) => setLevel(v || 'pii')} />
        <Group justify="flex-end">
          <Button variant="default" size="xs" onClick={onClose}>Cancel</Button>
          <Button size="xs" loading={saving} disabled={!dataset || !table || !column} onClick={handleCreate}>
            Add Classification
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// --- Shared Components ---

function Section({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      padding: '20px',
      maxWidth: 800,
    }}>
      {children}
    </div>
  );
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      border: '2px dashed var(--db-border-strong)',
      borderRadius: 'var(--db-radius)',
      padding: '32px 20px',
      textAlign: 'center',
    }}>
      <Text size="xs" c="dimmed">{children}</Text>
    </div>
  );
}

function LevelBadge({ level }: { level: string }) {
  const def = CLASSIFICATION_LEVELS.find((l) => l.value === level);
  return <Badge size="xs" color={def?.color || 'gray'} variant="light">{def?.label || level}</Badge>;
}

function ActionBadge({ action }: { action: string }) {
  const colors: Record<string, string> = {
    table_excluded: 'red',
    column_excluded: 'orange',
    dataset_excluded: 'red',
    query_redacted: 'yellow',
  };
  return <Badge size="xs" color={colors[action] || 'gray'} variant="light">{action.replace(/_/g, ' ')}</Badge>;
}

function Th({ children, style }: { children?: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <th style={{
      textAlign: 'left', padding: '8px 12px', fontSize: 11, fontWeight: 600,
      textTransform: 'uppercase', letterSpacing: '0.3px', color: 'var(--db-text-tertiary)',
      ...style,
    }}>
      {children}
    </th>
  );
}

function Td({ children }: { children: React.ReactNode }) {
  return <td style={{ padding: '8px 12px', fontSize: 13 }}>{children}</td>;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}
