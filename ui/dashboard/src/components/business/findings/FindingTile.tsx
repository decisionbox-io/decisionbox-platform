'use client';

// One insight or recommendation, as a card (#519): the Cards view of
// Findings, a saved list and the Feed, which is the default (Can, 25 Dec:
// "cards default just like previous version"; the List view is FindingCard's
// row). This is the card the business view shipped with, unchanged but for
// the "Where you were" words: the card just come back from is still marked,
// by its colour.
//
// Ported from the mobile client's `features/findings/widgets/finding_card.dart`:
// the headline, two lines of prose, and the facts a reader triages by — the
// severity or the priority, the analysis area, how many it affects or what it
// would move, and whether its claims checked out. No coloured strip down its
// left edge (Eren, 25 Dec): the pills already say how severe it is.
//
// A header line says which bot it is from and when it was found (Eren, 25
// Dec: "show the bot information for each findings ... the bot character and
// name"; the date was missing in the grid), as the Feed's cards do: "3 hours
// ago" within a week, the full date and time on hover.
//
// An unread finding carries a dot before its title, as it does in the full
// view: the read mark is one of the two writes the business view keeps,
// because it is the reader's own shelf and not a change to the project.

import {
  displayHeadline,
  impactSummary,
  type BusinessFinding,
} from '@/lib/business/finding';
import { label as toLabel } from '@/lib/business/format';
import {
  priorityStyle,
  severityStyle,
  toneStyle,
} from '@/components/business/findings/severity';
import { LEGACY_MARK, legacyNote, priorityChip, severityChip } from '@/lib/business/scoring';
import VerdictBadge from '@/components/business/findings/VerdictBadge';
import type { FindingBot } from '@/components/business/findings/findingBots';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { KindPill } from '@/components/business/home/FeedParts';
import { Highlighted } from '@/components/business/findings/Highlight';
import { SurfaceCard, TagPill, When } from '@/components/business/kit';

export default function FindingTile({
  finding,
  href,
  unread = false,
  current = false,
  bot,
  grouped = false,
  showKind = false,
  highlight,
}: {
  finding: BusinessFinding;
  href: string;
  unread?: boolean;
  /** The Team Bot it is from: its face and name lead the card. */
  bot?: FindingBot;
  /** Under a group heading that already says its priority, as a row is. */
  grouped?: boolean;
  /** Says Insight or Recommendation first: where the two are mixed. */
  showKind?: boolean;
  /** A search's words, marked in the title and the text. */
  highlight?: string[];
  /**
   * The finding the reader was last in. Marked on the way back so they do
   * not have to find their place again in a list of fifty.
   */
  current?: boolean;
}) {
  const style =
    finding.kind === 'insight' ? severityStyle(finding.severity) : priorityStyle(finding.priority);
  // Since the scoring epic the lead pill is the engine's PRIORITY TIER, which
  // is the judgement a reader triages by: it folds the severity band together
  // with how far the ranking trusts the evidence, so a severe finding nothing
  // has checked reads "Investigate" here instead of outranking a smaller one
  // the warehouse confirmed. The severity band rides beside it, because the
  // tier alone loses how big the thing is.
  //
  // Confidence is NOT on the card, deliberately: the verdict badge next to
  // these already answers "was this checked" with a concrete word, and a
  // third pill of the same shape saying "Medium" would be read as a fourth
  // opinion rather than the axis it is. It is on the detail page, with its
  // sentences, where there is room to say which is which.
  // Not under a heading that says it, and never "Investigate" (Eren, 25 Dec:
  // "no need for 'Investigate' pill label").
  const tier = grouped || finding.scoring?.priority_tier === 'investigate' ? null : priorityChip(finding.scoring);
  const band = severityChip(finding.scoring, {
    inherited: finding.kind === 'recommendation',
    // For an insight only, as on its page: a recommendation's band is
    // inherited from the most severe insight it cites, and the area on it is
    // resolved from whichever citation loaded first — naming it would
    // attribute a weight to an area it may not have been applied in.
    analysisArea: finding.kind === 'insight' ? finding.analysisArea : undefined,
  });
  const lead = tier ? toneStyle(tier.tone) : null;
  const impact = impactSummary(finding.expectedImpact);

  return (
    <SurfaceCard
      href={href}
      padding={0}
      testId={`b-finding-${finding.id}`}
      style={
        current
          ? {
              borderColor: 'var(--dbx-accent)',
              background: 'var(--dbx-accent-soft)',
              boxShadow: 'var(--dbx-shadow-raised)',
            }
          : undefined
      }
    >
      <div style={{ display: 'flex', height: '100%' }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '14px 16px',
            minWidth: 0,
            flex: 1,
          }}
        >
          {(bot || finding.observedAt) && (
            <div
              data-testid="b-tile-head"
              style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12, lineHeight: '16px' }}
            >
              {bot && (
                <>
                  <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} team size={20} still />
                  <span
                    data-testid="b-fbot"
                    style={{ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500, color: 'var(--dbx-text-secondary)' }}
                  >
                    {bot.name}
                  </span>
                </>
              )}
              {finding.observedAt && (
                <span style={{ marginLeft: 'auto', flex: 'none', color: 'var(--dbx-text-tertiary)', whiteSpace: 'nowrap' }}>
                  <When at={finding.observedAt} />
                </span>
              )}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
            {showKind && <KindPill kind={finding.kind} />}
            {/* The sentence rides as the native tooltip rather than in a
                panel of this view's own: the whole card is a link, and a
                focusable trigger inside an anchor is invalid markup that
                swallows the tap a reader meant for the card. The detail page
                has no such constraint and carries the sentences in full. */}
            {tier && lead && (
              <TagPill
                color={lead.foreground}
                background={lead.background}
                title={tier.lines.join(' ')}
              >
                {tier.value}
              </TagPill>
            )}
            {/* The model's own word, while nothing has derived a band — an
                earlier engine version scored confidence alone, and such a
                document still has the word and nothing else to say how big
                it is. */}
            {band ? (
              <TagPill title={band.lines.join(' ')}>{`Severity ${band.value}`}</TagPill>
            ) : (
              <TagPill
                color={style.foreground}
                background={style.background}
                title={legacyNote(finding.kind)}
              >
                {`${style.label} ${LEGACY_MARK}`}
              </TagPill>
            )}
            <VerdictBadge validation={finding.validation} compact />
          </div>

          <h3
            style={{
              margin: 0,
              fontSize: 14.5,
              fontWeight: 700,
              lineHeight: 1.35,
              letterSpacing: '-0.2px',
              color: 'var(--dbx-text-primary)',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {unread && !current && (
              <span
                title="You have not read this yet"
                aria-label="Unread"
                style={{
                  display: 'inline-block',
                  width: 7,
                  height: 7,
                  margin: '0 8px 2px 0',
                  borderRadius: '50%',
                  background: 'var(--dbx-accent)',
                  verticalAlign: 'middle',
                }}
              />
            )}
            <Highlighted text={displayHeadline(finding)} terms={highlight} />
          </h3>

          {finding.description && (
            <p
              style={{
                margin: 0,
                fontSize: 13,
                lineHeight: 1.5,
                color: 'var(--dbx-text-secondary)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              <Highlighted text={finding.description} terms={highlight} />
            </p>
          )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              flexWrap: 'wrap',
              marginTop: 'auto',
              paddingTop: 2,
            }}
          >
            {/* The topic, unless the bot's name already says it. */}
            {finding.analysisArea && toLabel(finding.analysisArea).toLowerCase() !== bot?.name.toLowerCase() && (
              <TagPill>{toLabel(finding.analysisArea)}</TagPill>
            )}
            {impact && (
              <TagPill color="var(--dbx-positive)" background="var(--dbx-positive-surface)">
                {impact}
              </TagPill>
            )}
          </div>
        </div>
      </div>
    </SurfaceCard>
  );
}
