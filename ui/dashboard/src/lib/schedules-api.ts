// Enterprise API client for per-project run scheduling.
// Uses the same fetch/proxy pattern as the community api.ts.

const API_BASE = '';

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { ...headers, ...(options?.headers as Record<string, string>) },
    });
  } catch (err) {
    throw new Error(
      `Cannot connect to DecisionBox API. ` +
        `Make sure the API is running. ` +
        `Original error: ${(err as Error).message}`,
    );
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error || `API error: ${res.status}`);
  }
  return json.data as T;
}

// --- Types ---

export type CadenceType = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'interval' | 'cron';

export interface Cadence {
  type: CadenceType;
  time_of_day?: string; // "HH:MM" — daily/weekly/monthly
  weekdays?: number[]; // 0=Sun..6=Sat — weekly
  day_of_month?: number; // 1..28 — monthly
  every_hours?: number; // hourly
  every_minutes?: number; // interval
  cron_expr?: string; // cron (advanced)
  timezone?: string; // IANA
}

export interface Schedule {
  id: string;
  project_id: string;
  name: string;
  enabled: boolean;
  cadence: Cadence;
  max_steps: number;
  areas: string[] | null;
  overlap_policy: string;
  next_run_at?: string;
  last_run_at?: string;
  last_run_id?: string;
  last_status?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export type ScheduleInput = {
  name: string;
  enabled: boolean;
  cadence: Cadence;
  max_steps: number;
  areas: string[];
};

export interface RunNowResponse {
  status: string;
  run_id: string;
}

// --- Constants ---

export const CADENCE_TYPES: { value: CadenceType; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'hourly', label: 'Every N hours' },
  { value: 'interval', label: 'Every N minutes' },
  { value: 'cron', label: 'Advanced (cron)' },
];

export const WEEKDAYS = [
  { value: 0, label: 'Sun' },
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
];

// --- API ---

export const schedulesApi = {
  list: (projectId: string) =>
    request<Schedule[]>(`/api/v1/projects/${projectId}/schedules`),

  get: (projectId: string, id: string) =>
    request<Schedule>(`/api/v1/projects/${projectId}/schedules/${id}`),

  create: (projectId: string, input: ScheduleInput) =>
    request<Schedule>(`/api/v1/projects/${projectId}/schedules`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  update: (projectId: string, id: string, input: ScheduleInput) =>
    request<Schedule>(`/api/v1/projects/${projectId}/schedules/${id}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  remove: (projectId: string, id: string) =>
    request<void>(`/api/v1/projects/${projectId}/schedules/${id}`, {
      method: 'DELETE',
    }),

  runNow: (projectId: string, id: string) =>
    request<RunNowResponse>(`/api/v1/projects/${projectId}/schedules/${id}/run-now`, {
      method: 'POST',
    }),
};

// describeCadence renders a friendly, human-readable summary of a cadence
// for the list + preview. Pure client-side; the server returns the
// authoritative next_run_at.
export function describeCadence(c: Cadence): string {
  const tz = c.timezone ? ` ${c.timezone}` : '';
  switch (c.type) {
    case 'daily':
      return `Every day at ${c.time_of_day ?? '??:??'}${tz}`;
    case 'weekly': {
      const days = (c.weekdays ?? [])
        .slice()
        .sort((a, b) => a - b)
        .map((d) => WEEKDAYS[d]?.label ?? String(d))
        .join(', ');
      return `Every ${days || '—'} at ${c.time_of_day ?? '??:??'}${tz}`;
    }
    case 'monthly':
      return `Day ${c.day_of_month ?? '?'} of each month at ${c.time_of_day ?? '??:??'}${tz}`;
    case 'hourly':
      return `Every ${c.every_hours ?? '?'} hour(s)`;
    case 'interval':
      return `Every ${c.every_minutes ?? '?'} minute(s)`;
    case 'cron':
      return `cron: ${c.cron_expr ?? ''}${tz}`;
    default:
      return 'Unknown cadence';
  }
}
