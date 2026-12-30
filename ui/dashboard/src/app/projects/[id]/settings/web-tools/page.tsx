'use client';

// Web tools: whether the agent may search the web and read pages for this
// project, which sites and words are off limits, and the log of everything
// that left the deployment.
//
// Reached from Settings → Advanced, like Insight Scoring. The switch and the
// lists are admin-only (settings.manage); so is the log, because it holds the
// queries the agent composed from people's questions.

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Alert, Badge, Button, Group, Loader, Paper, Stack, Switch, Table, Text, Textarea, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconArrowLeft } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';
import { parseList, webToolsApi, type WebActivity, type WebToolsView } from '@/lib/web-tools-api';

interface Draft {
  enabled: boolean;
  onlySites: string;
  blockedSites: string;
  blockedTerms: string;
}

function draftOf(v: WebToolsView): Draft {
  return {
    enabled: v.settings.enabled,
    onlySites: v.settings.only_sites.join('\n'),
    blockedSites: v.settings.blocked_sites.join('\n'),
    blockedTerms: v.settings.blocked_terms.join('\n'),
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  return a.enabled === b.enabled && a.onlySites === b.onlySites && a.blockedSites === b.blockedSites && a.blockedTerms === b.blockedTerms;
}

const SURFACE_LABEL: Record<string, string> = {
  ask: 'Ask',
  bot: 'Bot',
  playbook: 'Playbook chat',
  discovery: 'Discovery',
};

const STATUS_COLOR: Record<string, string> = { sent: 'green', refused: 'orange', failed: 'red' };

export default function WebToolsPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { enabled: available, loading: capsLoading } = useFeatureEnabled('web-tools');
  const { can, resolved: permissionsResolved } = usePermissions();
  const admin = permissionsResolved && can('settings.manage', 'admin');

  const [view, setView] = useState<WebToolsView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [entries, setEntries] = useState<WebActivity[] | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [moreLoading, setMoreLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await webToolsApi.get(id);
      setView(v);
      setDraft(draftOf(v));
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [id]);

  const loadActivity = useCallback(async (before?: string) => {
    try {
      const { entries: page } = await webToolsApi.activity(id, before);
      setEntries((prev) => (before && prev ? [...prev, ...page] : page));
      setHasMore(page.length === 50);
      setActivityError(null);
    } catch (e) {
      setActivityError((e as Error).message);
    }
  }, [id]);

  useEffect(() => {
    if (capsLoading || !available) return;
    load();
  }, [capsLoading, available, load]);

  useEffect(() => {
    if (capsLoading || !available || !admin) return;
    loadActivity();
  }, [capsLoading, available, admin, loadActivity]);

  const dirty = view !== null && draft !== null && !sameDraft(draft, draftOf(view));

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setSaveError(null);
    try {
      const v = await webToolsApi.save(id, {
        enabled: draft.enabled,
        only_sites: parseList(draft.onlySites),
        blocked_sites: parseList(draft.blockedSites),
        blocked_terms: parseList(draft.blockedTerms),
      });
      setView(v);
      setDraft(draftOf(v));
      notifications.show({ message: 'Web tools settings saved', color: 'green' });
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Shell>
      <Stack gap="md" maw={960}>
        <Button
          variant="subtle"
          onClick={() => router.push(`/projects/${id}/settings#advanced`)}
          leftSection={<IconArrowLeft size={16} />}
          size="sm"
          w="fit-content"
          data-testid="back-to-settings"
        >
          Back to settings
        </Button>
        <div>
          <Title order={3}>Web tools</Title>
          <Text size="sm" c="dimmed">
            Let the agent search the web and read pages when a question needs the outside world — a market
            figure, an exchange rate, the weather at a place on a date, a regulation. It works in Ask, bots
            (including their scheduled runs), playbook chat and discovery. Web facts are always cited as web
            sources, never shown as your data.
          </Text>
        </div>

        {!capsLoading && !available && (
          <Alert color="gray" data-testid="web-tools-unavailable">
            Web tools are not available in this deployment. An operator turns them on with a search provider;
            see the web tools documentation.
          </Alert>
        )}
        {loadError && (
          <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="load-error">{loadError}</Alert>
        )}
        {available && !view && !loadError && <Group justify="center"><Loader /></Group>}

        {view && draft && (
          <Paper withBorder p="md">
            <Stack gap="sm">
              <Switch
                checked={draft.enabled}
                onChange={(e) => { const enabled = e.currentTarget.checked; setDraft((d) => (d ? { ...d, enabled } : d)); }}
                disabled={!admin || saving}
                label="Let the agent search the web and read pages for this project"
                data-testid="web-tools-enabled"
              />
              <Text size="xs" c="dimmed">
                Nothing from your data leaves in a query: a check refuses any search or page address that repeats
                figures, names, codes or text from your data or documents, and every search and page read is
                logged below with its exact text.
              </Text>
              <Textarea
                label="Only these sites"
                description="One per line. When set, searches and page reads stay on these sites. Leave empty for the whole web."
                value={draft.onlySites}
                onChange={(e) => { const onlySites = e.currentTarget.value; setDraft((d) => (d ? { ...d, onlySites } : d)); }}
                disabled={!admin || saving}
                autosize
                minRows={2}
                data-testid="web-tools-only-sites"
              />
              <Textarea
                label="Blocked sites"
                description="One per line. Never searched or read."
                value={draft.blockedSites}
                onChange={(e) => { const blockedSites = e.currentTarget.value; setDraft((d) => (d ? { ...d, blockedSites } : d)); }}
                disabled={!admin || saving}
                autosize
                minRows={2}
                data-testid="web-tools-blocked-sites"
              />
              <Textarea
                label="Blocked words"
                description="One per line. A search containing one is refused. Add your company's name and internal code names; the project's name is always blocked."
                value={draft.blockedTerms}
                onChange={(e) => { const blockedTerms = e.currentTarget.value; setDraft((d) => (d ? { ...d, blockedTerms } : d)); }}
                disabled={!admin || saving}
                autosize
                minRows={2}
                data-testid="web-tools-blocked-terms"
              />
              <Text size="xs" c="dimmed" data-testid="web-tools-limits">
                Limits set by the operator: {view.deployment.max_searches_per_turn} searches and{' '}
                {view.deployment.max_fetches_per_turn} page reads per answer, {view.deployment.max_searches_per_run}{' '}
                searches and {view.deployment.max_fetches_per_run} page reads per discovery run.
                {view.deployment.only_sites.length > 0 && ` Searches are limited to: ${view.deployment.only_sites.join(', ')}.`}
                {view.deployment.blocked_sites.length > 0 && ` Always blocked: ${view.deployment.blocked_sites.join(', ')}.`}
              </Text>
              {saveError && (
                <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="save-error">{saveError}</Alert>
              )}
              {admin ? (
                <Group>
                  <Button onClick={save} loading={saving} disabled={!dirty} data-testid="web-tools-save">Save</Button>
                  <Button variant="default" disabled={!dirty || saving} onClick={() => setDraft(draftOf(view))} data-testid="web-tools-discard">
                    Discard
                  </Button>
                </Group>
              ) : (
                <Text size="sm" c="dimmed" data-testid="read-only-note">Only an admin can change these settings.</Text>
              )}
            </Stack>
          </Paper>
        )}

        {view && admin && (
          <Stack gap="xs">
            <Title order={4}>Web activity</Title>
            <Text size="sm" c="dimmed">
              Everything that left this deployment for the web, newest first: each search with its exact query,
              each page read with its address, and every request the check refused.
            </Text>
            {activityError && (
              <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="activity-error">{activityError}</Alert>
            )}
            {entries && entries.length === 0 && (
              <Text size="sm" c="dimmed" data-testid="activity-empty">Nothing yet.</Text>
            )}
            {entries && entries.length > 0 && (
              <Table striped withTableBorder data-testid="activity-table">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>When</Table.Th>
                    <Table.Th>Where</Table.Th>
                    <Table.Th>What</Table.Th>
                    <Table.Th>Sent</Table.Th>
                    <Table.Th>Outcome</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {entries.map((a) => (
                    <Table.Tr key={a.id} data-testid="activity-row">
                      <Table.Td style={{ whiteSpace: 'nowrap' }}>{new Date(a.created_at).toLocaleString()}</Table.Td>
                      <Table.Td>{SURFACE_LABEL[a.surface ?? ''] ?? a.surface ?? ''}</Table.Td>
                      <Table.Td>{a.kind === 'search' ? 'Search' : 'Page read'}</Table.Td>
                      <Table.Td style={{ wordBreak: 'break-word' }}>{a.text}</Table.Td>
                      <Table.Td>
                        <Badge color={STATUS_COLOR[a.status] ?? 'gray'} variant="light">{a.status}</Badge>
                        <Text size="xs" c="dimmed">{outcome(a)}</Text>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            {hasMore && entries && (
              <Button
                variant="default"
                w="fit-content"
                loading={moreLoading}
                onClick={async () => {
                  setMoreLoading(true);
                  await loadActivity(entries[entries.length - 1].created_at);
                  setMoreLoading(false);
                }}
                data-testid="activity-more"
              >
                Load older
              </Button>
            )}
          </Stack>
        )}
      </Stack>
    </Shell>
  );
}

/** outcome is the one-line explanation under an entry's status. */
export function outcome(a: WebActivity): string {
  if (a.status === 'refused') return a.detail ?? '';
  if (a.status === 'failed') return a.detail ?? '';
  if (a.kind === 'search') return `${a.results?.length ?? 0} results`;
  const who = a.reader === 'vendor' ? 'read by the search provider' : 'read by DecisionBox';
  return a.fallback ? `${who} (fallback)` : who;
}
