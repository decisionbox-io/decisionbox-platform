'use client';

// The business view's sidebar (#519, #555, #579), in the order Can set on
// 21 Dec 2026:
//
//   Home        the feed of what the bots wrote.
//   Chat        a new conversation (+); the Chat page lists earlier ones.
//   Findings    insights, recommendations, the executive summary and reports,
//               as tabs (FindingsTabs); the count is the insights that need
//               attention.
//   Lists       the reader's saved findings.
//   Team bots   the project's Team Bots, one per analysis topic. Five by
//               default: pinned first, then the reader's own topics and
//               unread, then "Show all". Arrange reorders, pins, groups and
//               shows all; saved per person, so the phone matches.
//   Your bots   the reader's own bots, then "Create a bot" until the limit.
//
// The executive summary and reports keep their capability gating, as tabs
// inside Findings (FindingsTabs). There is no admin, configuration or write
// destination here, and the test `business-nav` asserts that against a
// denylist rather than trusting this comment.

import Link from 'next/link';
import {
  IconArrowDown,
  IconArrowUp,
  IconBookmark,
  IconHome,
  IconPin,
  IconPinnedOff,
  IconPlus,
  IconTrendingUp,
  type IconProps,
} from '@tabler/icons-react';
import { type ComponentType, type ReactNode, useState } from 'react';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { useBusiness } from '@/components/business/BusinessProvider';
import { NewChatAnchor } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { countIsFloor } from '@/lib/business/finding-set';
import { TRIAGE_SEVERITIES } from '@/lib/business/finding';
import { compactCount } from '@/lib/business/format';
import { FINDINGS_PATHS } from '@/components/business/findings/FindingsTabs';
import { announceBotsChanged, useBotNav, useBotsUnread, useProjectBots, useTeamBots } from '@/components/business/bots/useBots';
import { AssistantAvatar, BotAvatar } from '@/components/business/bots/BotAvatar';
import { botsApi, type Bot, type BotNav, type TeamBot } from '@/lib/bots-api';

export interface BusinessNavItem {
  key: string;
  label: string;
  icon: ComponentType<IconProps>;
  href: string;
  /** A count beside the label, or null for none. */
  badge?: string | null;
  /** An alert badge is the critical colour: it is asking to be looked at. */
  badgeIsAlert?: boolean;
}

/** How many Team Bots the sidebar lists before "Show all". */
export const TEAM_LIMIT = 5;
/** Whether [pathname] is at [href] or inside it. */
export function navItemActive(pathname: string, href: string): boolean {
  const base = href.split('?')[0];
  if (pathname === base) return true;
  // The feed is the root of every /b path, so it is never a prefix match.
  if (base === businessRoutes.home) return false;
  return pathname.startsWith(`${base}/`);
}

/** Whether [pathname] is one of Findings' tabs or a finding of theirs. */
export function inFindings(pathname: string): boolean {
  return FINDINGS_PATHS.some((base) => pathname === base || pathname.startsWith(`${base}/`));
}

/**
 * The sidebar's destinations under Chat, for the current project. Exported
 * so the nav test can assert the denylist without rendering a sidebar.
 */
export function useBusinessNavItems(): BusinessNavItem[] {
  const { insights } = useBusiness();
  // How many insights need attention, counted off the loaded set: a floor on
  // a project whose first page filled, and it says so with a "+".
  const urgent = insights.findings.filter(
    (f) => f.severity === TRIAGE_SEVERITIES[0] || f.severity === TRIAGE_SEVERITIES[1],
  ).length;
  return [
    {
      key: 'findings',
      label: 'Findings',
      icon: IconTrendingUp,
      href: businessRoutes.insights,
      badge: urgent === 0 ? null : countIsFloor(insights) ? `${urgent}+` : `${urgent}`,
    },
    { key: 'lists', label: 'Lists', icon: IconBookmark, href: businessRoutes.lists },
  ];
}

/** One bot in the sidebar, own or Team, with the key the arrangement uses. */
export interface NavBot {
  key: string;
  team: boolean;
  name: string;
  shape?: string;
  color?: string;
  working: boolean;
  unread: number;
  mine: boolean;
  href: string;
  /** The path a reader is on when this bot is open. */
  path: string;
}

/** The sidebar's bot groups: the reader's sections, their own bots and the
 *  Team Bots, the last limited to TEAM_LIMIT unless they show all. */
export interface ArrangedBots {
  sections: { name: string; bots: NavBot[] }[];
  own: NavBot[];
  team: NavBot[];
  /** Team Bots held back behind "Show all". */
  hidden: number;
}

/**
 * Orders and groups the sidebar's bots: the reader's order where they set one,
 * pinned first, then their own topics and unread, then by name. A bot in one
 * of their sections is listed there instead of under its kind.
 */
export function arrangeBots(bots: NavBot[], nav: BotNav | null, limit = TEAM_LIMIT): ArrangedBots {
  const order = new Map((nav?.order ?? []).map((k, i) => [k, i]));
  const pinned = new Map((nav?.pinned ?? []).map((k, i) => [k, i]));
  const rank = (a: NavBot, b: NavBot) => {
    const pa = pinned.get(a.key), pb = pinned.get(b.key);
    if (pa !== undefined || pb !== undefined) return (pa ?? Infinity) - (pb ?? Infinity);
    const oa = order.get(a.key), ob = order.get(b.key);
    if (oa !== undefined || ob !== undefined) return (oa ?? Infinity) - (ob ?? Infinity);
    if (a.mine !== b.mine) return a.mine ? -1 : 1;
    if ((a.unread > 0) !== (b.unread > 0)) return a.unread > 0 ? -1 : 1;
    return a.name.localeCompare(b.name);
  };
  const sorted = [...bots].sort(rank);
  const byKey = new Map(sorted.map((b) => [b.key, b]));
  const placed = new Set<string>();
  const sections = (nav?.sections ?? [])
    .map((s) => {
      const list = s.keys.map((k) => byKey.get(k)).filter((b): b is NavBot => Boolean(b) && !placed.has(b!.key));
      list.sort(rank);
      list.forEach((b) => placed.add(b.key));
      return { name: s.name, bots: list };
    })
    .filter((s) => s.bots.length > 0);
  const own = sorted.filter((b) => !b.team && !placed.has(b.key));
  const teamAll = sorted.filter((b) => b.team && !placed.has(b.key));
  if (nav?.show_all) return { sections, own, team: teamAll, hidden: 0 };
  // Pinned ones are always shown; the rest fill up to the limit.
  const pinnedTeam = teamAll.filter((b) => pinned.has(b.key));
  const rest = teamAll.filter((b) => !pinned.has(b.key));
  const room = Math.max(0, limit - pinnedTeam.length);
  return { sections, own, team: [...pinnedTeam, ...rest.slice(0, room)], hidden: Math.max(0, rest.length - room) };
}

function ownNavBot(b: Bot, unread: number, projectId: string): NavBot {
  return {
    key: `bot:${b.id}`, team: false, name: b.name || 'New bot (not set up)', shape: b.shape, color: b.color,
    working: Boolean(b.working), unread, mine: false,
    href: businessRoutes.bot(b.id, projectId), path: businessRoutes.bot(b.id),
  };
}

function teamNavBot(t: TeamBot, projectId: string): NavBot {
  return {
    key: `team:${t.area_id}`, team: true, name: t.name, shape: t.shape, color: t.color,
    working: t.working, unread: t.unread, mine: t.mine,
    href: t.bot_id ? businessRoutes.bot(t.bot_id, projectId) : businessRoutes.teamBot(t.area_id, projectId),
    path: t.bot_id ? businessRoutes.bot(t.bot_id) : businessRoutes.teamBot(t.area_id),
  };
}

export default function BusinessNav({
  pathname,
  onNavigate,
}: {
  pathname: string;
  /** Closes the drawer on a phone; nothing to close beside a permanent sidebar. */
  onNavigate?: () => void;
}) {
  const items = useBusinessNavItems();
  // Chat is the current row for a new question and the list of them; an
  // open conversation is marked in Recent chats instead.
  const chatActive = pathname === businessRoutes.threads || pathname === businessRoutes.newThread;
  return (
    <nav data-testid="b-nav" aria-label="Business view">
      <NavLink
        href={businessRoutes.home}
        testId="b-nav-home"
        active={pathname === businessRoutes.home || pathname === businessRoutes.overview}
        onNavigate={onNavigate}
        icon={(on) => <IconHome size={19} style={{ color: on ? 'var(--dbx-icon-accent)' : 'var(--dbx-text-tertiary)' }} />}
        // The Feed (Can, 22 Dec): what is new for the reader.
        label="Feed"
      />
      <NewChatAnchor testId="b-nav-assistant" onNavigate={onNavigate} className={chatActive ? 'dbx-b-navrow dbx-b-navrow-on' : 'dbx-b-navrow'} style={rowStyle(chatActive)}>
        <AssistantAvatar size={24} still />
        <span style={{ flex: 1 }}>Chat</span>
        <IconPlus size={16} aria-label="New question" style={{ color: 'var(--dbx-text-tertiary)' }} />
      </NewChatAnchor>
      {items.map((item) => (
        <NavLink
          key={item.key}
          href={item.href}
          testId={`b-nav-${item.key}`}
          active={item.key === 'findings' ? inFindings(pathname) : navItemActive(pathname, item.href)}
          onNavigate={onNavigate}
          icon={(on) => <item.icon size={19} style={{ color: on ? 'var(--dbx-icon-accent)' : 'var(--dbx-text-tertiary)' }} />}
          label={item.label}
          badge={item.badge}
        />
      ))}

      <BotsSections pathname={pathname} onNavigate={onNavigate} />
      <RecentChats pathname={pathname} onNavigate={onNavigate} />
    </nav>
  );
}

// The portal's navigation row: 44px, 12px in, 10px corners, 14px text; the
// current one semibold on the blue wash, with no bar at its edge (Can, 22
// Dec).
/** How many conversations the sidebar lists; "All" opens the rest. */
const RECENT_LIMIT = 8;

/**
 * The reader's latest conversations, newest first (Can, 22 Dec: "we also need
 * to list recent chats on the left side bar"). Nothing until there is one.
 */
function RecentChats({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  const { projectId, threads } = useBusiness();
  const recents = (threads ?? []).slice(0, RECENT_LIMIT);
  if (recents.length === 0) return null;
  return (
    <div data-testid="b-nav-recent-chats">
      <SectionLabel
        action={
          <Link href={businessRoutes.threads} onClick={onNavigate} data-testid="b-nav-recent-all"
            style={{ color: 'var(--dbx-link)', fontSize: 12, fontWeight: 600, textDecoration: 'none' }}>
            All
          </Link>
        }
      >
        Recent chats
      </SectionLabel>
      {recents.map((thread) => {
        const href = businessRoutes.thread(thread.id, projectId ?? undefined);
        const on = pathname === businessRoutes.thread(thread.id);
        const title = (thread.title || '').trim() || thread.messages?.[0]?.question?.trim() || 'New conversation';
        return (
          <Link
            key={thread.id}
            href={href}
            onClick={onNavigate}
            data-testid="b-nav-recent"
            aria-current={on ? 'page' : undefined}
            title={title}
            className="dbx-b-navrow"
            style={{
              ...rowStyle(on),
              display: 'block',
              minHeight: 0,
              padding: '8px 12px',
              color: on ? 'var(--dbx-text-primary)' : 'var(--dbx-text-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {title}
          </Link>
        );
      })}
    </div>
  );
}

function rowStyle(active: boolean): React.CSSProperties {
  return {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    minHeight: 44,
    padding: '0 12px',
    borderRadius: 'var(--dbx-radius)',
    textDecoration: 'none',
    fontSize: 14,
    lineHeight: '20px',
    fontWeight: active ? 600 : 400,
    background: active ? 'var(--dbx-surface-selected)' : 'transparent',
    color: 'var(--dbx-text-primary)',
  };
}

function SectionLabel({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', margin: '28px 12px 8px' }}>
      <span className="dbx-b-eyebrow" style={{ flex: 1 }}>{children}</span>
      {action}
    </div>
  );
}

function Count({ n }: { n: string }) {
  return <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{n}</span>;
}

function NavLink({
  href,
  testId,
  active,
  onNavigate,
  icon,
  label,
  badge,
}: {
  href: string;
  testId: string;
  active: boolean;
  onNavigate?: () => void;
  icon: (active: boolean) => ReactNode;
  label: string;
  badge?: string | null;
}) {
  return (
    <Link href={href} onClick={onNavigate} data-testid={testId} aria-current={active ? 'page' : undefined} className={active ? 'dbx-b-navrow dbx-b-navrow-on' : 'dbx-b-navrow'} style={rowStyle(active)}>
      {icon(active)}
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {badge && <Count n={badge} />}
    </Link>
  );
}

function BotLink({ bot, pathname, onNavigate }: { bot: NavBot; pathname: string; onNavigate?: () => void }) {
  return (
    <NavLink
      href={bot.href}
      testId={bot.team ? `b-nav-team-${bot.key.slice(5)}` : `b-nav-bot-${bot.key.slice(4)}`}
      active={pathname === bot.path}
      onNavigate={onNavigate}
      icon={() => <BotAvatar name={bot.name} color={bot.color} shape={bot.shape} size={24} working={bot.working} team={bot.team} still />}
      label={bot.name}
      badge={bot.unread > 0 ? compactCount(bot.unread) : null}
    />
  );
}

/**
 * The reader's own bots and the project's Team Bots, grouped as they arranged
 * them. While the capability map or a list is loading, nothing is shown
 * rather than a section that is about to change.
 */
function BotsSections({ pathname, onNavigate }: { pathname: string; onNavigate?: () => void }) {
  const { projectId } = useBusiness();
  const { enabled } = useFeatureEnabled('bots');
  const list = useProjectBots(projectId, enabled);
  const team = useTeamBots(projectId, enabled);
  const nav = useBotNav(projectId, enabled);
  const unread = useBotsUnread(enabled);
  const [arranging, setArranging] = useState(false);
  if (!enabled || !projectId || !list) return null;

  const own = list.bots.map((b) => ownNavBot(b, unread?.bots[b.id] ?? b.unread, projectId));
  const teamBots = (team?.team ?? []).filter((t) => t.available).map((t) => teamNavBot(t, projectId));
  const arranged = arrangeBots([...own, ...teamBots], nav);
  const saveNav = (next: BotNav) => botsApi.setNav(projectId, next).then(() => announceBotsChanged());

  return (
    <div data-testid="b-nav-bots">
      {arranged.sections.map((s) => (
        <div key={s.name} data-testid="b-nav-section">
          <SectionLabel>{s.name}</SectionLabel>
          {s.bots.map((b) => <BotLink key={b.key} bot={b} pathname={pathname} onNavigate={onNavigate} />)}
        </div>
      ))}

      {/* The reader's own bots first, then the project's (Can, 22 Dec). */}
      <div data-testid="b-nav-mine">
        <SectionLabel>Your bots</SectionLabel>
        {arranged.own.map((b) => <BotLink key={b.key} bot={b} pathname={pathname} onNavigate={onNavigate} />)}
        {list.bots.length < list.max && (
          <NavLink
            href={businessRoutes.newBot}
            testId="b-nav-bots-new"
            active={pathname === businessRoutes.newBot}
            onNavigate={onNavigate}
            icon={(on) => <IconPlus size={18} style={{ color: on ? 'var(--dbx-icon-accent)' : 'var(--dbx-text-tertiary)', margin: '0 1px' }} />}
            label="Create a bot"
          />
        )}
      </div>

      {teamBots.length > 0 && (
        <div data-testid="b-nav-team">
          <SectionLabel
            action={
              <button type="button" data-testid="b-nav-arrange" onClick={() => setArranging(true)}
                style={{ border: 'none', background: 'transparent', color: 'var(--dbx-link)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0, fontFamily: 'inherit' }}>
                Arrange
              </button>
            }
          >
            Team bots
          </SectionLabel>
          {arranged.team.map((b) => <BotLink key={b.key} bot={b} pathname={pathname} onNavigate={onNavigate} />)}
          {arranged.hidden > 0 && (
            <button type="button" data-testid="b-nav-team-all"
              onClick={() => saveNav({ ...(nav ?? emptyNav()), show_all: true }).catch(() => undefined)}
              style={{ display: 'block', border: 'none', background: 'transparent', padding: '6px 13px', fontSize: 14, color: 'var(--dbx-text-tertiary)', cursor: 'pointer', fontFamily: 'inherit' }}>
              Show all ({arranged.hidden} more)
            </button>
          )}
          {nav?.show_all && teamBots.length > TEAM_LIMIT && (
            <button type="button" data-testid="b-nav-team-fewer"
              onClick={() => saveNav({ ...(nav ?? emptyNav()), show_all: false }).catch(() => undefined)}
              style={{ display: 'block', border: 'none', background: 'transparent', padding: '6px 13px', fontSize: 14, color: 'var(--dbx-text-tertiary)', cursor: 'pointer', fontFamily: 'inherit' }}>
              Show fewer
            </button>
          )}
        </div>
      )}

      {arranging && (
        <ArrangeDialog
          bots={[...own, ...teamBots]}
          nav={nav ?? emptyNav()}
          onClose={() => setArranging(false)}
          onSave={(next) => saveNav(next).then(() => setArranging(false))}
        />
      )}
    </div>
  );
}

function emptyNav(): BotNav {
  return { order: [], pinned: [], sections: [], show_all: false };
}

/**
 * The reader arranging their bots: the order, which are pinned, which of their
 * own sections each is in, and whether every Team Bot is listed.
 */
function ArrangeDialog({
  bots,
  nav,
  onClose,
  onSave,
}: {
  bots: NavBot[];
  nav: BotNav;
  onClose: () => void;
  onSave: (nav: BotNav) => Promise<void>;
}) {
  const start = arrangeBots(bots, { ...nav, sections: [], show_all: true });
  const [order, setOrder] = useState<NavBot[]>([...start.own, ...start.team]);
  const [pinned, setPinned] = useState<Set<string>>(new Set(nav.pinned));
  const [sectionOf, setSectionOf] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    nav.sections.forEach((s) => s.keys.forEach((k) => (out[k] = s.name)));
    return out;
  });
  const [sectionNames, setSectionNames] = useState<string[]>(nav.sections.map((s) => s.name));
  const [newSection, setNewSection] = useState('');
  const [showAll, setShowAll] = useState(nav.show_all);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const move = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    setOrder(next);
  };
  const save = () => {
    setSaving(true);
    setFailed(false);
    const keys = order.map((b) => b.key);
    void onSave({
      order: keys,
      pinned: keys.filter((k) => pinned.has(k)),
      sections: sectionNames
        .map((name) => ({ name, keys: keys.filter((k) => sectionOf[k] === name) }))
        .filter((s) => s.keys.length > 0),
      show_all: showAll,
    })
      .catch(() => setFailed(true))
      .finally(() => setSaving(false));
  };
  const small: React.CSSProperties = { border: '1px solid var(--dbx-border-default)', background: 'var(--dbx-surface)', color: 'var(--dbx-text-secondary)', borderRadius: 'var(--dbx-radius)', padding: 4, cursor: 'pointer', lineHeight: 0 };

  return (
    <div role="dialog" aria-modal="true" aria-label="Arrange your bots" data-testid="b-arrange"
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center', background: 'rgba(13,15,20,0.45)', padding: 16 }}>
      <div style={{ width: 'min(520px, 100%)', maxHeight: '85vh', overflowY: 'auto', background: 'var(--dbx-surface)', color: 'var(--dbx-text-primary)', border: '1px solid var(--dbx-border-default)', borderRadius: 'var(--dbx-radius)', padding: 20 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>Arrange your bots</h2>
        <p style={{ margin: '0 0 14px', fontSize: 13.5, color: 'var(--dbx-text-secondary)' }}>
          Put them in the order you want, pin the ones to keep at the top, and group them into your own sections. Only you see this.
        </p>
        {order.map((b, i) => (
          <div key={b.key} data-testid="b-arrange-row" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderTop: i ? '1px solid var(--dbx-border-default)' : 'none' }}>
            <BotAvatar name={b.name} color={b.color} shape={b.shape} size={24} team={b.team} still />
            <span style={{ flex: 1, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.name}</span>
            <select aria-label={`Section for ${b.name}`} value={sectionOf[b.key] ?? ''}
              onChange={(e) => setSectionOf({ ...sectionOf, [b.key]: e.target.value })}
              style={{ fontSize: 13, padding: '3px 6px', borderRadius: 'var(--dbx-radius)', border: '1px solid var(--dbx-border-default)', background: 'var(--dbx-surface)', color: 'var(--dbx-text-primary)', fontFamily: 'inherit' }}>
              <option value="">{b.team ? 'Team bots' : 'Your bots'}</option>
              {sectionNames.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <button type="button" aria-label={pinned.has(b.key) ? `Unpin ${b.name}` : `Pin ${b.name}`} aria-pressed={pinned.has(b.key)}
              onClick={() => { const next = new Set(pinned); if (next.has(b.key)) next.delete(b.key); else next.add(b.key); setPinned(next); }}
              style={{ ...small, color: pinned.has(b.key) ? 'var(--dbx-accent)' : small.color }}>
              {pinned.has(b.key) ? <IconPin size={15} /> : <IconPinnedOff size={15} />}
            </button>
            <button type="button" aria-label={`Move ${b.name} up`} onClick={() => move(i, -1)} disabled={i === 0} style={small}><IconArrowUp size={15} /></button>
            <button type="button" aria-label={`Move ${b.name} down`} onClick={() => move(i, 1)} disabled={i === order.length - 1} style={small}><IconArrowDown size={15} /></button>
          </div>
        ))}
        <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          <input aria-label="New section name" placeholder="New section name" value={newSection} maxLength={40}
            onChange={(e) => setNewSection(e.target.value)}
            style={{ flex: 1, minWidth: 160, fontSize: 14, padding: '7px 10px', borderRadius: 'var(--dbx-radius)', border: '1px solid var(--dbx-border-default)', background: 'var(--dbx-surface)', color: 'var(--dbx-text-primary)', fontFamily: 'inherit' }} />
          <button type="button" disabled={!newSection.trim() || sectionNames.includes(newSection.trim())}
            onClick={() => { setSectionNames([...sectionNames, newSection.trim()]); setNewSection(''); }}
            style={{ ...small, padding: '7px 12px', lineHeight: 1.2, fontSize: 13.5, fontFamily: 'inherit' }}>
            Add section
          </button>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, fontSize: 14 }}>
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          Show every Team Bot in the sidebar
        </label>
        {failed && (
          <p role="alert" data-testid="b-arrange-failed" style={{ margin: '14px 0 0', fontSize: 13, color: 'var(--dbx-critical)' }}>
            Your arrangement could not be saved. Try again.
          </p>
        )}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
          <button type="button" onClick={onClose} style={{ ...small, padding: '8px 14px', lineHeight: 1.2, fontSize: 14, fontFamily: 'inherit' }}>Cancel</button>
          <button type="button" data-testid="b-arrange-save" disabled={saving} onClick={save}
            style={{ border: 'none', background: 'var(--dbx-accent)', color: 'var(--dbx-accent-text)', borderRadius: 'var(--dbx-radius)', padding: '8px 16px', fontSize: 14, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
