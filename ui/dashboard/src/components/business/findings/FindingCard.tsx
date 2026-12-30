'use client';

// One insight or recommendation, as a row of the findings table (#519; the
// business UI redesign, Can, 21 Dec 2026; a table like the full view's, Can,
// 24 Dec): the finding's own title, whole, as the link, with a faint Preview
// icon beside it, then a few columns of pills — severity and confidence
// for an insight, the expected impact and confidence for a recommendation —
// and when it was found. One row for every list — Findings, the project
// overview's picks, search results and saved lists — so they read the same
// everywhere. Findings, search and saved lists show it in their List view;
// their Cards view, the default, is FindingTile (Can, 25 Dec). Under a column header ([headed]) a pill says only its value;
// elsewhere it names its axis too, since "High" alone is a riddle. On a phone
// the cells stack.
//
// The title and the text are the finding's own, as the playbook wrote them:
// the business view changes how a finding is shown, never what it says.
//
// In a grouped list the group heading already says the priority and what the
// evidence check found, so the row leaves them out ([grouped]); a row on its
// own carries them.
//
// An unread finding carries a dot, as it does in the full view: the read mark
// is one of the two writes the business view keeps, because it is the reader's
// own shelf and not a change to the project.

import { useState } from 'react';
import Link from 'next/link';
import { IconChevronRight, IconEye, IconEyeOff } from '@tabler/icons-react';
import Markdown from '@/components/common/Markdown';
import {
  displayHeadline,
  evidenceWord,
  findingBody,
  impactSummary,
  type BusinessFinding,
  type FindingKind,
} from '@/lib/business/finding';
import { priorityStyle, severityStyle, toneStyle } from '@/components/business/findings/severity';
import {
  LEGACY_MARK,
  confidenceChip,
  legacyNote,
  priorityChip,
  severityChip,
  type AxisChip,
} from '@/lib/business/scoring';
import { MetaLine, TagPill, When } from '@/components/business/kit';
import type { FindingBot } from '@/components/business/findings/findingBots';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { KindPill } from '@/components/business/home/FeedParts';
import { Highlighted } from '@/components/business/findings/Highlight';

/**
 * The start of a finding's own text, for Preview: its first paragraph, as
 * written, without the section heading above it.
 */
export function previewOf(finding: BusinessFinding): string {
  return findingBody(finding)
    .split(/\n\s*\n/)
    .map((block) =>
      block
        .split('\n')
        .filter((line) => !/^\s*#{1,6}\s/.test(line))
        .join('\n')
        .trim(),
    )
    .filter((block) => block && !block.startsWith('|'))
    .slice(0, 1)
    .join('\n\n');
}

/**
 * The findings table's column header, at the top of a panel of rows of one
 * kind, or of both (`mixed`: search results).
 */
export function FindingsTableHead({ kind }: { kind: FindingKind | 'mixed' }) {
  // The last, empty column is the chevron's.
  const cols =
    kind === 'insight'
      ? ['Insight', 'Severity', 'Confidence', 'Found', '']
      : kind === 'recommendation'
        ? ['Recommendation', 'Expected impact', 'Confidence', 'Found', '']
        : ['Finding', 'Severity / Expected impact', 'Confidence', 'Found', ''];
  return (
    <div className="dbx-b-ftable dbx-b-fhead" data-kind={kind} data-testid="b-findings-head" aria-hidden>
      {cols.map((c, i) => (
        <span key={i}>{c}</span>
      ))}
    </div>
  );
}

/**
 * A graded axis as a pill, in its tone. Under a column header ([headed]) it
 * shows only the value, and keeps the axis for a screen reader and for a
 * phone, where the header is not shown.
 */
export function AxisPill({
  chip,
  headed,
  testId,
  bare = false,
}: {
  chip: AxisChip;
  headed: boolean;
  testId: string;
  /** A value that names itself ("Act now"): shown alone, without its axis. */
  bare?: boolean;
}) {
  const tone = toneStyle(chip.tone);
  return (
    <span data-testid={testId}>
      <TagPill color={tone.foreground} background={tone.background} title={chip.lines.join(' ')}>
        {bare ? (
          // "Act now" and "Investigate" say what they are; "High" does not.
          ['High', 'Low', 'Unknown'].includes(chip.value) ? `${chip.value} ${chip.axis.toLowerCase()}` : chip.value
        ) : headed ? (
          <span>
            <span className="dbx-b-faxis">{`${chip.axis}: `}</span>
            {chip.value}
          </span>
        ) : (
          `${chip.axis} ${chip.value.toLowerCase()}`
        )}
      </TagPill>
    </span>
  );
}

export default function FindingCard({
  finding,
  href,
  unread,
  compact = false,
  current = false,
  grouped = false,
  headed = false,
  mixed = false,
  showKind = false,
  highlight,
  bot,
}: {
  finding: BusinessFinding;
  href: string;
  /**
   * Whether the reader has opened it: an unread row carries the blue dot. The
   * title is bold either way (Eren, 25 Dec); a list that does not know leaves
   * it undefined and shows no dot.
   */
  unread?: boolean;
  /** No Preview: the project overview's short lists. */
  compact?: boolean;
  /**
   * The finding the reader was last in. Its row is shaded on the way back so
   * they do not have to find their place again in a list of fifty.
   */
  current?: boolean;
  /** Under a group heading that already says its priority and evidence. */
  grouped?: boolean;
  /** Under a column header ([FindingsTableHead]): a pill says its value only. */
  headed?: boolean;
  /** In a table of both kinds (search results): the columns line up across them. */
  mixed?: boolean;
  /** Says Insight or Recommendation above the title: where the two are mixed. */
  showKind?: boolean;
  /** A search's words, marked in the title. */
  highlight?: string[];
  /** The Team Bot it is from: its face and name above the title (Eren, 25 Dec). */
  bot?: FindingBot;
}) {
  const [open, setOpen] = useState(false);
  // The row just come back from was read, whether or not the read marks
  // have caught up yet.
  const read = unread === false || current;
  const insight = finding.kind === 'insight';
  const style = insight ? severityStyle(finding.severity) : priorityStyle(finding.priority);
  const scored = priorityChip(finding.scoring);
  // Never "Investigate" (Eren, 25 Dec); a grouped row says no priority at all.
  const tier = finding.scoring?.priority_tier === 'investigate' ? null : scored;
  // For an insight only, as on its page: a recommendation's band is
  // inherited from the most severe insight it cites, and stays on its page.
  const band = insight ? severityChip(finding.scoring, { inherited: false, analysisArea: finding.analysisArea }) : null;
  const confidence = confidenceChip(finding.scoring);
  const evidence = evidenceWord(finding);
  // The model's own word, where nothing derived one: a severity on an
  // insight, a priority on a recommendation. Marked, because it is not on
  // the engine's scale.
  const legacy = (
    <span data-testid="b-fcell-legacy">
      <TagPill color={style.foreground} background={style.background} title={legacyNote(finding.kind)}>
        {`${style.label} ${LEGACY_MARK}`}
      </TagPill>
    </span>
  );

  // Under the title, on a row on its own: its priority and what the evidence
  // check found (Can, 24 Dec: no topic in a list). A recommendation's priority from before
  // the scorer stays even in a group, whose heading says only "Not ranked";
  // a row that carries none (a search result) says nothing rather than
  // "Recommendation".
  const under = [
    !grouped && tier ? <AxisPill chip={tier} headed={false} testId="b-fcell-priority" /> : null,
    !scored && !insight && finding.priority != null ? legacy : null,
    !grouped && evidence !== 'Not checked' ? evidence : null,
  ];

  const preview = compact ? '' : previewOf(finding);
  const impact = insight ? null : impactSummary(finding.expectedImpact);

  return (
    <div
      data-testid={`b-finding-${finding.id}`}
      data-current={current || undefined}
      data-kind={finding.kind}
      data-layout={mixed ? 'mixed' : undefined}
      // A row of a panel of rows (the portal's table row): the panel draws
      // the hairline between rows.
      className="dbx-b-frow dbx-b-ftable"
      style={{ background: current ? 'var(--dbx-surface-hover)' : undefined }}
    >
      {/* The cell's own line height too: the title is inline, so the
          cell's (in the same size) sets the spacing of its lines. */}
      <div className="dbx-b-fcell-title" style={{ minWidth: 0, fontSize: 14, lineHeight: '19px' }}>
        {(bot || showKind) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, marginBottom: 4, fontSize: 12, lineHeight: '16px', fontWeight: 500, color: 'var(--dbx-text-secondary)' }}>
            {bot && (
              <span data-testid="b-fbot" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} team size={18} still />
                <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{bot.name}</span>
              </span>
            )}
            {showKind && <KindPill kind={finding.kind} />}
          </div>
        )}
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
        <Link
          href={href}
          className="dbx-b-quiet dbx-b-ftitle"
          data-read={read || undefined}
          style={{
            fontSize: 14,
            fontWeight: 600,
            lineHeight: '19px',
            color: 'var(--dbx-text-primary)',
            textDecoration: 'none',
          }}
        >
          <Highlighted text={displayHeadline(finding)} terms={highlight} />
        </Link>
        {preview && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? 'Hide preview' : 'Preview'}
            title={open ? 'Hide preview' : 'Preview'}
            data-testid="b-finding-preview"
            onClick={() => setOpen((v) => !v)}
            className="dbx-b-fpreview-btn"
          >
            {open ? <IconEyeOff size={15} /> : <IconEye size={15} />}
          </button>
        )}
        {under.some(Boolean) && (
          <div style={{ marginTop: 4 }}>
            <MetaLine parts={under} style={{ fontSize: 12, lineHeight: '16px' }} />
          </div>
        )}
      </div>
      <div className="dbx-b-fcell" data-col="second">
        {insight ? (
          band ? <AxisPill chip={band} headed={headed} testId="b-fcell-severity" /> : legacy
        ) : (
          <span data-testid="b-fcell-impact" style={{ fontSize: 13, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
            {impact ? (
              <>
                {!headed && <span style={{ color: 'var(--dbx-text-tertiary)' }}>Expected impact: </span>}
                {impact}
              </>
            ) : (
              headed && '—'
            )}
          </span>
        )}
      </div>
      <div className="dbx-b-fcell">
        {confidence && <AxisPill chip={confidence} headed={headed} testId="b-fcell-confidence" />}
      </div>
      <div className="dbx-b-fcell dbx-b-fcell-found">
        <span style={{ fontSize: 12, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
          {finding.observedAt ? <When at={finding.observedAt} /> : ''}
        </span>
      </div>
      <Link href={href} aria-hidden tabIndex={-1} className="dbx-b-fchev" style={{ display: 'inline-flex', color: 'var(--dbx-text-tertiary)' }}>
        <IconChevronRight size={19} />
      </Link>
      {open && (
        <div
          data-testid="b-finding-preview-text"
          className="dbx-b-fpreview"
          style={{ fontSize: 14, lineHeight: '22px', color: 'var(--dbx-text-secondary)', maxWidth: '74ch' }}
        >
          {preview && <Markdown className="dbx-b-embed">{preview}</Markdown>}
        </div>
      )}
    </div>
  );
}
