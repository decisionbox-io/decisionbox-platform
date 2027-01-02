'use client';

import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import {
  ActionIcon, Alert, Badge, Button, Chip, Group, Loader, Modal, MultiSelect,
  NumberInput, SegmentedControl, Stack, Switch, Table, Text, TextInput,
  Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertCircle, IconCalendarTime, IconLock, IconPlayerPlay, IconPlus, IconTrash,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { api, Project, enabledAnalysisAreas } from '@/lib/api';
import { useRole } from '@/lib/role';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import {
  schedulesApi, Schedule, Cadence, CadenceType, ScheduleInput,
  CADENCE_TYPES, WEEKDAYS, describeCadence,
} from '@/lib/schedules-api';

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const emptyCadence = (): Cadence => ({
  type: 'daily',
  time_of_day: '02:00',
  weekdays: [1],
  day_of_month: 1,
  every_hours: 6,
  every_minutes: 60,
  cron_expr: '0 2 * * *',
  timezone: browserTimezone(),
});

type AreaOption = { value: string; label: string };

export default function SchedulesPage() {
  const { id } = useParams<{ id: string }>();
  const { isAdmin, loading: roleLoading } = useRole();
  // Plan/license gate — render the upgrade page instead of firing gated calls
  // that would 404 when the feature isn't available on this deployment.
  const { enabled: featEnabled, loading: capsLoading } = useFeatureEnabled('schedules');

  const [project, setProject] = useState<Project | null>(null);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [areaOptions, setAreaOptions] = useState<AreaOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editing, setEditing] = useState<Schedule | null>(null);
  const [showModal, setShowModal] = useState(false);

  const refresh = () => schedulesApi.list(id).then(setSchedules).catch(() => {});

  useEffect(() => {
    if (capsLoading || !featEnabled) return;
    // Schedules are the primary data on this page — a load failure (Mongo
    // outage, 403/404) must surface as an error, not be swallowed into an
    // empty list that reads as "No schedules yet".
    Promise.all([
      api.getProject(id),
      schedulesApi.list(id),
    ])
      .then(([proj, list]) => {
        setProject(proj);
        setSchedules(list);
        // A schedule's areas are the project's OWN enabled ones (platform
        // #573), not its domain pack's: the pack only seeds them at creation.
        // Offering the pack's list hid every custom area and still offered
        // areas the project had switched off — and a scheduled run that names
        // nothing the project can execute is now refused outright, so a
        // schedule built from that list would fail every time it fired.
        //
        // Gated on domain/category because that is this deployment's signal
        // that the project has a playbook at all; a pack-gen project has none
        // until its generated pack is accepted.
        if (proj.domain && proj.category) {
          api.getPrompts(id)
            .then((p) => setAreaOptions(enabledAnalysisAreas(p).map((a) => ({ value: a.id, label: a.name }))))
            .catch(() => { /* non-fatal — area picker shows empty */ });
        }
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [id, capsLoading, featEnabled]);

  const breadcrumb = project
    ? [{ label: 'Projects', href: '/' }, { label: project.name, href: `/projects/${id}` }, { label: 'Learning schedule' }]
    : [{ label: 'Learning schedule' }];

  const openCreate = () => { setEditing(null); setShowModal(true); };
  const openEdit = (s: Schedule) => { setEditing(s); setShowModal(true); };

  const toggleEnabled = async (s: Schedule, enabled: boolean) => {
    try {
      await schedulesApi.update(id, s.id, toInput({ ...s, enabled }));
      await refresh();
    } catch (e) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    }
  };

  const runNow = async (s: Schedule) => {
    try {
      const res = await schedulesApi.runNow(id, s.id);
      notifications.show({ title: 'Started', message: 'Learning session started', color: 'green' });
      await refresh();
    } catch (e) {
      notifications.show({ title: 'Not started', message: (e as Error).message, color: 'yellow' });
      await refresh();
    }
  };

  const remove = async (s: Schedule) => {
    if (!confirm(`Delete schedule "${s.name}"?`)) return;
    try {
      await schedulesApi.remove(id, s.id);
      await refresh();
    } catch (e) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    }
  };

  if (roleLoading || capsLoading) return <Shell><Loader /></Shell>;
  if (!isAdmin) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconLock size={16} />}>Access denied. Run scheduling requires the admin role.</Alert>
      </Shell>
    );
  }
  if (!featEnabled) return <Shell breadcrumb={breadcrumb}><FeatureUpgrade featureKey="schedules" /></Shell>;
  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell breadcrumb={breadcrumb}><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  return (
    <Shell breadcrumb={breadcrumb} actions={<Button leftSection={<IconPlus size={16} />} onClick={openCreate}>New schedule</Button>}>
      <Stack gap="md">
        <Text c="dimmed" size="sm">
          How often you run learning sessions decides how well and how deeply DecisionBox knows your
          business. New findings appear after each session. Each schedule has its own cadence, step
          budget and areas.
        </Text>

        {schedules.length === 0 ? (
          <Alert icon={<IconCalendarTime size={16} />} color="blue">
            No schedules yet. Create one to run learning sessions automatically.
          </Alert>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Cadence</Table.Th>
                <Table.Th>Enabled</Table.Th>
                <Table.Th>Next run</Table.Th>
                <Table.Th>Last run</Table.Th>
                <Table.Th>Params</Table.Th>
                <Table.Th>Actions</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {schedules.map((s) => (
                <Table.Tr key={s.id} style={{ cursor: 'pointer' }}>
                  <Table.Td onClick={() => openEdit(s)}><Text fw={500}>{s.name}</Text></Table.Td>
                  <Table.Td onClick={() => openEdit(s)}>{describeCadence(s.cadence)}</Table.Td>
                  <Table.Td>
                    <Switch checked={s.enabled} onChange={(e) => toggleEnabled(s, e.currentTarget.checked)} />
                  </Table.Td>
                  <Table.Td onClick={() => openEdit(s)}>{s.enabled ? fmtTime(s.next_run_at) : '—'}</Table.Td>
                  <Table.Td onClick={() => openEdit(s)}><LastRun s={s} /></Table.Td>
                  <Table.Td onClick={() => openEdit(s)}>
                    <Text size="xs" c="dimmed">
                      {s.max_steps > 0 ? `${s.max_steps} steps` : 'default steps'}
                      {s.areas && s.areas.length > 0 ? ` · ${s.areas.length} area(s)` : ' · all areas'}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <Tooltip label="Run now">
                        <ActionIcon variant="subtle" color="green" onClick={() => runNow(s)}><IconPlayerPlay size={16} /></ActionIcon>
                      </Tooltip>
                      <Tooltip label="Delete">
                        <ActionIcon variant="subtle" color="red" onClick={() => remove(s)}><IconTrash size={16} /></ActionIcon>
                      </Tooltip>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>

      {showModal && (
        <ScheduleModal
          projectId={id}
          areaOptions={areaOptions}
          initial={editing}
          onClose={() => setShowModal(false)}
          onSaved={() => { setShowModal(false); refresh(); }}
        />
      )}
    </Shell>
  );
}

function LastRun({ s }: { s: Schedule }) {
  if (!s.last_status) return <Text size="xs" c="dimmed">never</Text>;
  const color = s.last_status === 'triggered' ? 'green' : s.last_status === 'skipped' ? 'yellow' : 'red';
  return (
    <Group gap={6} wrap="nowrap">
      <Badge color={color} variant="light" size="sm">{s.last_status}</Badge>
      <Text size="xs" c="dimmed">{fmtTime(s.last_run_at)}</Text>
    </Group>
  );
}

function fmtTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

function toInput(s: Schedule): ScheduleInput {
  return {
    name: s.name,
    enabled: s.enabled,
    cadence: s.cadence,
    max_steps: s.max_steps,
    areas: s.areas ?? [],
  };
}

function ScheduleModal({
  projectId, areaOptions, initial, onClose, onSaved,
}: {
  projectId: string;
  areaOptions: AreaOption[];
  initial: Schedule | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [maxSteps, setMaxSteps] = useState<number>(initial?.max_steps ?? 100);
  const [areas, setAreas] = useState<string[]>(initial?.areas ?? []);
  const [cadence, setCadence] = useState<Cadence>(initial?.cadence ?? emptyCadence());
  const [saving, setSaving] = useState(false);

  const setC = (patch: Partial<Cadence>) => setCadence((c) => ({ ...c, ...patch }));

  // Changing the cadence type must seed sane defaults for every field the
  // new type needs — a schedule loaded from the REST API may only carry
  // fields for its original type, so a bare type switch would otherwise
  // leave required fields undefined and the server would reject the save.
  const changeType = (t: CadenceType) => setCadence((c) => ({
    ...c,
    type: t,
    time_of_day: c.time_of_day ?? '02:00',
    weekdays: c.weekdays && c.weekdays.length > 0 ? c.weekdays : [1],
    day_of_month: c.day_of_month ?? 1,
    every_hours: c.every_hours ?? 6,
    every_minutes: c.every_minutes ?? 60,
    cron_expr: c.cron_expr ?? '0 2 * * *',
    timezone: c.timezone ?? browserTimezone(),
  }));

  const preview = useMemo(() => describeCadence(cadence), [cadence]);

  const save = async () => {
    if (!name.trim()) {
      notifications.show({ title: 'Name required', message: 'Give the schedule a name', color: 'red' });
      return;
    }
    setSaving(true);
    try {
      const input: ScheduleInput = { name: name.trim(), enabled, cadence, max_steps: maxSteps, areas };
      if (initial) {
        await schedulesApi.update(projectId, initial.id, input);
      } else {
        await schedulesApi.create(projectId, input);
      }
      notifications.show({ title: 'Saved', message: 'Schedule saved', color: 'green' });
      onSaved();
    } catch (e) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal opened onClose={onClose} title={initial ? 'Edit schedule' : 'New schedule'} size="lg">
      <Stack gap="md">
        <TextInput label="Name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly learning session" />
        <Switch label="Enabled" checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} />

        <div>
          <Text size="sm" fw={500} mb={4}>Cadence</Text>
          <SegmentedControl
            fullWidth
            value={cadence.type}
            onChange={(v) => changeType(v as CadenceType)}
            data={CADENCE_TYPES.map((c) => ({ value: c.value, label: c.label }))}
          />
        </div>

        {(cadence.type === 'daily' || cadence.type === 'weekly' || cadence.type === 'monthly') && (
          <TextInput
            label="Time of day"
            type="time"
            value={cadence.time_of_day ?? '02:00'}
            onChange={(e) => setC({ time_of_day: e.target.value })}
          />
        )}

        {cadence.type === 'weekly' && (
          <div>
            <Text size="sm" fw={500} mb={4}>Days</Text>
            <Chip.Group
              multiple
              value={(cadence.weekdays ?? []).map(String)}
              onChange={(vals) => setC({ weekdays: vals.map(Number) })}
            >
              <Group gap={6}>
                {WEEKDAYS.map((d) => <Chip key={d.value} value={String(d.value)}>{d.label}</Chip>)}
              </Group>
            </Chip.Group>
          </div>
        )}

        {cadence.type === 'monthly' && (
          <NumberInput label="Day of month" min={1} max={28} value={cadence.day_of_month ?? 1}
            onChange={(v) => setC({ day_of_month: Number(v) || 1 })}
            description="1–28 (so every month has the day)" />
        )}

        {cadence.type === 'hourly' && (
          <NumberInput label="Every N hours" min={1} max={23} value={cadence.every_hours ?? 6}
            onChange={(v) => setC({ every_hours: Number(v) || 1 })} />
        )}

        {cadence.type === 'interval' && (
          <NumberInput label="Every N minutes" min={15} value={cadence.every_minutes ?? 60}
            onChange={(v) => setC({ every_minutes: Number(v) || 15 })}
            description="Minimum interval is enforced by the server" />
        )}

        {cadence.type === 'cron' && (
          <TextInput label="Cron expression" value={cadence.cron_expr ?? ''}
            onChange={(e) => setC({ cron_expr: e.target.value })}
            description="Standard 5-field cron, e.g. 0 2 * * * (daily at 02:00)" />
        )}

        {cadence.type !== 'interval' && (
          <TextInput label="Timezone" value={cadence.timezone ?? 'UTC'}
            onChange={(e) => setC({ timezone: e.target.value })}
            description="IANA timezone, e.g. America/New_York" />
        )}

        <Alert color="blue" variant="light">{preview}</Alert>

        <Group grow>
          <NumberInput label="Max steps" min={0} value={maxSteps}
            onChange={(v) => setMaxSteps(Number(v) || 0)}
            description="0 = agent default" />
          <MultiSelect label="Areas" data={areaOptions} value={areas} onChange={setAreas}
            searchable clearable placeholder="All areas"
            description="Leave empty to run all areas" />
        </Group>

        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={save} loading={saving}>{initial ? 'Save' : 'Create'}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}
