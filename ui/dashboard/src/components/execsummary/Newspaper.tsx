'use client';

/**
 * Newspaper renders one page of an ExecutiveSummary as a
 * newspaper-style layout — lead front page, themed section page, or
 * action plan. The page navigator at the top lets the reader switch
 * pages without losing context. A sources footer at the bottom lists
 * every citation that appeared on the visible page.
 *
 * The visual system uses the dashboard's existing CSS custom
 * properties (--db-text-primary, --db-blue-text, --db-border-default,
 * …) so the newspaper inherits the platform's colour palette while
 * keeping its own editorial typography. The print stylesheet
 * (newspaper.css) is loaded once at page mount so ⌘P produces a
 * clean PDF.
 */

import React, { useMemo } from 'react';
import Link from 'next/link';
import type {
  ActionItem,
  ActionSection,
  ActionTimeframe,
  AboutSection,
  BarItem,
  BigStat,
  Card,
  CardItem,
  ExecutiveSummary,
  IssueMeta,
  LeadSection,
  Paragraph,
  Sidebar,
  Stat,
  Story,
  SubStory,
  ThemedSection,
} from '@/lib/exec-summary-api';
import {
  CitationNumberer,
  recordCitations,
  renderCitationNumbers,
  renderProse,
  sourceHref,
  type NumberedCitation,
  type SourceLookup,
} from './citations';

/**
 * pageId identifies which page is currently visible. "lead" and
 * "action" are fixed; themed sections use their slug.
 */
export type PageId = 'lead' | 'action' | 'about' | string;

export const LEAD_PAGE: PageId = 'lead';
export const ACTION_PAGE: PageId = 'action';
export const ABOUT_PAGE: PageId = 'about';

export interface NewspaperProps {
  projectId: string;
  discoveryId: string;
  summary: ExecutiveSummary;
  lookup: SourceLookup;
  /** Currently visible page. Defaults to 'lead' when undefined. */
  page?: PageId;
  /** Called when the reader picks a different page from the nav. */
  onPageChange?: (page: PageId) => void;
}

/** navItem describes one entry in the top-of-page navigator. */
interface NavItem {
  id: PageId;
  label: string;
}

export default function Newspaper({
  projectId,
  discoveryId,
  summary,
  lookup,
  page = LEAD_PAGE,
  onPageChange,
}: NewspaperProps): React.JSX.Element {
  const nav = useMemo<NavItem[]>(() => buildNav(summary), [summary]);
  const currentPage = nav.find((n) => n.id === page) ? page : LEAD_PAGE;

  return (
    <div data-newspaper data-newspaper-page={currentPage} style={containerStyle}>
      <Masthead issue={summary.issue} />
      <Nav nav={nav} currentPage={currentPage} onPageChange={onPageChange} />
      {currentPage === LEAD_PAGE && (
        <LeadPage projectId={projectId} discoveryId={discoveryId} lead={summary.lead} lookup={lookup} />
      )}
      {currentPage === ACTION_PAGE && (
        <ActionPage projectId={projectId} discoveryId={discoveryId} action={summary.action} lookup={lookup} />
      )}
      {currentPage === ABOUT_PAGE && (
        <AboutPage projectId={projectId} discoveryId={discoveryId} about={summary.about} lookup={lookup} />
      )}
      {summary.sections?.map(
        (sec) =>
          currentPage === sec.slug && (
            <SectionPage
              key={sec.slug}
              projectId={projectId}
              discoveryId={discoveryId}
              section={sec}
              lookup={lookup}
            />
          ),
      )}
      <Colophon issue={summary.issue} page={currentPage} nav={nav} />
    </div>
  );
}

// ===================== nav =====================

function buildNav(summary: ExecutiveSummary): NavItem[] {
  const items: NavItem[] = [{ id: LEAD_PAGE, label: 'Headline' }];
  for (const sec of summary.sections ?? []) {
    items.push({ id: sec.slug, label: sec.nav_title || sec.slug });
  }
  items.push({ id: ACTION_PAGE, label: 'Action' });
  items.push({ id: ABOUT_PAGE, label: 'About' });
  return items;
}

function navNumber(index: number): string {
  return index.toString().padStart(2, '0');
}

function Nav({
  nav,
  currentPage,
  onPageChange,
}: {
  nav: NavItem[];
  currentPage: PageId;
  onPageChange?: (page: PageId) => void;
}) {
  return (
    <nav data-testid="exec-summary-nav" style={navStyle}>
      {nav.map((item, idx) => {
        const active = item.id === currentPage;
        const inner = (
          <>
            <span
              style={{
                // Held back against whatever it sits on. `--db-text-tertiary`
                // is a grey chosen against the PAGE, and the active pill is
                // the page's ink — which, where these names are mapped onto a
                // dark palette, is near-white.
                color: active ? 'var(--db-bg-white)' : 'var(--db-text-tertiary)',
                opacity: active ? 0.7 : 1,
                marginRight: 6,
                fontWeight: 500,
              }}
            >
              {navNumber(idx + 1)}
            </span>
            {item.label}
          </>
        );
        const sharedStyle: React.CSSProperties = {
          fontSize: 13,
          fontWeight: 600,
          textDecoration: 'none',
          padding: '8px 14px',
          borderRadius: 8,
          letterSpacing: -0.1,
          transition: 'background 0.15s ease, color 0.15s ease',
          // The paper colour on the page's own ink — a pair, which a
          // literal `white` only happens to be. In the dashboard the two
          // resolve to exactly that; where these names are mapped onto a
          // dark palette (the business view's embed) a literal would be
          // near-white lettering on a near-white pill.
          color: active ? 'var(--db-bg-white)' : 'var(--db-text-secondary)',
          background: active ? 'var(--db-text-primary)' : 'transparent',
          cursor: 'pointer',
        };
        if (onPageChange) {
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onPageChange(item.id)}
              style={{ ...sharedStyle, border: 'none', fontFamily: 'inherit' }}
              aria-current={active ? 'page' : undefined}
            >
              {inner}
            </button>
          );
        }
        return (
          <span key={item.id} style={sharedStyle}>
            {inner}
          </span>
        );
      })}
    </nav>
  );
}

// ===================== masthead / colophon =====================

function Masthead({ issue }: { issue: IssueMeta }) {
  return (
    <header style={mastheadStyle}>
      <span style={{ fontWeight: 700, fontSize: 15, letterSpacing: -0.3 }}>
        DecisionBox
        <span style={{ color: 'var(--db-text-tertiary)', fontWeight: 400, margin: '0 6px' }}>/</span>
        <span style={{ color: 'var(--db-text-primary)', fontWeight: 700 }}>{issue.title}</span>
      </span>
      <div style={{ fontSize: 13, color: 'var(--db-text-secondary)', display: 'flex', alignItems: 'center', gap: 16 }}>
        <span style={pillStyle}>{issue.issue_label}</span>
        <span>{issue.date_label}</span>
      </div>
    </header>
  );
}

function Colophon({ issue, page, nav }: { issue: IssueMeta; page: PageId; nav: NavItem[] }) {
  const here = nav.find((n) => n.id === page);
  const idx = nav.findIndex((n) => n.id === page);
  return (
    <footer style={colophonStyle}>
      <span>
        DecisionBox · {issue.title} · {issue.issue_label}
      </span>
      <span>
        Page {idx >= 0 ? navNumber(idx + 1) : '01'} · {here?.label ?? ''}
      </span>
    </footer>
  );
}

// ===================== lead page =====================

function LeadPage({
  projectId,
  discoveryId,
  lead,
  lookup,
}: {
  projectId: string;
  discoveryId: string;
  lead: LeadSection;
  lookup: SourceLookup;
}) {
  // One numberer per page. renderProse/renderCitationNumbers call
  // numberer.record() inline at render time, which walks the
  // document in DOM order — first kicker/headline/deck, then the
  // article, then sidebars/stats/stories. The footer reads
  // numberer.list() at the end and gets every citation in
  // first-seen order without a separate pre-walk pass.
  const numberer = new CitationNumberer(lookup);

  return (
    <>
      {lead.kicker && (
        <p style={kickerStyle(false)}>
          {renderProse(lead.kicker, numberer, projectId, discoveryId)}
        </p>
      )}
      <h1 style={headlineStyle}>
        {renderHeadlineWithAccent(lead.headline, lead.headline_accent, numberer, projectId, discoveryId)}
      </h1>
      {lead.deck && (
        <p style={deckStyle}>{renderProse(lead.deck, numberer, projectId, discoveryId)}</p>
      )}

      <div style={leadGridStyle}>
        <article>
          {lead.article?.map((p, i) => (
            <RenderParagraph
              key={i}
              paragraph={p}
              numberer={numberer}
              projectId={projectId}
              discoveryId={discoveryId}
            />
          ))}
          {lead.pull_quote && (
            <blockquote style={pullStyle}>
              {renderProse(lead.pull_quote, numberer, projectId, discoveryId)}
            </blockquote>
          )}
        </article>
        <RenderSidebar
          sidebar={lead.sidebar}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      </div>

      {lead.stat_row && lead.stat_row.length > 0 && (
        <RenderStatRow
          stats={lead.stat_row}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      )}

      {lead.stories && lead.stories.length > 0 && (
        <section style={sectionStyle}>
          <h2 style={sectionTitleStyle}>The three sub-stories</h2>
          <div style={threeUpStyle}>
            {lead.stories.map((story, i) => (
              <RenderStory
                key={i}
                story={story}
                numberer={numberer}
                projectId={projectId}
                discoveryId={discoveryId}
              />
            ))}
          </div>
        </section>
      )}

      <SourcesFooter
        numbered={numberer.list()}
        projectId={projectId}
        discoveryId={discoveryId}
      />
    </>
  );
}

// ===================== section page =====================

function SectionPage({
  projectId,
  discoveryId,
  section,
  lookup,
}: {
  projectId: string;
  discoveryId: string;
  section: ThemedSection;
  lookup: SourceLookup;
}) {
  const numberer = new CitationNumberer(lookup);

  return (
    <>
      {section.kicker && (
        <p style={kickerStyle(false)}>
          {renderProse(section.kicker, numberer, projectId, discoveryId)}
        </p>
      )}
      <h1 style={headlineStyle}>
        {renderProse(section.headline, numberer, projectId, discoveryId)}
      </h1>
      {section.deck && (
        <p style={deckStyle}>{renderProse(section.deck, numberer, projectId, discoveryId)}</p>
      )}

      <div style={leadGridStyle}>
        <article>
          {section.article?.map((p, i) => (
            <RenderParagraph
              key={i}
              paragraph={p}
              numberer={numberer}
              projectId={projectId}
              discoveryId={discoveryId}
            />
          ))}
          {section.pull_quote && (
            <blockquote style={pullStyle}>
              {renderProse(section.pull_quote, numberer, projectId, discoveryId)}
            </blockquote>
          )}
        </article>
        <RenderSidebar
          sidebar={section.sidebar}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      </div>

      {section.stat_row && section.stat_row.length > 0 && (
        <RenderStatRow
          stats={section.stat_row}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      )}

      {section.sub_stories && section.sub_stories.length > 0 && (
        <section style={sectionStyle}>
          <div style={twoUpStyle}>
            {section.sub_stories.map((sub, i) => (
              <RenderSubStory
                key={i}
                sub={sub}
                numberer={numberer}
                projectId={projectId}
                discoveryId={discoveryId}
              />
            ))}
          </div>
        </section>
      )}

      <SourcesFooter
        numbered={numberer.list()}
        projectId={projectId}
        discoveryId={discoveryId}
      />
    </>
  );
}

// ===================== action page =====================

function ActionPage({
  projectId,
  discoveryId,
  action,
  lookup,
}: {
  projectId: string;
  discoveryId: string;
  action: ActionSection;
  lookup: SourceLookup;
}) {
  const numberer = new CitationNumberer(lookup);

  return (
    <>
      <h1 style={headlineStyle}>
        {renderProse(action.headline, numberer, projectId, discoveryId)}
      </h1>
      {action.deck && (
        <p style={deckStyle}>{renderProse(action.deck, numberer, projectId, discoveryId)}</p>
      )}

      {action.timeframes?.map((tf, i) => (
        <RenderActionTimeframe
          key={i}
          tf={tf}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      ))}

      <SourcesFooter
        numbered={numberer.list()}
        projectId={projectId}
        discoveryId={discoveryId}
      />
    </>
  );
}

// ===================== about page =====================

function AboutPage({
  projectId,
  discoveryId,
  about,
  lookup,
}: {
  projectId: string;
  discoveryId: string;
  about: AboutSection;
  lookup: SourceLookup;
}) {
  const numberer = new CitationNumberer(lookup);
  return (
    <>
      {about.headline && (
        <h1 style={headlineStyle}>
          {renderProse(about.headline, numberer, projectId, discoveryId)}
        </h1>
      )}
      {about.deck && (
        <p style={deckStyle}>{renderProse(about.deck, numberer, projectId, discoveryId)}</p>
      )}
      <article>
        {about.body?.map((p, i) => (
          <RenderParagraph
            key={i}
            paragraph={p}
            numberer={numberer}
            projectId={projectId}
            discoveryId={discoveryId}
          />
        ))}
        {about.pull_quote && (
          <blockquote style={{ ...pullStyle, textAlign: 'center', borderLeft: 'none' }}>
            {renderProse(about.pull_quote, numberer, projectId, discoveryId)}
          </blockquote>
        )}
      </article>
      <SourcesFooter
        numbered={numberer.list()}
        projectId={projectId}
        discoveryId={discoveryId}
      />
    </>
  );
}

// ===================== sub-components =====================

function RenderParagraph({
  paragraph,
  numberer,
  projectId,
  discoveryId,
}: {
  paragraph: Paragraph;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  const nodes = renderProse(paragraph.text, numberer, projectId, discoveryId);
  return (
    <p style={paragraph.lede ? articleParagraphLedeStyle : articleParagraphStyle}>{nodes}</p>
  );
}

function RenderSidebar({
  sidebar,
  numberer,
  projectId,
  discoveryId,
}: {
  sidebar: Sidebar;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  if (!sidebar.critical_card && !sidebar.brand_card) return null;
  return (
    <aside>
      {sidebar.critical_card && (
        <RenderCard card={sidebar.critical_card} variant="critical" numberer={numberer} projectId={projectId} discoveryId={discoveryId} />
      )}
      {sidebar.brand_card && (
        <RenderCard card={sidebar.brand_card} variant="brand" numberer={numberer} projectId={projectId} discoveryId={discoveryId} />
      )}
    </aside>
  );
}

function RenderCard({
  card,
  variant,
  numberer,
  projectId,
  discoveryId,
}: {
  card: Card;
  variant: 'critical' | 'brand';
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  const style = variant === 'critical' ? cardCriticalStyle : cardBrandStyle;
  return (
    <div style={style}>
      {card.eyebrow && <p style={cardEyebrowStyle(variant)}>{card.eyebrow}</p>}
      {card.items && card.items.length > 0 && (
        <ul style={cardListStyle}>
          {card.items.map((item, i) => (
            <RenderCardItem
              key={i}
              item={item}
              numberer={numberer}
              projectId={projectId}
              discoveryId={discoveryId}
              variant={variant}
            />
          ))}
        </ul>
      )}
      {card.big_stats && card.big_stats.length > 0 && (
        <div>
          {card.big_stats.map((bs, i) => (
            <RenderBigStat
              key={i}
              bigStat={bs}
              numberer={numberer}
              projectId={projectId}
              discoveryId={discoveryId}
              variant={variant}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function RenderCardItem({
  item,
  numberer,
  projectId,
  discoveryId,
  variant,
}: {
  item: CardItem;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
  variant: 'critical' | 'brand';
}) {
  const boldNodes = renderProse(item.bold, numberer, projectId, discoveryId);
  const subNodes = item.sub ? renderProse(item.sub, numberer, projectId, discoveryId) : null;
  const citationNodes = renderCitationNumbers(numberer, item.citations, projectId, discoveryId, 'carditem');
  return (
    <li style={cardListItemStyle(variant)}>
      <b style={{ fontWeight: 700 }}>{boldNodes}</b>
      {subNodes && (
        <span style={{ color: 'var(--db-text-secondary)', fontSize: 13, display: 'block', marginTop: 2 }}>{subNodes}</span>
      )}
      {citationNodes && (
        <span style={{ marginLeft: 4 }}>{citationNodes}</span>
      )}
    </li>
  );
}

function RenderBigStat({
  bigStat,
  numberer,
  projectId,
  discoveryId,
  variant,
}: {
  bigStat: BigStat;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
  variant: 'critical' | 'brand';
}) {
  const citationNodes = renderCitationNumbers(numberer, bigStat.citations, projectId, discoveryId, 'bigstat');
  return (
    <div style={cardStatStyle(variant)}>
      <span style={cardBignumStyle(variant)}>{bigStat.value}</span>
      {bigStat.sub && (
        <span style={cardSubnumStyle}>{renderProse(bigStat.sub, numberer, projectId, discoveryId)}</span>
      )}
      {citationNodes && (
        <span style={{ marginLeft: 4 }}>{citationNodes}</span>
      )}
    </div>
  );
}

function RenderStatRow({
  stats,
  numberer,
  projectId,
  discoveryId,
}: {
  stats: Stat[];
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  return (
    <div style={statRowStyle}>
      {stats.map((s, i) => {
        const citationNodes = renderCitationNumbers(numberer, s.citations, projectId, discoveryId, `stat-${i}`);
        return (
          <div key={i} style={statCellStyle(i, stats.length)}>
            <div style={statNumStyle(s.severity)}>{s.value}</div>
            <div style={statLabelStyle}>
              {renderProse(s.label, numberer, projectId, discoveryId)}
              {citationNodes && (
                <span style={{ marginLeft: 4 }}>{citationNodes}</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RenderStory({
  story,
  numberer,
  projectId,
  discoveryId,
}: {
  story: Story;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  recordCitations(numberer, story.citations);
  return (
    <article style={storyStyle}>
      {story.kicker && <p style={storyKickerStyle}>{story.kicker}</p>}
      <h3 style={storyHeadlineStyle}>{renderProse(story.headline, numberer, projectId, discoveryId)}</h3>
      {story.deck && <p style={storyDeckStyle}>{renderProse(story.deck, numberer, projectId, discoveryId)}</p>}
      {story.body?.map((p, i) => (
        <RenderParagraph
          key={i}
          paragraph={p}
          numberer={numberer}
          projectId={projectId}
          discoveryId={discoveryId}
        />
      ))}
      {story.ref_label && story.ref_slug && (
        <p style={storyRefStyle}>
          Continued: <a href={`?page=${encodeURIComponent(story.ref_slug)}`} style={{ color: 'var(--db-text-link)', fontWeight: 600 }}>{story.ref_label}</a>
        </p>
      )}
    </article>
  );
}

function RenderSubStory({
  sub,
  numberer,
  projectId,
  discoveryId,
}: {
  sub: SubStory;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  recordCitations(numberer, sub.citations);
  return (
    <article style={storyStyle}>
      {sub.kicker && <p style={storyKickerStyle}>{sub.kicker}</p>}
      <h3 style={storyHeadlineStyle}>{renderProse(sub.headline, numberer, projectId, discoveryId)}</h3>
      {sub.body?.map((p, i) => (
        <RenderParagraph key={i} paragraph={p} numberer={numberer} projectId={projectId} discoveryId={discoveryId} />
      ))}
      {sub.bar_list && sub.bar_list.length > 0 && (
        <ul style={barListStyle}>
          {sub.bar_list.map((b, i) => (
            <RenderBar key={i} bar={b} numberer={numberer} projectId={projectId} discoveryId={discoveryId} />
          ))}
        </ul>
      )}
    </article>
  );
}

function RenderBar({
  bar,
  numberer,
  projectId,
  discoveryId,
}: {
  bar: BarItem;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  const citationNodes = renderCitationNumbers(numberer, bar.citations, projectId, discoveryId, 'bar');
  const fillColor = barColor(bar.severity);
  // Clamp 0..100 so a misconfigured value can't stretch the bar past
  // its track.
  const width = Math.max(0, Math.min(100, bar.bar_percent));
  return (
    <li style={barItemStyle}>
      <span style={{ color: 'var(--db-text-primary)', fontWeight: 500 }}>
        {renderProse(bar.label, numberer, projectId, discoveryId)}
      </span>
      <span
        style={{
          fontVariantNumeric: 'tabular-nums',
          fontWeight: 700,
          fontSize: 13,
          color: 'var(--db-text-secondary)',
          letterSpacing: -0.1,
        }}
      >
        {bar.value}
        {citationNodes && (
          <span style={{ marginLeft: 4 }}>{citationNodes}</span>
        )}
      </span>
      <span style={barTrackStyle}>
        <span style={{ ...barFillStyle, width: `${width}%`, background: fillColor }} />
      </span>
    </li>
  );
}

function RenderActionTimeframe({
  tf,
  numberer,
  projectId,
  discoveryId,
}: {
  tf: ActionTimeframe;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  return (
    <div style={timeframeCardStyle}>
      <p style={timeframeKickerStyle}>{tf.label}</p>
      <h2 style={timeframeTitleStyle}>{tf.label}</h2>
      {tf.subtitle && <p style={timeframeSubStyle}>{tf.subtitle}</p>}
      <ul style={checklistStyle}>
        {tf.items?.map((item, i) => (
          <RenderActionItem
            key={i}
            item={item}
            numberer={numberer}
            projectId={projectId}
            discoveryId={discoveryId}
          />
        ))}
      </ul>
    </div>
  );
}

function RenderActionItem({
  item,
  numberer,
  projectId,
  discoveryId,
}: {
  item: ActionItem;
  numberer: CitationNumberer;
  projectId: string;
  discoveryId: string;
}) {
  const citationNodes = renderCitationNumbers(numberer, item.citations, projectId, discoveryId, 'action');
  return (
    <li style={checklistItemStyle}>
      <span style={checklistBoxStyle} aria-hidden />
      <span>
        <b style={{ fontWeight: 700 }}>{renderProse(item.title, numberer, projectId, discoveryId)}</b>
        {item.body && (
          <span style={{ display: 'block', marginTop: 4, color: 'var(--db-text-secondary)' }}>
            {renderProse(item.body, numberer, projectId, discoveryId)}
          </span>
        )}
        {citationNodes && (
          <span style={{ marginLeft: 6 }}>{citationNodes}</span>
        )}
      </span>
    </li>
  );
}

// ===================== sources footer =====================

function SourcesFooter({
  numbered,
  projectId,
  discoveryId,
}: {
  numbered: NumberedCitation[];
  projectId: string;
  discoveryId: string;
}) {
  if (numbered.length === 0) return null;
  return (
    <div style={sourcesFooterStyle} data-testid="exec-summary-sources-footer">
      <h4 style={sourcesHeaderStyle}>Sources</h4>
      <ol style={sourcesListStyle}>
        {numbered.map(({ number, citation, source }) => (
          <li key={`${citation.type}::${citation.id}`} style={sourcesItemStyle}>
            <span style={sourcesNumberStyle}>[{number}]</span>
            <Link
              href={sourceHref(projectId, discoveryId, citation)}
              style={{ color: 'var(--db-text-link)', textDecoration: 'none', fontWeight: 500 }}
            >
              {source ? source.name : `${citation.type === 'insight' ? 'Insight' : 'Recommendation'} ${citation.id}`}
            </Link>
            {source?.severity && (
              <span style={severityChipStyle(source.severity)}>{source.severity}</span>
            )}
            {!source && (
              <span style={staleChipStyle}>unknown</span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

// ===================== utilities =====================

// renderHeadlineWithAccent renders the lead headline with citation
// tokens turned into linked badges (via renderProse) AND the
// accent fragment coloured in brand blue. Headlines emitted by the
// generator often carry both an inline `{{I:id}}` citation and an
// accent fragment naming the impact figure; ignoring either was
// the prior bug (raw "{{I:id}}" text leaked into the page or the
// accent was lost when the headline had any token).
//
// Strategy: run renderProse first to expand citations into React
// nodes, then post-process the resulting string segments to wrap
// the accent fragment in a coloured span. If the accent fragment
// spans across a citation (rare — the model usually puts the
// number at the start or end), the search misses it and the
// headline still renders correctly, just without the accent
// colour. That degradation is acceptable; the headline reads
// fine without colour.
function renderHeadlineWithAccent(
  headline: string,
  accent: string | undefined,
  numberer: CitationNumberer,
  projectId: string,
  discoveryId: string,
): React.ReactNode {
  const nodes = renderProse(headline, numberer, projectId, discoveryId);
  if (!accent) return nodes;
  if (!Array.isArray(nodes)) return nodes;

  // Walk each child node; in text-string children, look for the
  // accent fragment and split. Non-string children (CitationLink,
  // <b>/<em> from inline emphasis) pass through untouched.
  const out: React.ReactNode[] = [];
  let inserted = false;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (inserted || typeof node !== 'string') {
      out.push(node);
      continue;
    }
    const idx = node.indexOf(accent);
    if (idx < 0) {
      out.push(node);
      continue;
    }
    out.push(node.slice(0, idx));
    out.push(
      <span key={`accent-${i}`} style={{ color: 'var(--db-text-link)' }}>
        {accent}
      </span>,
    );
    out.push(node.slice(idx + accent.length));
    inserted = true;
  }
  return out;
}

function barColor(severity?: string): string {
  switch (severity) {
    case 'critical':
      return 'var(--db-red-text, #A32D2D)';
    case 'warn':
      return 'var(--db-amber-text, #854F0B)';
    case 'ok':
      return 'var(--db-green-text, #3B6D11)';
    default:
      return 'var(--db-text-link)';
  }
}

// ===================== style objects =====================

const containerStyle: React.CSSProperties = {
  maxWidth: 1120,
  margin: '0 auto',
  padding: '40px 32px 96px',
  background: 'var(--db-bg-page)',
  color: 'var(--db-text-primary)',
  lineHeight: 1.65,
  letterSpacing: '-0.005em',
};

const mastheadStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  padding: '0 0 16px',
  borderBottom: '1px solid var(--db-border-default)',
  margin: '0 0 24px',
  flexWrap: 'wrap',
  gap: 12,
};

const pillStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: '4px 10px',
  borderRadius: 999,
  background: 'var(--db-blue-bg)',
  color: 'var(--db-text-link)',
  fontWeight: 600,
  fontSize: 12,
};

const navStyle: React.CSSProperties = {
  display: 'flex',
  gap: 2,
  margin: '0 0 56px',
  flexWrap: 'wrap',
};

const headlineStyle: React.CSSProperties = {
  fontSize: 48,
  fontWeight: 700,
  lineHeight: 1.05,
  letterSpacing: -1.5,
  margin: '0 0 20px',
  maxWidth: 960,
};

const deckStyle: React.CSSProperties = {
  fontSize: 21,
  fontWeight: 400,
  lineHeight: 1.45,
  color: 'var(--db-text-secondary)',
  margin: '0 0 28px',
  maxWidth: 780,
};

function kickerStyle(critical: boolean): React.CSSProperties {
  return {
    fontSize: 12,
    fontWeight: 700,
    letterSpacing: '0.8px',
    textTransform: 'uppercase',
    color: critical ? 'var(--db-red-text, #A32D2D)' : 'var(--db-text-link)',
    margin: '0 0 16px',
  };
}

const leadGridStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1fr 320px',
  gap: 56,
  alignItems: 'start',
};

const articleParagraphStyle: React.CSSProperties = {
  fontSize: 17,
  lineHeight: 1.7,
  margin: '0 0 1.1em',
  maxWidth: 720,
  color: 'var(--db-text-primary)',
};

const articleParagraphLedeStyle: React.CSSProperties = {
  ...articleParagraphStyle,
  fontWeight: 500,
};

const pullStyle: React.CSSProperties = {
  margin: '40px 0',
  padding: '0 0 0 28px',
  borderLeft: '3px solid var(--db-text-link)',
  fontSize: 22,
  fontWeight: 500,
  lineHeight: 1.4,
  letterSpacing: -0.3,
  maxWidth: 760,
};

const cardBaseStyle: React.CSSProperties = {
  background: 'var(--db-bg-white)',
  border: '1px solid var(--db-border-default)',
  borderRadius: 12,
  padding: 24,
  margin: '0 0 16px',
};

const cardCriticalStyle: React.CSSProperties = {
  ...cardBaseStyle,
  background: 'var(--db-red-bg, #FCEBEB)',
  borderColor: 'rgba(163, 45, 45, 0.18)',
};

const cardBrandStyle: React.CSSProperties = {
  ...cardBaseStyle,
  background: 'var(--db-blue-bg)',
  borderColor: 'rgba(24, 95, 165, 0.16)',
};

function cardEyebrowStyle(variant: 'critical' | 'brand'): React.CSSProperties {
  return {
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '1.2px',
    textTransform: 'uppercase',
    color: variant === 'critical' ? 'var(--db-red-text, #A32D2D)' : 'var(--db-text-link)',
    margin: '0 0 14px',
  };
}

const cardListStyle: React.CSSProperties = {
  listStyle: 'none',
  padding: 0,
  margin: 0,
};

function cardListItemStyle(variant: 'critical' | 'brand'): React.CSSProperties {
  return {
    fontSize: 14,
    lineHeight: 1.45,
    padding: '12px 0',
    borderBottom: `1px solid ${variant === 'critical' ? 'rgba(163, 45, 45, 0.15)' : 'var(--db-border-default)'}`,
  };
}

function cardStatStyle(variant: 'critical' | 'brand'): React.CSSProperties {
  return {
    display: 'block',
    padding: '16px 0',
    borderTop: `1px solid ${variant === 'critical' ? 'rgba(163, 45, 45, 0.15)' : 'rgba(0, 0, 0, 0.06)'}`,
  };
}

function cardBignumStyle(variant: 'critical' | 'brand'): React.CSSProperties {
  return {
    display: 'block',
    fontSize: 36,
    fontWeight: 700,
    letterSpacing: -1.2,
    lineHeight: 1,
    color: variant === 'critical' ? 'var(--db-red-text, #A32D2D)' : 'var(--db-text-link)',
    margin: '0 0 6px',
  };
}

const cardSubnumStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 13,
  color: 'var(--db-text-secondary)',
  lineHeight: 1.5,
};

const statRowStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(4, 1fr)',
  gap: 0,
  margin: '56px 0',
  padding: '32px 0',
  borderTop: '1px solid var(--db-border-default)',
  borderBottom: '1px solid var(--db-border-default)',
};

function statCellStyle(index: number, total: number): React.CSSProperties {
  return {
    padding: '0 24px',
    borderRight: index < total - 1 ? '1px solid var(--db-border-default)' : 'none',
    paddingLeft: index === 0 ? 0 : 24,
    paddingRight: index === total - 1 ? 0 : 24,
  };
}

function statNumStyle(severity?: string): React.CSSProperties {
  return {
    fontSize: 36,
    fontWeight: 700,
    letterSpacing: -1.2,
    lineHeight: 1.05,
    color: severity === 'critical' ? 'var(--db-red-text, #A32D2D)' : 'var(--db-text-link)',
    margin: '0 0 8px',
  };
}

const statLabelStyle: React.CSSProperties = {
  fontSize: 13,
  color: 'var(--db-text-secondary)',
  lineHeight: 1.5,
};

const sectionStyle: React.CSSProperties = {
  margin: '72px 0 0',
  padding: '56px 0 0',
  borderTop: '1px solid var(--db-border-default)',
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 32,
  fontWeight: 700,
  lineHeight: 1.1,
  letterSpacing: -1,
  margin: '0 0 12px',
};

const threeUpStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(3, 1fr)',
  gap: 40,
};

const twoUpStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1fr 1fr',
  gap: 56,
};

const storyStyle: React.CSSProperties = {
  fontSize: 15.5,
  lineHeight: 1.65,
};

const storyKickerStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: '1.2px',
  textTransform: 'uppercase',
  color: 'var(--db-text-link)',
  margin: '0 0 12px',
};

const storyHeadlineStyle: React.CSSProperties = {
  fontSize: 22,
  fontWeight: 700,
  lineHeight: 1.2,
  letterSpacing: -0.5,
  margin: '0 0 12px',
};

const storyDeckStyle: React.CSSProperties = {
  fontSize: 15,
  color: 'var(--db-text-secondary)',
  lineHeight: 1.55,
  margin: '0 0 16px',
};

const storyRefStyle: React.CSSProperties = {
  fontSize: 13,
  color: 'var(--db-text-tertiary)',
  marginTop: 16,
  paddingTop: 12,
  borderTop: '1px solid var(--db-border-default)',
};

const barListStyle: React.CSSProperties = {
  listStyle: 'none',
  padding: 0,
  margin: 0,
};

const barItemStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1fr auto',
  alignItems: 'center',
  gap: 16,
  padding: '14px 0 10px',
  borderBottom: '1px solid var(--db-border-default)',
  fontSize: 14,
};

const barTrackStyle: React.CSSProperties = {
  gridColumn: '1 / -1',
  height: 4,
  background: 'var(--db-bg-muted)',
  borderRadius: 2,
  overflow: 'hidden',
  marginTop: 4,
};

const barFillStyle: React.CSSProperties = {
  display: 'block',
  height: '100%',
  borderRadius: 2,
};

const timeframeCardStyle: React.CSSProperties = {
  background: 'var(--db-bg-white)',
  border: '1px solid var(--db-border-default)',
  borderRadius: 12,
  padding: 32,
  marginBottom: 24,
};

const timeframeKickerStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: '1.5px',
  textTransform: 'uppercase',
  color: 'var(--db-text-link)',
  margin: '0 0 6px',
};

const timeframeTitleStyle: React.CSSProperties = {
  fontSize: 24,
  fontWeight: 700,
  letterSpacing: -0.5,
  margin: '0 0 4px',
};

const timeframeSubStyle: React.CSSProperties = {
  fontSize: 13,
  color: 'var(--db-text-secondary)',
  margin: '0 0 20px',
};

const checklistStyle: React.CSSProperties = {
  listStyle: 'none',
  padding: 0,
  margin: 0,
};

const checklistItemStyle: React.CSSProperties = {
  fontSize: 15,
  lineHeight: 1.6,
  padding: '16px 0',
  borderBottom: '1px solid var(--db-border-default)',
  display: 'grid',
  gridTemplateColumns: '22px 1fr',
  gap: 14,
  alignItems: 'start',
};

const checklistBoxStyle: React.CSSProperties = {
  width: 16,
  height: 16,
  marginTop: 4,
  border: '1.5px solid var(--db-text-tertiary)',
  borderRadius: 4,
  // The paper colour, for the same reason as the nav above.
  background: 'var(--db-bg-white)',
};

const sourcesFooterStyle: React.CSSProperties = {
  marginTop: 64,
  paddingTop: 32,
  borderTop: '1px solid var(--db-border-default)',
};

const sourcesHeaderStyle: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 700,
  letterSpacing: '1.2px',
  textTransform: 'uppercase',
  color: 'var(--db-text-tertiary)',
  margin: '0 0 16px',
};

const sourcesListStyle: React.CSSProperties = {
  listStyle: 'none',
  padding: 0,
  margin: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
};

const sourcesItemStyle: React.CSSProperties = {
  display: 'flex',
  gap: 10,
  alignItems: 'center',
  fontSize: 13,
};

const sourcesNumberStyle: React.CSSProperties = {
  fontVariantNumeric: 'tabular-nums',
  fontWeight: 700,
  color: 'var(--db-text-secondary)',
  width: 36,
};

function severityChipStyle(severity?: string): React.CSSProperties {
  const colour =
    severity === 'critical' || severity === 'high'
      ? 'var(--db-red-text, #A32D2D)'
      : severity === 'medium'
        ? 'var(--db-amber-text, #854F0B)'
        : 'var(--db-text-secondary)';
  return {
    fontSize: 10,
    fontWeight: 600,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
    padding: '2px 6px',
    borderRadius: 4,
    border: `1px solid ${colour}`,
    color: colour,
  };
}

const staleChipStyle: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  letterSpacing: 0.5,
  textTransform: 'uppercase',
  padding: '2px 6px',
  borderRadius: 4,
  background: 'var(--db-bg-muted)',
  color: 'var(--db-text-tertiary)',
};

const colophonStyle: React.CSSProperties = {
  marginTop: 96,
  paddingTop: 32,
  borderTop: '1px solid var(--db-border-default)',
  fontSize: 13,
  color: 'var(--db-text-tertiary)',
  display: 'flex',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: 12,
};
