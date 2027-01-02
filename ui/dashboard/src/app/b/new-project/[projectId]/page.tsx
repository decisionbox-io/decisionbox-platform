'use client';

// One new project's setup, at the step it is on (Can, 25 Dec 2026): the data
// it waits for (files, or a data source), then "DecisionBox is learning your
// work", then "Meet your bots". What it shows is read from the setup the
// workspace keeps, so a reader can close the page and come back to where it
// got to; the work itself goes on behind the scenes either way.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import SetupFrame, { stepLabels, type SetupStage } from '@/components/business/setup/SetupFrame';
import FilesStep from '@/components/business/setup/FilesStep';
import ConnectStep from '@/components/business/setup/ConnectStep';
import LearningScreen from '@/components/business/setup/LearningScreen';
import MeetBots from '@/components/business/setup/MeetBots';
import { InlineError, LoadingBlocks } from '@/components/business/kit';
import { botsReady, projectSetupApi, type ProjectSetup } from '@/lib/business/project-setup-api';

const POLL_MS = 3000;

export default function ProjectSetupPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const params = useSearchParams();
  const [setup, setSetup] = useState<ProjectSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The reader chose to meet their bots, or has met them before: once.
  const [meeting, setMeeting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Counts the retries after a failed read: each one reads again.
  const [tries, setTries] = useState(0);

  const load = useCallback(() => {
    projectSetupApi.get(projectId).then(
      (s) => {
        setSetup(s);
        setError(null);
      },
      (e: Error) => {
        setError(e.message);
        // A read that failed while the workspace works is tried again; the
        // screen keeps what it last had.
        timer.current = setTimeout(() => setTries((n) => n + 1), POLL_MS * 2);
      },
    );
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load, tries]);

  // Read again while the workspace is working on it.
  useEffect(() => {
    if (!setup || setup.status !== 'running') return;
    timer.current = setTimeout(load, POLL_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [setup, load]);

  if (error && !setup) {
    return (
      <SetupFrame labels={stepLabels(null)} at={0}>
        <InlineError message={error} onRetry={load} testId="b-setup-error" />
      </SetupFrame>
    );
  }
  if (!setup) {
    return (
      <SetupFrame labels={stepLabels(null)} at={0}>
        <LoadingBlocks rows={2} height={140} />
      </SetupFrame>
    );
  }

  const labels = stepLabels(setup.start);
  const waiting = setup.status === 'waiting_for_data';
  const meet = meeting || (botsReady(setup) && Boolean(setup.seen_learning));
  const at: SetupStage = waiting ? 0 : meet ? 2 : 1;

  // start, retry and seen answer with the setup alone: keep what was
  // understood until the next read brings it again.
  const keep = (s: ProjectSetup) => setSetup((prev) => ({ ...prev, ...s, understood: prev?.understood ?? [], current: prev?.current ?? '' }));
  const started = keep;

  return (
    <SetupFrame labels={labels} at={at}>
      {waiting && setup.start === 'files' && <FilesStep projectId={projectId} onStarted={started} />}
      {waiting && setup.start === 'warehouse' && (
        <ConnectStep projectId={projectId} source={params.get('source')} egressIps={setup.egress_ips ?? []} onStarted={started} />
      )}
      {!waiting && !meet && (
        <LearningScreen
          setup={setup}
          onRetry={() => projectSetupApi.retry(projectId).then(keep, (e: Error) => setError(e.message))}
          onMeet={() => {
            setMeeting(true);
            // Once a project: the next visit goes straight to the bots.
            projectSetupApi.seen(projectId).then(keep, () => {});
          }}
        />
      )}
      {!waiting && meet && <MeetBots projectId={projectId} />}
    </SetupFrame>
  );
}
