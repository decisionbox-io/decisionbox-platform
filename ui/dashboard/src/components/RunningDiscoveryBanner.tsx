'use client';

// A small notice, top centre on every page, while a discovery is running in
// any project the reader can see (Can, 27 Dec 2026). New projects start their
// first discovery on their own, so someone who has gone on to another page
// still learns that one is under way and how far it has got. Informational
// only: no action, no close button, gone when nothing is running.

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { api } from '@/lib/api';

export const RUNNING_POLL_MS = 15_000;
const RUNNING = new Set(['pending', 'running']);

interface Running {
  project: string;
  progress: number;
}

export async function runningDiscoveries(): Promise<Running[]> {
  const projects = (await api.listProjects()) ?? [];
  const statuses = await Promise.all(
    projects.map((p) =>
      api.getProjectStatus(p.id).then(
        (s) => ({ name: p.name, run: s?.run }),
        () => ({ name: p.name, run: undefined }),
      ),
    ),
  );
  return statuses
    .filter((s) => s.run && RUNNING.has(s.run.status))
    .map((s) => ({ project: s.name, progress: Math.max(0, Math.min(100, Math.round(s.run?.progress ?? 0))) }));
}

export function bannerText(running: Running[]): string {
  if (running.length === 1) return `Discovery in progress · ${running[0].project} · ${running[0].progress}%`;
  return `${running.length} discoveries in progress`;
}

export default function RunningDiscoveryBanner() {
  const pathname = usePathname() ?? '';
  const signedOut = pathname.startsWith('/login') || pathname.startsWith('/auth');
  const [running, setRunning] = useState<Running[]>([]);

  useEffect(() => {
    if (signedOut) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      runningDiscoveries().then(
        (r) => {
          if (!cancelled) setRunning(r);
        },
        () => {
          // A failed look says nothing either way; keep what is shown.
        },
      ).finally(() => {
        if (!cancelled) timer = setTimeout(tick, RUNNING_POLL_MS);
      });
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [signedOut]);

  if (signedOut || running.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="running-discovery-banner"
      style={{
        position: 'fixed',
        top: 8,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 300,
        padding: '4px 12px',
        borderRadius: 999,
        background: 'var(--dbx-surface, #fff)',
        border: '1px solid var(--dbx-border-strong, #d8d8d4)',
        boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
        color: 'var(--dbx-text-secondary, #555)',
        fontSize: 12,
        lineHeight: '18px',
        pointerEvents: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      {bannerText(running)}
    </div>
  );
}
