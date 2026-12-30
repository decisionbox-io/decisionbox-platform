'use client';

// Makes a new bot and opens its interview. Reached from "New bot" in the
// sidebar and on the bots screen; the bot exists, as a draft, from here on,
// so leaving half-way keeps the answers given so far.

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, LoadingBlocks, NoProjectSelected } from '@/components/business/kit';
import { announceBotsChanged } from '@/components/business/bots/useBots';
import { businessRoutes } from '@/lib/business/routes';
import { botsApi } from '@/lib/bots-api';

export default function NewBotPage() {
  const { projectId } = useBusiness();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  // One bot per visit: an effect run twice must not make two.
  const made = useRef<string | null>(null);

  useEffect(() => {
    if (!projectId || made.current === projectId) return;
    made.current = projectId;
    botsApi.create(projectId).then(
      (bot) => {
        announceBotsChanged();
        router.replace(businessRoutes.bot(bot.id, projectId));
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId, router]);

  if (!projectId) return <NoProjectSelected>Pick a project from the sidebar to make a bot for it.</NoProjectSelected>;
  if (error) {
    return (
      <ContentWidth>
        <EmptyState title="No new bot" description={error} testId="b-bots-new-error" />
      </ContentWidth>
    );
  }
  return <LoadingBlocks rows={1} height={160} />;
}
