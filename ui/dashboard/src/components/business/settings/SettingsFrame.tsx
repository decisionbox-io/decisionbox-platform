'use client';

// The business view's Settings (24 Dec 2026). For an admin, a column of
// grouped links beside the page, as Grok's settings are laid out, and the
// full view's admin pages in it: the same pages and components, doing the
// same things, at their own path under /b. Everyone else gets the personal
// settings page they had, and nothing else.
//
// A screen of its own: the shell draws no sidebar here, and this column takes
// its place, with "Back to DecisionBox" at the top and the project picker the
// sidebar had, since the project pages follow it.

import Link from 'next/link';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useParams, usePathname } from 'next/navigation';
import { IconLock } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useBusinessTheme } from '@/components/business/BusinessTheme';
import { BackLink, ContentWidth, Eyebrow, Panel } from '@/components/business/kit';
import ProjectSwitcher from '@/components/business/ProjectSwitcher';
import { useNavGate } from '@/components/layout/AppShell';
import { EmbeddedShellProvider } from '@/components/layout/embedded';
import { useRole } from '@/lib/role';
import { businessRoutes, fullViewPathOfSettings } from '@/lib/business/routes';
import { returnAddress } from '@/lib/business/settings-return';
import { SETTINGS_GROUPS, navItemFor, type SettingsLink } from './settings-nav';

interface ResolvedLink {
  link: SettingsLink;
  scope: 'you' | 'project' | 'deployment';
  /** The full-view address, or null for Preferences. */
  full: string | null;
  /** Where the entry's own path starts, for its drill-downs. */
  base: string | null;
  href: string;
  locked: boolean;
}

export default function SettingsFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '';
  const params = useParams<{ id?: string }>();
  const { loading: roleLoading, isAdmin } = useRole();
  const { projectId, project, selectProject, reloadProjects } = useBusiness();
  const { dark } = useBusinessTheme();
  const gate = useNavGate();

  const index = pathname === businessRoutes.settings;
  // The personal page, at its own address too: on a phone an admin's
  // Settings is the list of links, and Preferences is one of them.
  const preferences = index || pathname === businessRoutes.settingsPreferences;
  const full = fullViewPathOfSettings(pathname) ?? playbookChat(pathname);
  const pageProject = full && params?.id ? params.id : null;
  const admin = !roleLoading && isAdmin;

  // Read after the first paint: the server has no session storage.
  const [exit, setExit] = useState<string>(businessRoutes.home);
  useEffect(() => {
    setExit(returnAddress(projectId));
  }, [projectId]);

  // A link to another project's page opens that project, so the sidebar and
  // the page agree. Read from the address bar rather than the router: a
  // switch from the sidebar rewrites the address before it opens the new
  // project, and the router's params still name the old one for a render.
  useEffect(() => {
    if (!admin || !pageProject) return;
    const live = window.location.pathname.split('/').filter(Boolean)[3];
    if (live && live === pageProject && live !== projectId) selectProject(live);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the page's project changes
  }, [admin, pageProject]);

  // A page here can rename the project, and the sidebar shows its name from
  // the business view's own list: read it again on the way out of a page.
  const reload = useRef(reloadProjects);
  useEffect(() => {
    reload.current = reloadProjects;
  }, [reloadProjects]);
  useEffect(() => () => reload.current(), [pathname]);

  // The full view's pages are Mantine, which is light unless told otherwise.
  // In a dark business view they go dark too, for as long as one is open.
  useEffect(() => {
    if (!admin || !full) return;
    const root = document.documentElement;
    root.setAttribute('data-mantine-color-scheme', dark ? 'dark' : 'light');
    return () => root.setAttribute('data-mantine-color-scheme', 'light');
  }, [admin, full, dark]);

  const pid = pageProject ?? projectId;
  const groups = SETTINGS_GROUPS
    .filter((group) => (admin ? group.scope !== 'project' || pid : group.scope === 'you'))
    .map((group) => ({
      title: group.title,
      links: group.links
        .map((link): ResolvedLink | null => {
          if (link.navKey === 'preferences') {
            return { link, scope: group.scope, full: null, base: null, href: businessRoutes.settingsPreferences, locked: false };
          }
          const item = navItemFor(link, group.scope);
          if (!item) return null;
          const gated = gate(item, pid ?? undefined);
          if (!gated.visible) return null;
          return {
            link,
            scope: group.scope,
            full: gated.href,
            base: item.href(pid ?? undefined),
            href: businessRoutes.settingsPage(gated.href),
            locked: Boolean(gated.locked),
          };
        })
        .filter((link): link is ResolvedLink => link !== null),
    }))
    .filter((group) => group.links.length > 0);

  const current = groups
    .flatMap((group) => group.links)
    .find((entry) => (preferences ? entry.full === null : isUnder(full, entry)));
  // A page under an entry (a usage drill-down, the playbook's history) has
  // its own heading; the frame says where it belongs instead.
  const drillDown = Boolean(current && full && current.base && full !== current.full && full !== current.base);
  // A page that draws its own title: by its nature, or because the licence
  // does not include it and the upgrade page, which has its own, is shown.
  const ownTitle = Boolean(current && (current.link.ownTitle || current.locked || full !== current.base) && !drillDown);

  const rail = (
    <aside className="dbx-b-settingsrail" data-testid="b-settings-rail">
      <div className="dbx-b-settingsexit">
        <BackLink href={exit} testId="b-settings-exit">Back to DecisionBox</BackLink>
      </div>
      {admin && (
        <div className="dbx-b-settingsproject">
          <ProjectSwitcher />
        </div>
      )}
      <nav className="dbx-b-settingsnav" aria-label="Settings" data-testid="b-settings-nav">
        {groups.map((group) => (
          <div key={group.title} className="dbx-b-settingsgroup">
            <div className="dbx-b-settingsgroup-title">{group.title}</div>
            {group.links.map((entry) => (
              <Link
                key={entry.link.navKey}
                href={entry.href}
                className="dbx-b-settingslink"
                aria-current={entry === current ? 'page' : undefined}
                data-testid={`b-settings-link-${entry.link.navKey}`}
              >
                <span>{entry.link.label}</span>
                {entry.locked && <IconLock size={12} aria-label="Not in your plan" />}
              </Link>
            ))}
          </div>
        ))}
      </nav>
    </aside>
  );

  if (!admin) {
    // One page, so no list of links on a phone: the page, and the way out.
    return (
      <div className="dbx-b-settings" data-solo="" data-testid="b-settings-frame">
        {rail}
        <div className="dbx-b-settingsmain">
          <div className="dbx-b-settingsback">
            <BackLink href={exit} testId="b-settings-exit-phone">Back to DecisionBox</BackLink>
          </div>
          {preferences ? (
            children
          ) : (
            !roleLoading && (
              <ContentWidth>
                <Panel testId="b-settings-admins-only">
                  <p style={{ margin: 0, fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
                    Only an admin can open this page.
                  </p>
                </Panel>
              </ContentWidth>
            )
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="dbx-b-settings" data-index={index ? '' : undefined} data-testid="b-settings-frame">
      {rail}
      <div className="dbx-b-settingsmain">
        {preferences ? (
          <>
            {!index && (
              <div className="dbx-b-settingsback">
                <BackLink href={businessRoutes.settings} testId="b-settings-back">Settings</BackLink>
              </div>
            )}
            {children}
          </>
        ) : (
          <>
            <div className="dbx-b-settingsback">
              <BackLink href={businessRoutes.settings} testId="b-settings-back">Settings</BackLink>
            </div>
            <header className="dbx-b-settingshead" data-testid="b-settings-head">
              <Eyebrow>
                {current?.scope === 'project' && project?.name ? `Settings · ${project.name}` : 'Settings'}
              </Eyebrow>
              {drillDown && current ? (
                <BackLink href={current.href} testId="b-settings-up">{current.link.label}</BackLink>
              ) : (
                current && !ownTitle && (
                  <>
                    <h1 className="dbx-b-settingstitle">{current.link.label}</h1>
                    <p className="dbx-b-settingsdesc">{current.link.description}</p>
                  </>
                )
              )}
            </header>
            <EmbeddedShellProvider>
              <div
                className="dbx-b-settingsbody dbx-b-embed"
                data-own-title={ownTitle ? '' : undefined}
                data-page={current?.link.navKey}
                // The Playbook's pages fill the window below the full view's
                // top bar, by its height; here the frame's header is above.
                style={current?.link.navKey === 'playbook' ? ({ '--db-topbar-height': '170px' } as CSSProperties) : undefined}
                data-testid="b-settings-body"
              >
                {children}
              </div>
            </EmbeddedShellProvider>
          </>
        )}
      </div>
    </div>
  );
}

/** Whether a full-view address is this entry's page or one under it. */
function isUnder(full: string | null, entry: ResolvedLink): boolean {
  if (!full || !entry.base || !entry.full) return false;
  if (full === entry.full || full === entry.base || full.startsWith(`${entry.base}/`)) return true;
  const project = entry.base.split('/')[2];
  return (entry.link.also ?? []).some((page) => full === `/projects/${project}/${page}`);
}

/** The Playbook's "edit by chat", which belongs to the Playbook page. */
function playbookChat(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 5 && parts[0] === 'b' && parts[1] === 'settings' && parts[2] === 'projects' && parts[4] === 'ask') {
    return `/${parts.slice(2).join('/')}`;
  }
  return null;
}
