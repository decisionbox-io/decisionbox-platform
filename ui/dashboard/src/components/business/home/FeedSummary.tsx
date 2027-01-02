'use client';

// The executive summary's card in the Feed, with the run's video when there
// is one (Can, 23 Dec: "show the video and exec summary (truncated, because
// it's long) in the feed if there is any"). The Feed's server decides where
// it goes and serves only what the card shows (bots/feed).
//
// The summary is the run's own writing: its headline, deck and opening
// paragraph are shown as written, only cut short; the whole card is the way
// to all of it (Eren, 25 Dec), with the video playable above that link. Its
// citation markers are links in the full document and are left out of the
// excerpt.

import { IconFileText } from '@tabler/icons-react';
import BusinessVideo from '@/components/business/BusinessVideo';
import { citationToken, renderInline } from '@/components/execsummary/citations';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import type { FeedSummary } from '@/lib/business/feed-api';
import { businessRoutes } from '@/lib/business/routes';
import { FeedHead, FeedTitle } from '@/components/business/home/FeedParts';
import { When } from '@/components/business/kit';

// A citation marker with the space before it: "days {{I:x}}." reads "days.".
const marker = new RegExp(`\\s*${citationToken.source}`, 'g');

/** The summary's opening, as written, without its citation markers. */
export function summaryExcerpt(summary: Pick<FeedSummary, 'lead'>): string {
  const first = summary.lead.article?.[0]?.text ?? '';
  return [summary.lead.deck ?? '', first]
    .map((t) => t.replace(marker, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
}

/** The summary's card: its headline, the run's video, its opening, the way to the rest. */
export function FeedSummaryCard({ summary, projectId }: { summary: FeedSummary; projectId: string }) {
  const { enabled: videoOn } = useFeatureEnabled('video-summary');
  const href = businessRoutes.summary(summary.discovery_id, summary.version, undefined, projectId);
  const excerpt = summaryExcerpt(summary);
  return (
    <article data-testid="b-feed-summary" className="dbx-b-panel dbx-b-feedcard dbx-b-feedlink">
      <FeedHead
        icon={<IconFileText size={16} />}
        kind="summary"
        label="Executive summary"
        when={summary.generated_at ? <When at={summary.generated_at} /> : summary.issue?.date_label}
      />
      <FeedTitle href={href}>
        {renderInline(summary.lead.headline.replace(marker, '').trim(), 'h')}
      </FeedTitle>
      {videoOn && (
        <div className="dbx-b-above" style={{ marginTop: 10 }}>
          <BusinessVideo discoveryId={summary.discovery_id} compact />
        </div>
      )}
      {excerpt && (
        <p data-testid="b-feed-summary-excerpt" className="dbx-b-feedbody dbx-b-clamp">
          {renderInline(excerpt, 'x')}
        </p>
      )}
    </article>
  );
}
