'use client';

// The business view's primitives (#519), ported from the mobile client's
// `lib/src/shared/widgets/ui_kit.dart` and `hero_panel.dart` — same names, so
// the two sides stay legible side by side when the app moves on.
//
// They draw from the `--dbx-*` token layer (styles/business.css) and nothing
// else, which is what keeps the business view's look the app's look rather
// than the dashboard's.

import type { CSSProperties, ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { IconLayoutGrid, IconList } from '@tabler/icons-react';
import { businessRoutes } from '@/lib/business/routes';
import type { ListView } from '@/lib/business/view-choice';
import { fullDateTime, recentTime } from '@/lib/business/format';

/**
 * Centres a column of content and caps its width, so a desktop window reads
 * like a page rather than a stretched phone screen.
 */
export function ContentWidth({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ width: '100%', maxWidth: 'var(--dbx-content-max-width)', margin: '0 auto', ...style }}>
      {children}
    </div>
  );
}

/** The portal's eyebrow: a small uppercase label in brand blue. */
export function Eyebrow({ children, color, as: Tag = 'div' }: { children: ReactNode; color?: string; as?: 'div' | 'h2' | 'h3' }) {
  return (
    <Tag className="dbx-b-eyebrow" style={color ? { color } : undefined}>
      {children}
    </Tag>
  );
}

/**
 * A section's heading, the portal's way: the eyebrow on the left and an
 * optional note on the right (a date, a count).
 */
export function SectionLabel({ children, note, testId }: { children: ReactNode; note?: ReactNode; testId?: string }) {
  return (
    <div className="dbx-b-section-label" data-testid={testId}>
      <Eyebrow as="h2">{children}</Eyebrow>
      {note && <span className="dbx-b-note">{note}</span>}
    </div>
  );
}

/** A panel: white on the canvas, a hairline, 14px corners. `rows` for a divided list. */
export function Panel({
  children,
  rows = false,
  testId,
  style,
}: {
  children: ReactNode;
  rows?: boolean;
  testId?: string;
  style?: CSSProperties;
}) {
  return (
    <div className={rows ? 'dbx-b-panel dbx-b-rows' : 'dbx-b-panel'} data-testid={testId} style={style}>
      {children}
    </div>
  );
}

/** Back to where the reader came from, with a chevron. */
export function BackLink({ href, children, testId }: { href: string; children: ReactNode; testId?: string }) {
  return (
    <Link href={href} className="dbx-b-back" data-testid={testId}>
      <span aria-hidden style={{ fontSize: 16, lineHeight: 1 }}>‹</span>
      {children}
    </Link>
  );
}

/** A section title, an optional line of context, and an optional action. */
export function SectionHeader({
  title,
  subtitle,
  actionLabel,
  actionHref,
  right,
}: {
  title: string;
  subtitle?: string;
  actionLabel?: string;
  actionHref?: string;
  right?: ReactNode;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 180 }}>
        <h2
          style={{
            margin: 0,
            fontSize: 17,
            letterSpacing: '-0.2px',
            color: 'var(--dbx-text-primary)',
          }}
        >
          {title}
        </h2>
        {subtitle && (
          <p style={{ margin: '3px 0 0', fontSize: 13, color: 'var(--dbx-text-tertiary)' }}>
            {subtitle}
          </p>
        )}
      </div>
      {right}
      {actionLabel && actionHref && (
        <Link
          href={actionHref}
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: 'var(--dbx-accent)',
            textDecoration: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          {actionLabel}
        </Link>
      )}
    </div>
  );
}

/**
 * A small fact beside a title: an analysis area, a category, a count. Plain
 * grey text unless it is given a `background`, which makes it a chip; keep
 * chips for the few facts a reader triages by (priority, evidence).
 */
export function TagPill({
  children,
  color,
  background,
  title,
  icon,
  wrap = false,
}: {
  children: ReactNode;
  color?: string;
  background?: string;
  title?: string;
  /** A glyph before the label — who a segment is about, say. */
  icon?: ReactNode;
  /**
   * Let a long label run onto a second line instead of ending in an
   * ellipsis. For the ones that are a sentence rather than a tag — who a
   * recommendation is about is a description, and half of it is no use.
   */
  wrap?: boolean;
}) {
  const chip = background !== undefined;
  return (
    <span
      title={title}
      style={{
        display: 'inline-flex',
        // A wrapping label is two lines of text beside one glyph, so the
        // glyph sits at the first line rather than in the middle of both.
        alignItems: wrap ? 'flex-start' : 'center',
        gap: 5,
        padding: chip ? '3px 9px' : 0,
        borderRadius: 'var(--dbx-radius-pill)',
        fontSize: chip ? 11.5 : 12.5,
        fontWeight: chip ? 600 : 500,
        lineHeight: 1.5,
        color: color ?? 'var(--dbx-text-secondary)',
        background,
        maxWidth: '100%',
        ...(wrap
          ? { whiteSpace: 'normal' }
          : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
      }}
    >
      {icon && <span style={{ display: 'inline-flex', flexShrink: 0, marginTop: wrap ? 2 : 0 }}>{icon}</span>}
      {children}
    </span>
  );
}

/**
 * A card with a hairline border, which sharpens under the pointer when it
 * leads somewhere.
 */
export function SurfaceCard({
  children,
  href,
  onClick,
  padding = 20,
  style,
  testId,
  ariaLabel,
}: {
  children: ReactNode;
  href?: string;
  onClick?: () => void;
  padding?: number | string;
  style?: CSSProperties;
  testId?: string;
  ariaLabel?: string;
}) {
  const interactive = Boolean(href || onClick);
  const base: CSSProperties = {
    display: 'block',
    padding,
    background: 'var(--dbx-surface)',
    border: '1px solid var(--dbx-border-default)',
    borderRadius: 'var(--dbx-radius-lg)',
    color: 'inherit',
    textDecoration: 'none',
    textAlign: 'left',
    font: 'inherit',
    width: '100%',
    cursor: interactive ? 'pointer' : 'default',
    ...style,
  };
  const className = interactive ? 'dbx-b-card-interactive' : undefined;

  if (href) {
    return (
      <Link href={href} className={className} style={base} data-testid={testId} aria-label={ariaLabel}>
        {children}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={className} style={base} data-testid={testId} aria-label={ariaLabel}>
        {children}
      </button>
    );
  }
  return (
    <div style={base} data-testid={testId}>
      {children}
    </div>
  );
}

/**
 * When something happened, on a card or a row: "3 hours ago" within a week,
 * then the date, with the full date and time on hover (Eren, 25 Dec).
 */
export function When({ at, testId }: { at: string; testId?: string }) {
  const shown = recentTime(at);
  if (!shown) return null;
  return (
    <time dateTime={at} title={fullDateTime(at)} data-testid={testId}>
      {shown}
    </time>
  );
}

/** A row of choices, one of them on: a radio group that looks like buttons. */
export function Segmented({
  options,
  value,
  onChange,
  disabled,
  labelledBy,
  ariaLabel,
  testId,
  style,
}: {
  /** [title] names a choice whose label is an icon: its tooltip, and its name to a screen reader. */
  options: { value: string; label: ReactNode; title?: string }[];
  value: string | null;
  onChange: (v: string) => void;
  disabled?: boolean;
  labelledBy?: string;
  ariaLabel?: string;
  testId?: string;
  /** The group's own box, where it sits among other controls. */
  style?: CSSProperties;
}) {
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} aria-label={ariaLabel} data-testid={testId} style={{ display: 'inline-flex', flexShrink: 0, padding: 3, gap: 2, borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-surface-muted)', ...style }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.title}
            aria-label={o.title}
            disabled={disabled}
            onClick={() => onChange(o.value)}
            data-testid={testId ? `${testId}-${o.value}` : undefined}
            style={{
              padding: '4px 10px',
              // A hairline on the chosen one, transparent on the rest so
              // choosing does not shift the row.
              border: `1px solid ${on ? 'var(--dbx-border-strong)' : 'transparent'}`,
              borderRadius: 'calc(var(--dbx-radius) - 2px)',
              background: on ? 'var(--dbx-surface)' : 'transparent',
              color: on ? 'var(--dbx-text-primary)' : 'var(--dbx-text-secondary)',
              fontSize: 12.5,
              fontWeight: 600,
              fontFamily: 'inherit',
              display: 'inline-flex',
              alignItems: 'center',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Cards or a list (useListView): the switch on Findings, a saved list and the Feed. */
export function ViewSwitch({ view, onChange }: { view: ListView; onChange: (view: ListView) => void }) {
  return (
    <Segmented
      ariaLabel="View"
      testId="b-view"
      // As tall as the outline buttons beside it, and edged as they are.
      style={{ height: 36, border: '1px solid var(--dbx-border-default)' }}
      value={view}
      onChange={(v) => onChange(v as ListView)}
      options={[
        { value: 'cards', label: <IconLayoutGrid size={16} />, title: 'Cards' },
        { value: 'list', label: <IconList size={16} />, title: 'List' },
      ]}
    />
  );
}

/** A friendly empty, error or first-run state. */
export function EmptyState({
  title,
  description,
  action,
  testId,
}: {
  /** @deprecated Not drawn since the restyle (enterprise#579); drop it at the call site. */
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="dbx-b-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 8,
        padding: '40px 24px',
      }}
    >
      <h2 style={{ margin: 0, fontSize: 18, lineHeight: '24px', letterSpacing: '-0.02em', color: 'var(--dbx-text-primary)' }}>{title}</h2>
      {description && (
        <p style={{ margin: '0 0 8px', maxWidth: 460, fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
          {description}
        </p>
      )}
      {action}
    </div>
  );
}

/**
 * What every screen shows before a project is picked. One component, because
 * nine screens say it and they must say it the same way — and because the
 * body of each of them is only mounted once there IS a project, so nothing
 * project-scoped can run against an empty id.
 */
export function NoProjectSelected({ children }: { children: string }) {
  return (
    <ContentWidth>
      <EmptyState
        title="No project selected"
        description={children}
        testId="b-no-project"
      />
    </ContentWidth>
  );
}

/**
 * The top of a screen: its title, and a line under it where the title needs
 * one. Plain text on the canvas, like every other page header.
 */
export function ScreenHero({
  eyebrow,
  title,
  children,
  below,
  testId,
}: {
  /** A small label above the title, only where it adds something the title does not say. */
  eyebrow?: string;
  title: string;
  /** The line under the title. */
  children?: ReactNode;
  /** Anything that sits below that line — a button, say. */
  below?: ReactNode;
  testId?: string;
}) {
  return (
    <section data-testid={testId} style={{ marginBottom: 32 }}>
      {eyebrow && <div style={{ marginBottom: 8 }}><Eyebrow>{eyebrow}</Eyebrow></div>}
      <h1 className="dbx-b-title" style={pageTitleStyle}>{title}</h1>
      {children && <p className="dbx-b-desc">{children}</p>}
      {below}
    </section>
  );
}

// The portal's page title: DM Sans 32/40 bold at -0.025em (28/35 on a phone).
const pageTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 32,
  fontWeight: 700,
  letterSpacing: '-0.025em',
  lineHeight: 1.25,
  color: 'var(--dbx-text-primary)',
};

/** A screen's title, with a date or the page's actions on the right. */
export function PageHeader({
  title,
  eyebrow,
  description,
  right,
  size = 32,
  testId,
}: {
  title: ReactNode;
  /** The portal's small blue label above the title. */
  eyebrow?: ReactNode;
  /** One sentence under the title. */
  description?: ReactNode;
  /** A note (a date) or the page's actions, bottom right. */
  right?: ReactNode;
  size?: number;
  testId?: string;
}) {
  return (
    <header
      data-testid={testId}
      style={{ display: 'flex', alignItems: 'flex-end', flexWrap: 'wrap', gap: '12px 16px', marginBottom: 32 }}
    >
      <div style={{ flex: '1 1 320px', minWidth: 0 }}>
        {eyebrow && <div style={{ marginBottom: 8 }}><Eyebrow>{eyebrow}</Eyebrow></div>}
        <h1 className="dbx-b-title" style={{ ...pageTitleStyle, fontSize: size }}>{title}</h1>
        {description && <p className="dbx-b-desc">{description}</p>}
      </div>
      {right && <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>{right}</div>}
    </header>
  );
}

/** Tabs under a page header: each is its own address. */
export function Tabs({
  items,
  active,
  label,
}: {
  items: { key: string; label: ReactNode; href: string; testId?: string }[];
  active?: string;
  label: string;
}) {
  return (
    <nav
      aria-label={label}
      className="dbx-b-tabs"
      style={{ marginBottom: 24 }}
    >
      {items.map((t) => {
        const on = t.key === active;
        return (
          <Link
            key={t.key}
            href={t.href}
            data-testid={t.testId}
            aria-current={on ? 'page' : undefined}
            style={{
              padding: '12px 0',
              fontSize: 14,
              lineHeight: '20px',
              fontWeight: on ? 600 : 500,
              color: on ? 'var(--dbx-text-primary)' : 'var(--dbx-text-secondary)',
              borderBottom: `2px solid ${on ? 'var(--dbx-tab-active)' : 'transparent'}`,
              textDecoration: 'none',
            }}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * Facts about a thing in one grey line — topic, priority, severity, date —
 * with middle dots between them, wrapping between facts. Plain text: no
 * pills, no colour (Can, 21 Dec).
 */
export function MetaLine({ parts, style, testId }: { parts: ReactNode[]; style?: CSSProperties; testId?: string }) {
  const shown = parts.filter((p) => p !== null && p !== undefined && p !== false && p !== '');
  if (shown.length === 0) return null;
  return (
    <div
      data-testid={testId}
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 0, rowGap: 2, fontSize: 14, color: 'var(--dbx-text-tertiary)', ...style }}
    >
      {shown.map((p, i) => (
        <span key={i} style={{ whiteSpace: 'nowrap' }}>
          {i > 0 && <span aria-hidden style={{ padding: '0 8px' }}>·</span>}
          {p}
        </span>
      ))}
    </div>
  );
}

/** The one boxed thing on a page: the next step, or where it came from. */
export function InsetBox({ children, testId, style }: { children: ReactNode; testId?: string; style?: CSSProperties }) {
  return (
    <div
      data-testid={testId}
      className="dbx-b-panel"
      style={style}
    >
      {children}
    </div>
  );
}

/**
 * Cards in as many columns as the width allows, each row's cards the same
 * height. One column on a phone, two or three on a desktop.
 */
/** CardGrid's columns, for a container that is a grid only some of the time. */
export function cardGridColumns(minTileWidth = 280): string {
  return `repeat(auto-fill, minmax(min(100%, ${minTileWidth}px), 1fr))`;
}

export function CardGrid({
  children,
  minTileWidth = 280,
  gap = 12,
}: {
  children: ReactNode;
  minTileWidth?: number;
  gap?: number;
}) {
  return (
    <div
      style={{
        display: 'grid',
        gap,
        gridTemplateColumns: cardGridColumns(minTileWidth),
        alignItems: 'stretch',
      }}
    >
      {children}
    </div>
  );
}

/**
 * The hero: a flat near-black panel. Dark in BOTH themes, as on the website,
 * and reserved for the top of a page. Its text colours are fixed rather than
 * themed, because the surface under them does not change.
 */
export function Hero({
  children,
  padding,
  testId,
}: {
  children: ReactNode;
  padding?: string;
  testId?: string;
}) {
  return (
    <section
      className="dbx-b-hero"
      data-testid={testId}
      style={{ padding: padding ?? 'clamp(20px, 3vw, 32px)' }}
    >
      {children}
    </section>
  );
}

/** Text styles for content sitting on the hero. */
export const heroText = {
  title: (size = 30): CSSProperties => ({
    margin: 0,
    fontSize: size,
    fontWeight: 600,
    letterSpacing: '-0.5px',
    lineHeight: 1.1,
    color: '#FFFFFF',
  }),
  body: (size = 15): CSSProperties => ({
    margin: 0,
    fontSize: size,
    lineHeight: 1.5,
    color: 'rgba(255,255,255,0.78)',
  }),
  muted: (size = 12.5): CSSProperties => ({
    margin: 0,
    fontSize: size,
    color: 'rgba(255,255,255,0.56)',
  }),
};

/**
 * A chip sitting on the hero: translucent, with an optional dot or icon.
 * `plain` draws it as muted text instead, for the facts that need no chip
 * (severity, dates).
 */
export function HeroChip({
  children,
  dotColor,
  icon,
  href,
  onClick,
  trailing,
  title,
  testId,
  plain = false,
}: {
  children: ReactNode;
  plain?: boolean;
  dotColor?: string;
  icon?: ReactNode;
  href?: string;
  onClick?: () => void;
  trailing?: ReactNode;
  /** The long form of a short label — a verdict's tagline, say. */
  title?: string;
  testId?: string;
}) {
  const style: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 7,
    maxWidth: '100%',
    padding: plain ? 0 : '6px 12px',
    borderRadius: 'var(--dbx-radius-pill)',
    border: plain ? 'none' : '1px solid rgba(255,255,255,0.14)',
    background: plain ? 'transparent' : 'rgba(255,255,255,0.06)',
    color: plain ? 'rgba(255,255,255,0.66)' : 'rgba(255,255,255,0.88)',
    fontSize: 12.5,
    fontWeight: 500,
    fontFamily: 'inherit',
    textDecoration: 'none',
    cursor: href || onClick ? 'pointer' : 'default',
    textAlign: 'left',
  };
  const body = (
    <>
      {dotColor && (
        <span
          aria-hidden
          style={{ width: 7, height: 7, borderRadius: '50%', background: dotColor, flexShrink: 0 }}
        />
      )}
      {/* flexShrink, or a long label squashes the icon to a sliver — which is
          what it did, and it read as a stray punctuation mark. */}
      {icon && <span style={{ display: 'inline-flex', flexShrink: 0 }}>{icon}</span>}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {children}
      </span>
      {trailing}
    </>
  );
  if (href) return <Link href={href} style={style} title={title} data-testid={testId}>{body}</Link>;
  if (onClick) {
    return (
      <button type="button" onClick={onClick} style={style} title={title} data-testid={testId}>
        {body}
      </button>
    );
  }
  return <span style={style} title={title} data-testid={testId}>{body}</span>;
}

/** The placeholder blocks a screen shows while its first load is in flight. */
export function LoadingBlocks({ rows = 3, height = 96 }: { rows?: number; height?: number }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          style={{
            height,
            borderRadius: 'var(--dbx-radius-lg)',
            background: 'var(--dbx-surface-muted)',
            border: '1px solid var(--dbx-border-default)',
          }}
        />
      ))}
    </div>
  );
}

/**
 * A failed load, with the way to try again. The server's own message is shown
 * rather than a generic one: "could not reach the deployment" and "you do not
 * have that" must not read the same.
 */
export function InlineError({
  message,
  onRetry,
  testId,
}: {
  message: string;
  onRetry?: () => void;
  testId?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        flexWrap: 'wrap',
        padding: '14px 16px',
        background: 'var(--dbx-critical-surface)',
        border: '1px solid var(--dbx-border-default)',
        borderRadius: 'var(--dbx-radius-lg)',
        color: 'var(--dbx-critical)',
        fontSize: 13.5,
      }}
    >
      <span style={{ flex: 1, minWidth: 200 }}>{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          style={{
            padding: '6px 12px',
            borderRadius: 'var(--dbx-radius)',
            border: '1px solid var(--dbx-critical)',
            background: 'transparent',
            color: 'var(--dbx-critical)',
            fontSize: 12.5,
            fontWeight: 600,
            fontFamily: 'inherit',
            cursor: 'pointer',
          }}
        >
          Try again
        </button>
      )}
    </div>
  );
}

/**
 * A link that starts ANOTHER blank conversation.
 *
 * Every blank chat is its own route, told apart by a nonce — without one the
 * router keeps the screen it is already showing and New question appears to do
 * nothing. The nonce has to be minted when the link is CLICKED, not when it
 * is rendered: a reader sitting on a blank chat typing a draft does not
 * re-render the sidebar, so a nonce from the first render would be the
 * address they are already on, and the draft would survive into the chat
 * they asked to be given fresh.
 *
 * It stays an anchor with a real href so a middle-click still opens a new
 * tab; the click handler only takes over the ordinary case.
 */
export function NewChatAnchor({
  children,
  style,
  className,
  testId,
  onNavigate,
}: {
  children: ReactNode;
  style?: CSSProperties;
  className?: string;
  testId?: string;
  /** Called when the link is followed — the phone drawer closes on it. */
  onNavigate?: () => void;
}) {
  const router = useRouter();
  return (
    <a
      href={businessRoutes.newThread}
      data-testid={testId}
      className={className}
      style={style}
      onClick={(event) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
          return;
        }
        event.preventDefault();
        onNavigate?.();
        router.push(businessRoutes.newThreadFresh());
      }}
    >
      {children}
    </a>
  );
}
