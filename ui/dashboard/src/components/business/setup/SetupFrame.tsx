'use client';

// The frame of a new project's setup (Can, 25 Dec 2026; Codex's layout): a
// screen of its own, as Settings is, with a bar of its own instead of the
// sidebar. The wordmark on the left, the three steps in the middle, and "Save
// and finish later" on the right, back to the page the reader came from: the
// setup carries on behind the scenes either way.

import { useSyncExternalStore, type ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { IconCheck } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { returnAddress } from '@/lib/business/settings-return';
import { businessRoutes } from '@/lib/business/routes';

export type SetupStage = 0 | 1 | 2;

// The session's values change only as the reader moves between pages, which
// renders the frame again: nothing to subscribe to.
const noSubscription = () => () => {};

/** The three steps: the first names the reader's path. */
export function stepLabels(path: 'files' | 'warehouse' | null): string[] {
  return [path === 'files' ? 'Add files' : 'Connect data', 'Learn your work', 'Meet your bots'];
}

// A new customer arrives from the cloud portal's Workspace step
// (`/b/new-project?workspace=done`): their first project's steps then start
// with Workspace, done, so the steps run on from the portal's. Kept for the
// tab, as the reader moves through the setup's pages.
const WORKSPACE_KEY = 'dbx-setup-workspace-done';

function workspaceStepDone(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (new URLSearchParams(window.location.search).get('workspace') === 'done') {
      sessionStorage.setItem(WORKSPACE_KEY, '1');
      return true;
    }
    return sessionStorage.getItem(WORKSPACE_KEY) === '1';
  } catch {
    return false;
  }
}

/** The first project is open: a later new project starts at its own first step. */
export function clearWorkspaceStep(): void {
  try {
    sessionStorage.removeItem(WORKSPACE_KEY);
  } catch {
    /* Nothing kept. */
  }
}

export function Stepper({ labels, at }: { labels: string[]; at: number }) {
  return (
    <ol className="dbx-b-stepper" data-testid="b-setup-stepper" aria-label="Steps">
      {labels.map((label, i) => {
        const state = i < at ? 'done' : i === at ? 'current' : 'next';
        return (
          <li key={label} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
            {i > 0 && <span className="dbx-b-steprule" aria-hidden />}
            <span className="dbx-b-stepdot" aria-hidden>
              {state === 'done' ? <IconCheck size={14} stroke={3} /> : i + 1}
            </span>
            <span className="dbx-b-steplabel">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export default function SetupFrame({
  labels,
  at,
  children,
}: {
  labels: string[];
  at: SetupStage;
  children: ReactNode;
}) {
  const { projectId } = useBusiness();
  // Where "Save and finish later" goes: the page the reader left, or the Feed.
  // And whether the steps run on from the portal's Workspace step. Both are
  // kept in the browser's session; the server renders the defaults.
  const exit = useSyncExternalStore(noSubscription, () => returnAddress(projectId), () => businessRoutes.home);
  const workspace = useSyncExternalStore(noSubscription, workspaceStepDone, () => false);
  const shown = workspace ? ['Workspace', ...labels] : labels;
  const shownAt = workspace ? at + 1 : at;

  return (
    <div className="dbx-b-setup" data-testid="b-setup">
      <header className="dbx-b-setupbar">
        <Link href={exit} aria-label="DecisionBox" className="dbx-b-setuplogo">
          <Image src="/logo-wordmark.svg" alt="DecisionBox" width={140} height={24} className="dbx-b-logo-on-light" style={{ height: 24, width: 'auto' }} priority />
          <Image src="/logo-wordmark-light.svg" alt="DecisionBox" width={140} height={24} className="dbx-b-logo-on-dark" style={{ height: 24, width: 'auto' }} />
        </Link>
        <Stepper labels={shown} at={shownAt} />
        <Link href={exit} className="dbx-b-btn dbx-b-btn-link dbx-b-setuplater" data-testid="b-setup-later">
          Save and finish later
        </Link>
      </header>
      <div className="dbx-b-setupbody">{children}</div>
    </div>
  );
}
