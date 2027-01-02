'use client';

import { ReactNode, useEffect, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useParams, useRouter } from 'next/navigation';
import { IconDatabase, IconDatabaseImport } from '@tabler/icons-react';
import { api, Project } from '@/lib/api';
import { ingestionApi } from '@/lib/ingestion-api';
import { useCapabilities } from '@/components/providers/CapabilitiesProvider';
import { deploymentMode } from '@/lib/capabilities';
import { getFeature } from '@/lib/features';
import { useRole } from '@/lib/role';
import { usePermissions } from '@/components/PermissionProvider';
import SpotlightSearch from '@/components/common/SpotlightSearch';
import UserMenu from '@/components/layout/UserMenu';
import { LicenseBanner } from '@/components/LicenseBanner';
import { NavSections, type NavGate } from '@/components/layout/nav';
import { ENTERPRISE_NAV } from '@/components/layout/nav-config';
import { useMarkViewModeChosen, useViewMode, useViewModeChosen } from '@/components/business/ViewModeProvider';
import { BUSINESS_MODE } from '@/lib/business/view-mode';
import { businessDestination } from '@/lib/business/routes';
import { rememberBusinessProjectId } from '@/lib/business/project-store';
import FullViewOnly from '@/components/business/FullViewOnly';
import ViewChooser from '@/components/business/ViewChooser';
import { useEmbeddedShell } from '@/components/layout/embedded';

interface ShellProps {
  children: ReactNode;
  breadcrumb?: { label: string; href?: string }[];
  actions?: ReactNode;
  fullWidth?: boolean;
  /**
   * A wider cap for pages whose content is a table. Kept identical to the
   * community shell this file replaces: the insight lists pass it, and a prop
   * that exists on one side only means those pages render capped at 960px on
   * every enterprise deployment while looking right in community.
   */
  wide?: boolean;
}

/**
 * The full dashboard's frame — and, in business mode, the gate that keeps a
 * reader out of it (#519).
 *
 * Every page in the full view renders this, so this is the one place that
 * covers all of them. The middleware normally redirects first, which is better
 * (nothing renders at all) — but the cloud-enterprise tenant replaces
 * `middleware.ts` with its own copy, so on cloud this IS the gate. Both ask
 * the same `businessDestination`, so they cannot disagree about where a route
 * leads; the mode comes from the server through ViewModeProvider, so this
 * decision is already made during SSR and no dashboard content is ever painted.
 *
 * What a client-side gate cannot do is stop the PAGE that renders it: a
 * page's own effects run whatever its children decide, and the community
 * search page auto-submits its `?q=`. So on cloud — and only there — a
 * full-view search link in business mode runs the search twice, once here
 * and once on /b/search: two embeddings, two history rows, one navigation.
 * The fix is the tenant's middleware gating it as the enterprise one does
 * (decisionbox-cloud-enterprise-tenant#70); overriding the community page
 * from this overlay to gate one effect would buy the same thing at the
 * price of a whole page to keep in step.
 */
export default function Shell(props: ShellProps) {
  const viewMode = useViewMode();
  const pathname = usePathname() ?? '';
  // Only admins may use the full view (21 Dec 2026): anyone else is in the
  // business view whatever the switch says. The role comes from /me, so this
  // also holds on cloud, where the tenant's middleware does not decide it.
  const { loading: roleLoading, isAdmin } = useRole();
  // Inside the business view's Settings (24 Dec 2026) the page keeps its
  // content and loses this frame. Settings is the frame there, and it only
  // mounts a page for an admin, so the gate below has nothing left to decide.
  const embedded = useEmbeddedShell();
  if (embedded) return <EmbeddedBody actions={props.actions}>{props.children}</EmbeddedBody>;
  if (viewMode === BUSINESS_MODE || (!roleLoading && !isAdmin)) return <BusinessModeGate pathname={pathname} />;
  return <FullShell {...props} />;
}

/** A page's own actions, over its content, in the business view's Settings. */
function EmbeddedBody({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      {actions && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginBottom: 16 }}>{actions}</div>
      )}
      {children}
    </>
  );
}

/**
 * Whether a nav entry shows, and where it leads, for this deployment and this
 * person: cloud-hide, role and permission gates, plan-gated features routed to
 * their upgrade page (#216). The full view's sidebar and the business view's
 * Settings ask the same question, so they cannot disagree about it.
 */
export function useNavGate(isFileProject = false): NavGate {
  const { isAdmin } = useRole();
  // Advanced RBAC (#321): permission-gated nav entries resolve on the
  // roles.manage permission, not the coarse session role — a custom role granted
  // roles.manage should see them even without a literal admin role.
  const perms = usePermissions();
  // Plan/license-gated nav entries are ALWAYS shown (#216): a non-entitled
  // feature links to its upgrade page instead of dead-ending at an unregistered
  // route. The gate reads availability from the shared capability map.
  const caps = useCapabilities();
  // Cloud enterprise-tenant hides on-prem-only items (#337). The synchronous
  // client build flag (NEXT_PUBLIC_DEPLOYMENT_MODE, baked into the cloud image)
  // is the primary signal so hiding is flash-free; the runtime capability mode
  // is a backstop for a deployment that only sets the server-side env.
  const isCloud = deploymentMode() === 'cloud' || caps.mode === 'cloud';

  // Gate resolves each nav item for the current deployment/role/capability
  // context: cloud-hide, role/permission gates, plan-gated feature routing
  // (show-all + lock + upgrade route, #216), and the dynamic Data Sources icon.
  return (item, pid) => {
    if (isCloud && item.hideOnCloud) return { visible: false, href: '' };
    if (item.adminOnly && !isAdmin) return { visible: false, href: '' };
    if (item.permission && !perms.can(item.permission)) return { visible: false, href: '' };
    // Usage analytics ships with every enterprise build; the only way it is
    // off is an operator switch, so there is nothing to upgrade to — hide it.
    if (item.key === 'usage' && !caps.loading && !caps.enabled['usage-analytics']) return { visible: false, href: '' };
    if (item.featureKey) {
      const unlocked = caps.loading || Boolean(caps.enabled[item.featureKey]);
      const locked = !caps.loading && !caps.enabled[item.featureKey];
      // Project-scoped features upgrade under the project; deployment-level ones
      // (Fine-Tuning) upgrade at the top-level /features/{key} route.
      const projectScoped = getFeature(item.featureKey)?.projectScoped ?? true;
      const upgradeHref = projectScoped && pid
        ? `/projects/${pid}/features/${item.featureKey}`
        : `/features/${item.featureKey}`;
      return { visible: true, href: unlocked ? item.href(pid) : upgradeHref, locked };
    }
    if (item.key === 'data-sources') {
      return { visible: true, href: item.href(pid), icon: isFileProject ? IconDatabaseImport : IconDatabase };
    }
    return { visible: true, href: item.href(pid) };
  };
}

/**
 * In business mode: a mirrored route goes to the screen that answers the same
 * question, anything else explains itself and offers the full view back. The
 * children are never rendered either way.
 */
function BusinessModeGate({ pathname }: { pathname: string }) {
  const router = useRouter();
  // Resolved from the path alone for what is RENDERED, so the server and the
  // client agree. The query is read in the effect below, from the location —
  // not from useSearchParams, which would tie every page in the dashboard to
  // a Suspense boundary for a fallback that only runs on cloud.
  const destination = businessDestination(pathname);
  useEffect(() => {
    if (!destination.mapped) return;
    const search = typeof window === 'undefined' ? '' : window.location.search;
    const withQuery = businessDestination(pathname, search);
    // The path named a project, so it becomes the active one — the same thing
    // the middleware does with the cookie, and without it a reader on project
    // A following a link to project B would see A's findings.
    if (withQuery.projectId) rememberBusinessProjectId(withQuery.projectId);
    // And in the ADDRESS, as the middleware does it: the cookie is shared
    // by every tab, so a question on its way to project A arriving after
    // another tab chose B would be asked in B. This is the cloud path —
    // the middleware never runs there — and it is the one that carries
    // questions.
    const to = withQuery.projectId && !withQuery.url.includes('p=')
      ? withQuery.url
        + (withQuery.url.includes('?') ? '&' : '?')
        + `p=${encodeURIComponent(withQuery.projectId)}`
      : withQuery.url;
    router.replace(to);
  }, [destination.mapped, pathname, router]);

  if (destination.mapped) {
    // One frame, with no dashboard behind it, while the replace lands.
    return <div className="dbx-b" style={{ minHeight: '100vh' }} />;
  }
  return (
    <div className="dbx-b" style={{ minHeight: '100vh', padding: '64px 20px' }}>
      <FullViewOnly path={pathname} />
    </div>
  );
}

function FullShell({ children, breadcrumb, actions, fullWidth, wide }: ShellProps) {
  // Answered in this tab is recorded in the provider, not here: this shell is
  // mounted afresh by every page, and an answer kept in it was forgotten on
  // the next navigation — the dialog came back on every page until a reload.
  // The dialog going away has to lift the `inert` below with it, or the
  // reader is left on a dashboard nothing can focus.
  const viewChosen = useViewModeChosen();
  const markViewChosen = useMarkViewModeChosen();
  const asking = !viewChosen;
  const pathname = usePathname();
  const params = useParams<{ id?: string }>();
  const projectId = params?.id;

  const [project, setProject] = useState<Project | null>(null);
  // A file-upload project owns an ingestion session; that presence picks the
  // Data Sources nav icon (Files vs. warehouse) instead of persisting a
  // project-type field. The Data Sources page itself renders by the same signal.
  const [isFileProject, setIsFileProject] = useState(false);

  useEffect(() => {
    if (!projectId) return;
    api.getProject(projectId).then(setProject).catch(() => {});
    // Resolved asynchronously (never a synchronous setState in the effect
    // body). The per-project nav is guarded by `projectId` already, so a
    // stale value while switching projects self-corrects on the next fetch.
    ingestionApi
      .get(projectId)
      .then((s) => setIsFileProject(s !== null))
      .catch(() => setIsFileProject(false));
  }, [projectId]);

  // Derive null project from absent projectId (avoids setState in effect)
  const activeProject = projectId ? project : null;

  // Build initials from project name
  const initials = activeProject
    ? activeProject.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2)
    : 'DB';

  // Both lines of the project card are truncated, so each carries the full
  // string as a title. Hoisted rather than built inline so the rendered text
  // and the tooltip cannot drift apart.
  const subtext = activeProject
    ? `${activeProject.domain}${activeProject.category ? ` · ${activeProject.category}` : ''}`
    : '';

  const gate = useNavGate(isFileProject);

  return (
    <div style={{ display: 'flex', minHeight: '100vh' }}>
      {/* Which of the two UIs is this reader's — asked once, before it has
          been answered (#519). Here rather than in the layout so it covers
          every full-view page and no other: /login renders no shell, and a
          reader already in the business view has answered by definition. */}
      {asking && <ViewChooser onAnswered={markViewChosen} />}
      {/* Sidebar */}
      <aside
        // Out of reach while the chooser is up. Not just a matter of taste:
        // Spotlight Search listens for Ctrl+K on the document, and without
        // this it moved focus into a search field behind the dialog, where
        // the dialog's own Tab and Escape handling could not reach it.
        inert={asking ? true : undefined}
        style={{
        position: 'fixed',
        left: 0,
        top: 0,
        bottom: 0,
        width: 'var(--db-sidebar-width)',
        background: 'var(--db-bg-white)',
        borderRight: '1px solid var(--db-border-default)',
        display: 'flex',
        flexDirection: 'column',
        zIndex: 10,
      }}>
        {/* Logo */}
        <div style={{
          padding: '16px 20px',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          borderBottom: '1px solid var(--db-border-default)',
        }}>
          <Image src="/logo-icon.png" alt="DecisionBox" width={22} height={22} style={{ flexShrink: 0 }} />
          <span style={{ fontSize: 14, fontWeight: 600, letterSpacing: '-0.3px' }}>
            DecisionBox
          </span>
        </div>

        {/* Project selector */}
        {activeProject && (
          <div style={{ padding: '12px 12px 8px' }}>
            <Link href="/" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                background: 'var(--db-bg-muted)',
                borderRadius: 'var(--db-radius)',
                padding: '8px 10px',
                cursor: 'pointer',
                transition: 'background 120ms ease',
              }}
              onMouseEnter={e => (e.currentTarget.style.background = 'var(--db-bg-hover)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'var(--db-bg-muted)')}
              >
                <div style={{
                  width: 28,
                  height: 28,
                  borderRadius: 6,
                  background: 'linear-gradient(135deg, #1a1a1a, #444)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#fff',
                  fontSize: 12,
                  fontWeight: 600,
                  flexShrink: 0,
                }}>
                  {initials}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div title={activeProject.name} style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeProject.name}
                  </div>
                  {/* Same truncation as the name line above. The parent sets
                      minWidth: 0 for exactly this, and domain is a free-form
                      identifier — a cloud PoC's is `poc-<24-hex-id>` — so an
                      untruncated line wraps and spills out of the card. */}
                  <div title={subtext} style={{ fontSize: 11, color: 'var(--db-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {subtext}
                  </div>
                </div>
                <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>▾</span>
              </div>
            </Link>
          </div>
        )}

        {/* Navigation — data-driven from ENTERPRISE_NAV via the shared renderer
            (see nav.tsx / nav-config.tsx). The gate applies cloud-hide, role /
            permission gates and plan-gated feature routing; empty sections are
            dropped by NavSections. */}
        {projectId ? (
          <nav style={{ padding: '8px 12px', flex: 1, overflowY: 'auto' }}>
            <NavSections
              sections={ENTERPRISE_NAV.project}
              projectId={projectId}
              pathname={pathname ?? ''}
              gate={gate}
            />
          </nav>
        ) : (
          <nav style={{ padding: '8px 12px', flex: 1 }}>
            <NavSections
              sections={ENTERPRISE_NAV.root}
              pathname={pathname ?? ''}
              gate={gate}
            />
          </nav>
        )}

        {/* User menu (only when auth is enabled) */}
        <UserMenu />
      </aside>

      {/* Main area */}
      {/* minWidth:0 lets this flex child shrink below its content's intrinsic
          width — without it a wide page (e.g. the full-width Ask layout) forces
          the content area past the viewport, creating horizontal page scroll
          that pushes side panels off-screen. */}
      <div
        inert={asking ? true : undefined}
        style={{ marginLeft: 'var(--db-sidebar-width)', flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}
      >
        {/* Top bar */}
        <header style={{
          height: 'var(--db-topbar-height)',
          background: 'var(--db-bg-white)',
          borderBottom: '1px solid var(--db-border-default)',
          position: 'sticky',
          top: 0,
          zIndex: 5,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 24px',
        }}>
          {/* Breadcrumb */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, flex: '1 1 0', minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
            {breadcrumb ? breadcrumb.map((item, i) => (
              <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: i === breadcrumb.length - 1 ? 1 : 0 }}>
                {i > 0 && <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)', flexShrink: 0 }}>/</span>}
                {item.href ? (
                  <Link href={item.href} style={{
                    color: 'var(--db-text-tertiary)',
                    textDecoration: 'none',
                    transition: 'color 120ms ease',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    maxWidth: 200,
                  }}
                  onMouseEnter={e => (e.currentTarget.style.color = 'var(--db-text-secondary)')}
                  onMouseLeave={e => (e.currentTarget.style.color = 'var(--db-text-tertiary)')}
                  title={item.label}
                  >
                    {item.label}
                  </Link>
                ) : (
                  <span style={{ fontWeight: 500, color: 'var(--db-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                )}
              </span>
            )) : (
              <span style={{ fontWeight: 500, color: 'var(--db-text-primary)' }}>Dashboard</span>
            )}
          </div>

          {/* Spotlight search — project-scoped only. It early-returns with no
              results when there is no projectId, so it's hidden on the root. */}
          {projectId && <SpotlightSearch />}

          {/* Actions */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: '1 1 0', justifyContent: 'flex-end' }}>
            {actions}
          </div>
        </header>

        {/* License banner — non-active states surface a global alert
            above every page. Self-throttled to a 60s poll inside the
            component so adding it here is cheap. */}
        <LicenseBanner />

        {/* Content */}
        <main style={{
          maxWidth: fullWidth ? '100%' : wide ? 'var(--db-content-max-width-wide)' : 'var(--db-content-max-width)',
          // Kept identical to the community shell: a flex item's automatic
          // minimum is its content, so a child that refuses to shrink can push
          // this past the viewport and make the whole page pan sideways while
          // the scroll container inside it has nothing left to scroll.
          minWidth: 0,
          padding: 'var(--db-content-padding)',
          width: '100%',
        }}>
          {children}
        </main>
      </div>
    </div>
  );
}
