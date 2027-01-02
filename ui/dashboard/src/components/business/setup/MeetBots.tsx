'use client';

// Meet your bots (Can, 25 Dec 2026): the project's Team Bots, one for each of
// the playbook's topics, shown as soon as the playbook exists. They are
// already at work on their first learning session and write to the reader
// when they find something. "Open my project" opens the project's Feed.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { InlineError, LoadingBlocks, PageHeader } from '@/components/business/kit';
import { botsApi, type TeamBot } from '@/lib/bots-api';
import { clearWorkspaceStep } from '@/components/business/setup/SetupFrame';
import { businessRoutes } from '@/lib/business/routes';

export default function MeetBots({ projectId }: { projectId: string }) {
  const router = useRouter();
  const { selectProject, reloadProjects } = useBusiness();
  const [bots, setBots] = useState<TeamBot[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    botsApi.team(projectId).then(
      (list) => setBots(list.team ?? []),
      (e: Error) => setError(e.message),
    );
  }, [projectId]);

  const open = () => {
    clearWorkspaceStep();
    reloadProjects();
    selectProject(projectId);
    router.push(businessRoutes.home);
  };

  return (
    <div data-testid="b-setup-bots">
      <PageHeader
        title="Meet your bots"
        description="We created them from the topics in your data. They are already working and will write to you when they find something."
      />
      {error && <InlineError message={error} testId="b-setup-bots-error" />}
      {!bots && !error && <LoadingBlocks rows={1} height={240} />}
      {bots && (
        <div className="dbx-b-botgrid">
          {bots.map((b) => (
            <div key={b.area_id} className="dbx-b-panel dbx-b-botcard" data-testid={`b-setup-bot-${b.area_id}`}>
              <div className="dbx-b-botband">
                <BotAvatar name={b.name} color={b.color} shape={b.shape} size={80} team working={b.working} />
              </div>
              <div className="dbx-b-botbody">
                <h3>{b.name}</h3>
                {b.description && <p>{b.description}</p>}
              </div>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 32 }}>
        <button type="button" className="dbx-b-btn dbx-b-btn-primary" data-testid="b-setup-open" onClick={open}>
          Open my project
        </button>
      </div>
    </div>
  );
}
