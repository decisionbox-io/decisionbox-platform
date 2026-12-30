'use client';

// The person's bots in the active project (#555): a tile per bot, the latest
// cards from all of them, and the way to make a new one. There is no bot by
// default — this is where the first one is made.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { IconChevronRight } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, MetaLine, NoProjectSelected, PageHeader, Panel, SectionLabel } from '@/components/business/kit';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { UpdateCard } from '@/components/business/bots/UpdateCard';
import { announceBotsChanged } from '@/components/business/bots/useBots';
import { businessRoutes } from '@/lib/business/routes';
import { botsApi, type Bot, type BotList, type BotUpdate } from '@/lib/bots-api';


export default function BotsPage() {
  const { projectId } = useBusiness();
  return <BotsView key={projectId ?? 'none'} />;
}

function BotsView() {
  const { projectId } = useBusiness();
  const { enabled, loading: capsLoading } = useFeatureEnabled('bots');
  const [list, setList] = useState<BotList | null>(null);
  const [updates, setUpdates] = useState<BotUpdate[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!projectId) return;
    Promise.all([botsApi.list(projectId), botsApi.projectUpdates(projectId)]).then(
      ([l, u]) => {
        setError(null);
        setList(l);
        setUpdates(u);
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId]);

  useEffect(() => {
    if (enabled) load();
  }, [enabled, load]);

  if (!projectId) return <NoProjectSelected>Pick a project from the sidebar to see your bots in it.</NoProjectSelected>;
  if (capsLoading) return <LoadingBlocks rows={2} height={120} />;
  if (!enabled) {
    return (
      <ContentWidth>
        <EmptyState title="Bots are not available here" description="This deployment does not offer bots." testId="b-bots-unavailable" />
      </ContentWidth>
    );
  }
  if (error) return <InlineError message={error} onRetry={load} testId="b-bots-error" />;
  if (!list || !updates) return <LoadingBlocks rows={2} height={120} />;

  const byId = new Map<string, Bot>(list.bots.map((b) => [b.id, b]));
  const canMake = list.bots.length < list.max;

  return (
    <ContentWidth>
      <div data-testid="b-bots">
        <PageHeader
          title="Your bots"
          right={
            canMake && list.bots.length > 0 ? (
              <Link href={businessRoutes.newBot} data-testid="b-bots-create" className="dbx-b-btn dbx-b-btn-primary">
                + Create a bot
              </Link>
            ) : undefined
          }
        />

        {list.bots.length === 0 ? (
          <EmptyState
            title="Make your first bot"
            description="Give it one job, like watching visits to your stores. It will ask a few questions before it starts. Only you see it."
            action={
              <Link href={businessRoutes.newBot} className="dbx-b-btn dbx-b-btn-primary" data-testid="b-bots-create-first">
                Create your first bot
              </Link>
            }
            testId="b-bots-empty"
          />
        ) : (
          // The portal's directory: one panel of rows.
          <Panel rows>
            {list.bots.map((b) => (
              <Link
                key={b.id}
                href={businessRoutes.bot(b.id, projectId)}
                data-testid={`b-bots-tile-${b.id}`}
                className="dbx-b-prow"
              >
                <BotAvatar name={b.name} color={b.color} shape={b.shape} working={b.working} size={40} still state={b.status === 'draft' ? 'draft' : undefined} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 15, lineHeight: '22px', fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{b.name || 'New bot'}</span>
                  <MetaLine
                    style={{ marginTop: 4, fontSize: 12, lineHeight: '16px' }}
                    parts={[
                      b.status === 'draft' ? 'Not set up yet. Continue the interview' : b.brief.purpose,
                      b.working ? 'Working' : null,
                      b.unread > 0 ? `${b.unread} new` : null,
                    ]}
                  />
                </span>
                <IconChevronRight size={16} style={{ color: 'var(--dbx-text-tertiary)', flexShrink: 0 }} />
              </Link>
            ))}
          </Panel>
        )}

        {updates.length > 0 && (
          <section style={{ display: 'flex', flexDirection: 'column', marginTop: 32 }} data-testid="b-bots-latest">
            <SectionLabel>Latest from your bots</SectionLabel>
            {updates.map((u) => {
              const b = byId.get(u.bot_id);
              if (!b) return null;
              return (
                <UpdateCard
                  key={u.id}
                  update={u}
                  bot={b}
                  replyHref={businessRoutes.botReply(b.id, projectId, u.id)}
                  openHref={businessRoutes.bot(b.id, projectId)}
                  suggestion={{ projectId, botName: b.name }}
                  onNotUseful={(v) =>
                    botsApi.feedback(projectId, b.id, u.id, v).then(() => {
                      setUpdates((all) => all?.map((x) => (x.id === u.id ? { ...x, not_useful: v } : x)) ?? null);
                      announceBotsChanged();
                    }, () => undefined)
                  }
                />
              );
            })}
          </section>
        )}
      </div>
    </ContentWidth>
  );
}
