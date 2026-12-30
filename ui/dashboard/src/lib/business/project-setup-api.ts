// A new project, set up behind the scenes (projectsetup; Can, 25 Dec 2026).
// The business view asks for a project, gives it files or a data source, and
// from there the workspace does the rest itself: the index of the tables, the
// playbook, the first learning session and a weekly schedule. These calls read
// and drive that setup; none of them shows a learning session's details.

import type { ProviderMeta } from '@/lib/api';

export type SetupStart = 'files' | 'warehouse';
export type SetupStatus = 'waiting_for_data' | 'running' | 'failed' | 'done';
export type SetupStep = 'data' | 'index' | 'playbook' | 'accept' | 'first_session' | 'schedule' | 'done';
export type FirstSession = '' | 'pending' | 'running' | 'completed' | 'failed';

/** One thing the setup has understood, in its own stored words. */
export interface Understood {
  key: string;
  title: string;
  detail?: string;
}

export interface ProjectSetup {
  project_id: string;
  name: string;
  start: SetupStart;
  step: SetupStep;
  status: SetupStatus;
  error?: string;
  seen_learning?: boolean;
  understood?: Understood[];
  /** What it is doing now, in a short sentence; empty when nothing is. */
  current?: string;
  /** The playbook's topics, once it is accepted: one bot each. */
  bots?: number;
  first_session?: FirstSession;
  /** Where this workspace reaches a data source from, for a firewall. */
  egress_ips?: string[];
  /** The public half of the key pair made for the data source. */
  public_key?: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && (body.error as string)) || `The request failed (${res.status})`);
  // Some handlers wrap their answer in `data`.
  return (body && typeof body === 'object' && 'data' in body ? body.data : body) as T;
}

const base = '/api/v1/project-setup';

export const projectSetupApi = {
  /** language is what the project's findings are written in; empty leaves the default. */
  create: (name: string, start: SetupStart, language = '') =>
    call<{ project_id: string; setup: ProjectSetup }>(base, { method: 'POST', body: JSON.stringify({ name, start, language }) }),
  /** The reader's setups still under way, for Resume. */
  unfinished: () => call<ProjectSetup[]>(base).then((list) => list ?? []),
  /** The setup, with what it has understood and is doing now. */
  get: (projectId: string) =>
    call<{ setup: ProjectSetup; understood?: Understood[]; current?: string; bots?: number; first_session?: FirstSession; egress_ips?: string[] }>(
      `${base}/${encodeURIComponent(projectId)}`,
    ).then((v) => ({
      ...v.setup,
      understood: v.understood ?? [],
      current: v.current ?? '',
      bots: v.bots ?? 0,
      first_session: v.first_session,
      egress_ips: v.egress_ips ?? [],
    })),
  /** The data source's key pair: the private half stays in the project's secrets. */
  keypair: (projectId: string, renew = false) =>
    call<{ public_key: string }>(`${base}/${encodeURIComponent(projectId)}/keypair${renew ? '?renew=1' : ''}`, { method: 'POST' }),
  start: (projectId: string) => call<ProjectSetup>(`${base}/${encodeURIComponent(projectId)}/start`, { method: 'POST' }),
  retry: (projectId: string) => call<ProjectSetup>(`${base}/${encodeURIComponent(projectId)}/retry`, { method: 'POST' }),
  seen: (projectId: string) => call<ProjectSetup>(`${base}/${encodeURIComponent(projectId)}/seen`, { method: 'POST' }),
};

/** Whether the playbook is in, so its topics can be shown as bots. */
export function botsReady(setup: ProjectSetup): boolean {
  return ['first_session', 'schedule', 'done'].includes(setup.step) || setup.status === 'done';
}

// The order sources are offered in (Can's mockup); any other comes after.
const SOURCE_ORDER = ['snowflake', 'bigquery', 'databricks', 'redshift', 'postgres', 'mssql', 'oracle', 'hana', 'qlik'];

/** Sources that can carry a project on their own (tables of rows, not a cube), in the mockup's order. */
export function projectSources(providers: ProviderMeta[]): ProviderMeta[] {
  const rank = (id: string) => {
    const i = SOURCE_ORDER.indexOf(id);
    return i < 0 ? SOURCE_ORDER.length : i;
  };
  return providers.filter((p) => (p.shape ?? 'entities') !== 'cube').sort((a, b) => rank(a.id) - rank(b.id));
}

/** Sources that sign in with a key pair we make, so there is no password to share. */
export const KEY_PAIR_SOURCES: Record<string, string> = { snowflake: 'key_pair' };
