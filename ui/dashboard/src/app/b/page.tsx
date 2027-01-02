'use client';

// The Feed (#579; Can, 21 to 23 Dec 2026): one stream of cards — what the
// reader's bots wrote to them, their own insights and recommendations in
// their "For you" order, the newest executive summary with the run's video,
// and questions to start a conversation. The server keeps it and decides what
// is in it and in what order (bots/feed); this screen draws a page at a time
// and skips a kind of card it does not know. The chat bar docked under it
// asks about the project; the project overview is under Findings.
//
// Cards (the default, Can 25 Dec) lays the same cards out in a grid, with a
// finding as the card Findings shows; List is the stream as it was.
//
// A deployment without bots has no feed, so Home is the overview.

import { Fragment, type ReactNode, useCallback, useEffect, useState } from 'react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, PageHeader, ViewSwitch, cardGridColumns } from '@/components/business/kit';
import FindingTile from '@/components/business/findings/FindingTile';
import { FeedFinding } from '@/components/business/home/ForYou';
import { insightToFinding, recommendationToFinding, type BusinessFinding } from '@/lib/business/finding';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { UpdateCard } from '@/components/business/bots/UpdateCard';
import HomeOverview from '@/components/business/home/HomeOverview';
import { FeedSummaryCard } from '@/components/business/home/FeedSummary';
import { FeedQuestionsCard } from '@/components/business/home/FeedQuestions';
import { businessRoutes } from '@/lib/business/routes';
import { feedApi, type FeedCard } from '@/lib/business/feed-api';
import { useListView } from '@/lib/business/view-choice';
import { useFindingBots } from '@/components/business/findings/findingBots';

export default function BusinessHomePage() {
  const { projectId } = useBusiness();
  const { enabled, loading } = useFeatureEnabled('bots');
  // No project yet: the overview asks which one.
  // Home is the bots' feed (Can, 21 Dec); the project overview is under
  // Findings. Without bots there is no feed, so the overview is Home.
  if (!projectId || (!loading && !enabled)) return <HomeOverview />;
  return <Feed key={projectId} />;
}

function Feed() {
  const { projectId, project } = useBusiness();
  const [cards, setCards] = useState<FeedCard[] | null>(null);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [view, setView] = useListView('feed');
  // Each finding's Team Bot, on its card (Eren, 25 Dec).
  const botOf = useFindingBots(projectId);

  const load = useCallback(() => {
    if (!projectId) return;
    feedApi.page(projectId).then(
      (page) => {
        setError(null);
        setCards(page.items);
        setNext(page.next_cursor);
      },
      (e: Error) => setError(e.message),
    );
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const showMore = () => {
    if (!projectId || !next || more) return;
    setMore(true);
    feedApi.page(projectId, next).then(
      (page) => {
        setCards((have) => [...(have ?? []), ...page.items]);
        setNext(page.next_cursor);
        setMore(false);
      },
      (e: Error) => {
        setError(e.message);
        setMore(false);
      },
    );
  };

  const grid = view === 'cards';
  // In the grid the summary and the questions take the whole row.
  const wholeRow = (key: string, el: ReactNode) =>
    grid ? (
      <div key={key} style={WHOLE_ROW}>
        {el}
      </div>
    ) : (
      <Fragment key={key}>{el}</Fragment>
    );
  // One card of the Feed. In the grid a finding is the card Findings shows.
  const draw = (card: FeedCard) => {
    if (!projectId) return null;
    switch (card.type) {
      case 'summary':
        return wholeRow(card.id, <FeedSummaryCard summary={card.summary} projectId={projectId} />);
      case 'questions':
        return wholeRow(card.id, <FeedQuestionsCard questions={card.questions.questions} projectId={projectId} />);
      case 'finding': {
        const f = card.finding;
        const finding: BusinessFinding =
          f.kind === 'insight' ? insightToFinding(f.insight) : recommendationToFinding(f.recommendation);
        return grid ? (
          <FindingTile
            key={card.id}
            finding={finding}
            bot={botOf(finding)}
            unread={!f.read}
            href={f.kind === 'insight' ? businessRoutes.insight(finding.id, projectId) : businessRoutes.recommendation(finding.id, projectId)}
          />
        ) : (
          <FeedFinding key={card.id} finding={finding} projectId={projectId} unread={!f.read} bot={botOf(finding)} />
        );
      }
      case 'message': {
        const u = card.message.update;
        const author = card.message.bot;
        const team = author?.kind === 'team';
        return (
          // The whole card leads to the message on its bot's page, shown
          // whole, with Reply and Not useful (Eren, 25 Dec).
          <UpdateCard
            key={card.id}
            feed
            update={u}
            bot={author ? { name: author.name, color: author.color, shape: author.shape, team } : undefined}
            openHref={businessRoutes.botUpdate(u.bot_id, projectId, u.id)}
            seeAllHref={team && author?.area_id && u.discovery_id ? businessRoutes.insightsForSession(author.area_id, u.discovery_id, projectId) : undefined}
            suggestion={{ projectId, botName: author?.name ?? 'Your bot' }}
          />
        );
      }
      default:
        return null;
    }
  };

  if (!projectId) return null;

  return (
    <ContentWidth>
      <PageHeader
        testId="b-feed-title"
        title="Feed"
        // No date beside the switch (Eren, 25 Dec): each card says when.
        right={cards && cards.length > 0 ? <ViewSwitch view={view} onChange={setView} /> : undefined}
      />

      {error && <InlineError message={error} onRetry={load} testId="b-feed-error" />}
      {!cards && !error && <LoadingBlocks rows={3} height={110} />}
      {cards && cards.length === 0 && (
        <EmptyState
          testId="b-feed-empty"
          title="Nothing yet"
          description={`After the next learning session, each of ${project?.name ? `${project.name}'s` : 'the project’s'} Team Bots writes to you here about what changed in its topic. Your own bots write here too.`}
        />
      )}
      {cards && cards.length > 0 && (
        // The same element either way, so a card keeps what the reader did on
        // it (a suggestion answered) when the view changes.
        <div
          data-testid="b-feed"
          data-view={view}
          style={grid ? { display: 'grid', gridTemplateColumns: cardGridColumns(360), gap: 12 } : { display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          {cards.map(draw)}
          {next && (
            <button
              type="button"
              data-testid="b-feed-more"
              disabled={more}
              onClick={showMore}
              className="dbx-b-btn dbx-b-btn-outline"
              style={grid ? { ...WHOLE_ROW, justifySelf: 'start' } : { alignSelf: 'flex-start' }}
            >
              Show more
            </button>
          )}
        </div>
      )}
    </ContentWidth>
  );
}

const WHOLE_ROW: React.CSSProperties = { gridColumn: '1 / -1' };
