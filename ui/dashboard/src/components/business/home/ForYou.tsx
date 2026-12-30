'use client';

// A finding's card on the Feed (Can, 22 Dec: "we should include insights,
// recommendations specific to the user profile just like we order insights
// 'for you'", and "mixed, not sections"). Which findings, and in what order,
// is the Feed's server's to say (bots/feed).
//
// Each finding is the playbook's own: its title and the start of its first
// paragraph exactly as written (cut to two lines), and its facts as the
// Findings table's pills (Can, 24 Dec). The whole card is one link to the
// finding's page (Eren, 25 Dec); only the rating sits above it.

import { IconBulb, IconTrendingUp } from '@tabler/icons-react';
import Markdown from '@/components/common/Markdown';
import { AxisPill, previewOf } from '@/components/business/findings/FindingCard';
import FeedbackCard from '@/components/business/findings/FeedbackCard';
import { FeedHead, FeedTitle } from '@/components/business/home/FeedParts';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import type { FindingBot } from '@/components/business/findings/findingBots';
import { usePermissions } from '@/components/PermissionProvider';
import { displayHeadline, type BusinessFinding } from '@/lib/business/finding';
import { When } from '@/components/business/kit';
import { confidenceChip, priorityChip, severityChip } from '@/lib/business/scoring';
import { businessRoutes } from '@/lib/business/routes';

/** One finding in the feed: a card, as a bot's message is. */
export function FeedFinding({ finding, projectId, unread, bot }: { finding: BusinessFinding; projectId: string; unread: boolean; bot?: FindingBot }) {
  const insight = finding.kind === 'insight';
  const href = insight ? businessRoutes.insight(finding.id, projectId) : businessRoutes.recommendation(finding.id, projectId);
  // Never "Investigate" (Eren, 25 Dec).
  const tier = finding.scoring?.priority_tier === 'investigate' ? null : priorityChip(finding.scoring);
  const band = severityChip(finding.scoring, { inherited: !insight, analysisArea: insight ? finding.analysisArea : undefined });
  const confidence = confidenceChip(finding.scoring);
  const lead = previewOf(finding);
  // Rated where it is read (Can, 23 Dec): an insight takes the same thumbs
  // up or down as on its page, under the same permission.
  const { can, resolved } = usePermissions();
  const mayRate = insight && Boolean(finding.discoveryId) && resolved && can('feedback.give', 'viewer');
  return (
    <article data-testid={`b-feed-finding-${finding.id}`} data-kind={finding.kind} className="dbx-b-panel dbx-b-feedcard dbx-b-feedlink">
      <FeedHead
        // The bot it is from, as on a bot's message (Eren, 25 Dec).
        icon={
          bot ? <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} team size={24} still />
            : insight ? <IconTrendingUp size={16} /> : <IconBulb size={16} />
        }
        kind={finding.kind}
        label={insight ? 'Insight' : 'Recommendation'}
        source={bot?.name}
        when={finding.observedAt ? <When at={finding.observedAt} /> : undefined}
      />
      <FeedTitle href={href} read={!unread}>
        {displayHeadline(finding)}
      </FeedTitle>
      {lead && (
        <div className="dbx-b-feedbody dbx-b-message dbx-b-clamp">
          <Markdown className="dbx-b-embed">{lead}</Markdown>
        </div>
      )}
      {(tier || band || confidence) && (
        <div className="dbx-b-feedmeta">
          {tier && <AxisPill chip={tier} headed={false} bare testId="b-feed-finding-priority" />}
          {band && <AxisPill chip={band} headed={false} testId="b-feed-finding-severity" />}
          {confidence && <AxisPill chip={confidence} headed={false} testId="b-feed-finding-confidence" />}
        </div>
      )}
      {mayRate && finding.discoveryId && (
        <div className="dbx-b-feedactions">
          <FeedbackCard projectId={projectId} discoveryId={finding.discoveryId} kind="insight" findingId={finding.id} compact />
        </div>
      )}
    </article>
  );
}
