'use client';

// The business view's frame (#519, #579).
//
// The mobile client already specifies this layout, so it is mirrored rather
// than reinvented (`shared/widgets/app_shell.dart`): a permanent sidebar
// beside the page on a desktop-width window, collapsing to a slide-out drawer
// on a phone — 280px wide, at a 960px breakpoint, both the app's numbers. The
// sidebar leads with the active project (everything below it is scoped to that
// project), then the bots (the Assistant, the reader's own bots, the project's
// Team Bots), recent conversations and the quieter destinations (BusinessNav),
// then the account.
//
// The breakpoint is a media query, not a measured window width: the sidebar is
// then correct in the first paint, server-rendered, with nothing to hydrate
// into place.
//
// Below the project card and above the account sits the one thing the mobile
// app has no need of — the line back to the full view. It is permanent on
// purpose: a reader is never stuck in a view that does not have what they came
// for, and it is what makes it acceptable that an org's only admin has to
// switch off to administer anything.
//
// Settings is a screen of its own, as Grok's are (Can, 24 Dec 2026): on its
// pages the shell draws no sidebar, top bar or banner, and Settings' own
// column takes the sidebar's place, with the way back to where the reader was.

import { type ReactNode, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { IconChevronDown, IconLogout, IconMenu2, IconMoon, IconSettings, IconSun, IconUser, IconX } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useBusinessTheme } from '@/components/business/BusinessTheme';
import BusinessNav from '@/components/business/BusinessNav';
import ProjectSwitcher from '@/components/business/ProjectSwitcher';
import FullViewSwitch from '@/components/business/FullViewSwitch';
import { ProfileBanner } from '@/components/business/profile/ProfileBanner';
import { LicenseBanner } from '@/components/LicenseBanner';
import { businessRoutes } from '@/lib/business/routes';
import { inNewProject, inSettings, rememberPage } from '@/lib/business/settings-return';
import { initials } from '@/lib/business/format';
import ChatDock, { ChatDockProvider } from '@/components/business/chat/ChatDock';

export default function BusinessShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? businessRoutes.home;
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Opening the drawer with the keyboard left focus on the opener, behind
  // the scrim — and the drawer comes BEFORE the opener in the document, so
  // Tab walked out of it rather than into it. Focus goes in with the
  // drawer and comes back to the opener when it closes.
  const drawerClose = useRef<HTMLButtonElement>(null);
  const drawerOpener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    const opening = drawerOpen;
    const wasOpenBefore = wasOpen.current;
    wasOpen.current = drawerOpen;
    if (!opening && !wasOpenBefore) return;
    // On the next frame: the drawer is hidden until its own style says
    // otherwise, and `focus()` on something that is not displayed yet is
    // a no-op that fails silently — measured, not assumed.
    const frame = requestAnimationFrame(() => {
      if (opening) drawerClose.current?.focus();
      else drawerOpener.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [drawerOpen]);
  const { projectId, project, me, signedIn } = useBusiness();
  const { theme, dark, setTheme } = useBusinessTheme();
  // Settings and a new project's setup are screens of their own: no sidebar,
  // top bar or banner. Settings draws its own column; the setup its own bar.
  const setup = inNewProject(pathname);
  const settings = inSettings(pathname) || setup;

  // The page Settings' "Back to DecisionBox" returns to. Read again as the
  // account menu opens Settings, for the filters a list writes into the
  // address in place.
  useEffect(() => {
    if (!settings) rememberPage(projectId);
  }, [settings, pathname, projectId]);

  // A navigation closes the drawer — including one the reader made with the
  // back button rather than a link. Adjusted during render, keyed on the path,
  // rather than in an effect that would render the open drawer over the new
  // page for a frame first.
  const [drawerPath, setDrawerPath] = useState(pathname);
  if (drawerPath !== pathname) {
    setDrawerPath(pathname);
    setDrawerOpen(false);
  }

  const accountLabel = signedIn ? me?.email || me?.sub || 'Signed in' : 'Not signed in';

  return (
    <div
      className="dbx-b dbx-b-shell"
      data-testid="b-shell"
      // The reader's choice, or nothing at all for `system` — which is what
      // the media query in business.css answers, with no flash and no
      // script. See `lib/business/theme.ts`.
      data-dbx-theme={theme === 'system' ? undefined : theme}
      data-screen={setup ? 'setup' : undefined}
    >
      {!settings && (
        <aside
          className="dbx-b-sidebar"
          data-open={drawerOpen}
          data-testid="b-sidebar"
          // Modal only as a drawer: at desktop width this is the page's
          // permanent navigation and nothing about it traps anybody.
          aria-modal={drawerOpen || undefined}
          role={drawerOpen ? 'dialog' : undefined}
          aria-label={drawerOpen ? 'Navigation' : undefined}
          onKeyDown={(event) => {
            if (!drawerOpen) return;
            if (event.key === 'Escape') {
              setDrawerOpen(false);
              return;
            }
            if (event.key !== 'Tab') return;
            // Kept inside while it is modal. Declaring `aria-modal` and
            // then letting Shift+Tab walk out behind the scrim is the
            // worst of both: the page says focus is trapped, the keyboard
            // says otherwise, and Escape — which belongs to this element —
            // no longer reaches anything.
            const focusable = event.currentTarget.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            const reachable = Array.from(focusable).filter((el) => el.offsetParent !== null);
            if (reachable.length === 0) return;
            const first = reachable[0];
            const last = reachable[reachable.length - 1];
            const here = document.activeElement;
            if (event.shiftKey && here === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && here === last) {
              event.preventDefault();
              first.focus();
            }
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '26px 16px 22px 29px' }}>
            {/* The way back to the bot feed, where the view opens. */}
            <Link
              href={businessRoutes.home}
              data-testid="b-nav-feed"
              aria-label="DecisionBox: from your bots"
              onClick={() => setDrawerOpen(false)}
              style={{ display: 'flex', alignItems: 'center', gap: 9, color: 'inherit', textDecoration: 'none' }}
            >
              {/* The DecisionBox wordmark, as the cloud portal shows it: ink
                  for the light theme, white for the dark. */}
              <Image src="/logo-wordmark.svg" alt="DecisionBox" width={140} height={24} className="dbx-b-logo-on-light" style={{ height: 24, width: 'auto' }} priority />
              <Image src="/logo-wordmark-light.svg" alt="DecisionBox" width={140} height={24} className="dbx-b-logo-on-dark" style={{ height: 24, width: 'auto' }} />
            </Link>
            <button
              type="button"
              ref={drawerClose}
              className="dbx-b-drawer-close"
              aria-label="Close navigation"
              onClick={() => setDrawerOpen(false)}
              style={{
                marginLeft: 'auto',
                display: 'none',
                border: 'none',
                background: 'transparent',
                color: 'var(--dbx-text-secondary)',
                cursor: 'pointer',
              }}
            >
              <IconX size={18} />
            </button>
          </div>

          <div style={{ padding: '0 16px' }}>
            <ProjectSwitcher />
          </div>

          <div style={{ flex: 1, overflowY: 'auto', padding: '20px 16px 12px' }}>
            <BusinessNav pathname={pathname} onNavigate={() => setDrawerOpen(false)} />
          </div>

          <AccountMenu
            label={accountLabel}
            name={signedIn ? displayName(me) : 'Not signed in'}
            initialsOf={initials(signedIn ? me?.email || me?.sub : 'DB')}
            signedIn={signedIn}
            dark={dark}
            onTheme={() => setTheme(dark ? 'light' : 'dark')}
            projectId={projectId}
            onNavigate={() => setDrawerOpen(false)}
          />
        </aside>
      )}

      {drawerOpen && !settings && (
        <button
          type="button"
          className="dbx-b-scrim"
          aria-label="Close navigation"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <div className="dbx-b-main">
        {!settings && (
          <header className="dbx-b-topbar">
            <button
              type="button"
              ref={drawerOpener}
              onClick={() => setDrawerOpen(true)}
              aria-label="Open navigation"
              aria-expanded={drawerOpen}
              data-testid="b-open-drawer"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                border: 'none',
                background: 'transparent',
                color: 'var(--dbx-text-primary)',
                cursor: 'pointer',
                padding: 6,
              }}
            >
              <IconMenu2 size={22} />
            </button>
            <span style={{ fontSize: 14, fontWeight: 600 }}>
              {project?.name ?? 'DecisionBox'}
            </span>
          </header>
        )}

        {/* The licence's state, as the full view shows it; on DecisionBox
            Cloud the same component says how long the trial has left. In
            the business view's colours. */}
        {!settings && (
          <div className="dbx-b-settingsbody" data-testid="b-license-banner">
            <LicenseBanner />
          </div>
        )}

        {/* While the person has no profile: closable, never on its own page. */}
        {!settings && <ProfileBanner />}

        {/* Keyed on the project: changing it remounts the screen rather than
            leaving one project's rows, requests and download links on screen
            under another's id. The shell itself — sidebar, project card,
            account — stays put. The two keys must differ: siblings sharing
            one made React keep the old screen above the new one. */}
        <ChatDockProvider>
          <main key={`page:${projectId ?? 'none'}`} className="dbx-b-page">
            {children}
          </main>
          <ChatDock key={`dock:${projectId ?? 'none'}`} pathname={pathname} />
        </ChatDockProvider>
      </div>
    </div>
  );
}

/**
 * What a conversation is called in a list. The server titles a session once it
 * has one; until then the first question asked is the best name there is, and
 * "Untitled" tells the reader nothing. Same precedence as the mobile client's
 * `AskSession.displayTitle`.
 */
export function threadTitle(thread: { title?: string; messages?: { question?: string }[] }): string {
  const named = thread.title?.trim();
  if (named) return named;
  const asked = thread.messages?.[0]?.question?.trim();
  if (asked) return asked;
  return 'New conversation';
}

/** What the account row calls the reader: the first part of their email,
 *  "Ayse" for ayse@example.com, which is as much of a name as /me has. */
function displayName(me: { email?: string; sub?: string } | null | undefined): string {
  const local = (me?.email ?? '').split('@')[0].split(/[._+-]/)[0];
  if (local) return local.charAt(0).toUpperCase() + local.slice(1);
  return me?.sub || 'Signed in';
}

/**
 * The reader at the foot of the sidebar, and what is theirs behind it: who
 * they are signed in as, their profile, settings, light or dark, the full
 * view where they may use it, and signing out.
 */
function AccountMenu({
  label,
  name,
  initialsOf,
  signedIn,
  dark,
  onTheme,
  projectId,
  onNavigate,
}: {
  label: string;
  name: string;
  initialsOf: string;
  signedIn: boolean;
  dark: boolean;
  onTheme: () => void;
  projectId: string | null;
  onNavigate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const item: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    padding: '9px 10px',
    border: 'none',
    borderRadius: 'var(--dbx-radius)',
    background: 'transparent',
    color: 'var(--dbx-text-primary)',
    font: 'inherit',
    fontSize: 14.5,
    textAlign: 'left',
    textDecoration: 'none',
    cursor: 'pointer',
  };
  return (
    <div style={{ position: 'relative', margin: '0 16px', padding: '14px 0 18px', borderTop: '1px solid var(--dbx-border-default)' }}>
      {open && (
        <>
          <button
            type="button"
            aria-label="Close account menu"
            onClick={() => setOpen(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 40, border: 'none', background: 'transparent', cursor: 'default' }}
          />
          <div
            role="menu"
            data-testid="b-account-menu"
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false);
            }}
            style={{
              position: 'absolute',
              zIndex: 41,
              left: 0,
              right: 0,
              bottom: 'calc(100% - 6px)',
              padding: 6,
              background: 'var(--dbx-surface)',
              border: '1px solid var(--dbx-border-default)',
              borderRadius: 'var(--dbx-radius-lg)',
              boxShadow: '0 8px 24px rgba(32, 39, 45, 0.12)',
            }}
          >
            <div style={{ padding: '6px 10px 10px', fontSize: 13, color: 'var(--dbx-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {label}
            </div>
            <Link role="menuitem" href={businessRoutes.profile} data-testid="b-nav-profile" className="dbx-b-navrow" style={item}
              onClick={() => { setOpen(false); onNavigate(); }}>
              <IconUser size={17} style={{ color: 'var(--dbx-text-tertiary)' }} />
              Your profile
            </Link>
            <Link role="menuitem" href={businessRoutes.settings} data-testid="b-nav-settings" className="dbx-b-navrow" style={item}
              onClick={() => { rememberPage(projectId); setOpen(false); onNavigate(); }}>
              <IconSettings size={17} style={{ color: 'var(--dbx-text-tertiary)' }} />
              Settings
            </Link>
            {/* Light or dark, one click. It sets the palette EXPLICITLY rather
                than cycling through system; Settings has all three. */}
            <button role="menuitem" type="button" data-testid="b-theme-toggle" className="dbx-b-navrow" style={item}
              onClick={onTheme}>
              {dark ? <IconSun size={17} style={{ color: 'var(--dbx-text-tertiary)' }} /> : <IconMoon size={17} style={{ color: 'var(--dbx-text-tertiary)' }} />}
              {dark ? 'Light mode' : 'Dark mode'}
            </button>
            <div style={{ padding: '4px 0' }}>
              <FullViewSwitch projectId={projectId} />
            </div>
            {signedIn && (
              <button role="menuitem" type="button" data-testid="b-nav-sign-out" className="dbx-b-navrow" style={item}
                // A button, not a link: Next prefetches a <Link>, and
                // prefetching /api/auth/logout signs the reader out.
                onClick={() => {
                  window.location.href = '/api/auth/logout';
                }}>
                <IconLogout size={17} style={{ color: 'var(--dbx-text-tertiary)' }} />
                Sign out
              </button>
            )}
          </div>
        </>
      )}
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}, account`}
        data-testid="b-account"
        className="dbx-b-navrow"
        onClick={() => setOpen((v) => !v)}
        style={{ ...item, padding: '6px 8px', gap: 11 }}
      >
        <span
          aria-hidden
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            width: 32,
            height: 32,
            borderRadius: '50%',
            background: 'var(--dbx-accent)',
            color: 'var(--dbx-accent-text)',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {initialsOf}
        </span>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, fontWeight: 500 }}>{name}</span>
        <IconChevronDown size={16} style={{ color: 'var(--dbx-text-tertiary)', transform: open ? 'rotate(180deg)' : undefined }} />
      </button>
    </div>
  );
}
