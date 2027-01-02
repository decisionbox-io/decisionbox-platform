'use client';

// One of the project's Team Bots (#579): opens the reader's own copy of it —
// made on first open — and goes to its page, which is a bot's page like any
// other. A Team Bot whose topic no learning session has covered yet says so.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, LoadingBlocks, NoProjectSelected } from '@/components/business/kit';
import { announceBotsChanged } from '@/components/business/bots/useBots';
import { businessRoutes } from '@/lib/business/routes';
import { botsApi } from '@/lib/bots-api';

export default function TeamBotPage() {
  const { projectId } = useBusiness();
  const params = useParams<{ areaId: string }>();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const areaId = params?.areaId ?? '';

  useEffect(() => {
    if (!projectId || !areaId) return;
    let live = true;
    botsApi.openTeam(projectId, areaId).then(
      (bot) => {
        if (!live) return;
        announceBotsChanged();
        router.replace(businessRoutes.bot(bot.id, projectId));
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId, areaId, router]);

  if (!projectId) return <NoProjectSelected>Pick a project from the sidebar to open its Team Bots.</NoProjectSelected>;
  return (
    <ContentWidth>
      {error ? (
        <EmptyState
          testId="b-team-unavailable"
          title="This team bot is unavailable"
          description={error}
          action={<Link href={businessRoutes.home} className="dbx-b-link">Back to Home</Link>}
        />
      ) : (
        <LoadingBlocks rows={2} />
      )}
    </ContentWidth>
  );
}
