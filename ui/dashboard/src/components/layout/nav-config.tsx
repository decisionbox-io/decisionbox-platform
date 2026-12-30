// Enterprise sidebar nav content — the superset the enterprise (and cloud
// enterprise-tenant) dashboards render. It reuses the shared types + renderer
// from the community `nav.tsx` (present at build: the enterprise overlay is
// copied on top of the community dashboard); AppShell wires the enterprise
// role/capability gate (`useNavGate`) and renders these sections through the
// shared `NavSections`.
//
// OVERLAY SYNC: the enterprise AppShell completely replaces the community one,
// so a community nav addition is otherwise silently lost here. Two things to
// keep in mind when syncing with community `COMMUNITY_NAV`:
//   1. The community standalone **System** entry (`/system`) is intentionally
//      NOT carried here — enterprise folds the System inventory into the
//      **System & License** page (`/settings/license`) and this config carries
//      that single merged entry instead. Don't re-add `/system`.
//   2. New community Discover/Intelligence/Configure items should be mirrored
//      into the sections below.
//
// Flags: `adminOnly` (role), `permission` (resolved RBAC permission — advanced
// RBAC #321), `featureKey` (plan/license-gated → show-all + lock + upgrade route,
// #216), `hideOnCloud` (dropped on the managed cloud tenant, #337).

import {
  IconBook2, IconBookmark, IconBrain, IconCalendarTime, IconChartBar, IconDatabase, IconFileAnalytics,
  IconFilter, IconFolderOpen, IconHelpCircle, IconLicense, IconLifebuoy, IconLock,
  IconMessageCircle, IconNews, IconNotebook, IconPackages, IconPlug, IconReportAnalytics, IconSearch,
  IconSettings, IconShield, IconSparkles, IconStack2, IconTimeline, IconUser,
} from '@tabler/icons-react';
import type { NavSection } from '@/components/layout/nav';

export const ENTERPRISE_NAV: { root: NavSection[]; project: NavSection[] } = {
  root: [
    {
      title: 'Workspace',
      items: [
        { key: 'projects', label: 'Projects', icon: IconSearch, href: () => '/', match: 'exact' },
        { key: 'playbooks', label: 'Playbooks', icon: IconPackages, href: () => '/domain-packs', match: 'prefix' },
        // Workspace, not Administration: everybody who can sign in has a
        // profile, and AppShell.nav.test asserts the whole Administration
        // section disappears for a non-admin on cloud — an ungated entry
        // there would break that test for a reason unrelated to its subject.
        //
        // Deliberately NOT featureKey-gated, like Reports below: a
        // feature-gated entry is rewritten to the upgrade page when the
        // capability is off, and this is not plan-gated — there is no upgrade
        // to sell and no capability flag to read. The page decides, and its
        // one honest failure mode (an API older than this release) is a 404
        // it explains in place.
        { key: 'profile', label: 'Profile', icon: IconUser, href: () => '/settings/profile', match: 'prefix' },
      ],
    },
    {
      title: 'Administration',
      items: [
        // Advanced RBAC (#321) admin area — gated on the resolved roles.manage
        // permission, not the coarse session role. Cloud tenants manage roles,
        // so this stays visible on cloud (no hideOnCloud).
        { key: 'roles', label: 'Roles & Access', icon: IconLock, href: () => '/settings/roles', match: 'prefix', permission: 'roles.manage' },
        // Usage analytics (#539): how people use DecisionBox. Admin-only, on
        // cloud too. Not featureKey-gated: it has no licence, so when an
        // operator switches it off the gate hides it rather than pointing at
        // an upgrade page (see AppShell).
        { key: 'usage', label: 'Usage', icon: IconChartBar, href: () => '/settings/usage', match: 'prefix', permission: 'usage.view' },
        // On-prem/self-managed concerns — hidden on the managed cloud tenant.
        { key: 'fine-tuning', label: 'Fine-Tuning', icon: IconBrain, href: () => '/finetuning', match: 'prefix', adminOnly: true, featureKey: 'fine-tuning', hideOnCloud: true },
        // System & License — visible to all authenticated users on-prem (the
        // Overview/System tabs are readable by non-admins). Cloud entitlements
        // ride the Stripe subscription in the control-plane portal, so this is
        // hidden on cloud.
        { key: 'system-license', label: 'System & License', icon: IconLicense, href: () => '/settings/license', match: 'prefix', hideOnCloud: true },
        { key: 'support', label: 'Support / Diagnostics', icon: IconLifebuoy, href: () => '/settings/diagnostics', match: 'prefix', adminOnly: true, hideOnCloud: true },
      ],
    },
  ],
  project: [
    {
      title: 'Discover',
      items: [
        { key: 'runs', label: 'Learning sessions', icon: IconSearch, href: (id) => `/projects/${id}`, match: 'exact' },
        { key: 'insights', label: 'Insights', icon: IconBook2, href: (id) => `/projects/${id}/insights`, match: 'exact' },
        { key: 'recommendations', label: 'Recommendations', icon: IconStack2, href: (id) => `/projects/${id}/recommendations`, match: 'exact' },
        { key: 'questions', label: 'Questions', icon: IconHelpCircle, href: (id) => `/projects/${id}/questions`, match: 'prefix' },
        { key: 'ledger', label: 'Ledger', icon: IconTimeline, href: (id) => `/projects/${id}/ledger`, match: 'prefix' },
        { key: 'lists', label: 'Lists', icon: IconBookmark, href: (id) => `/projects/${id}/lists`, match: 'exact' },
      ],
    },
    {
      title: 'Intelligence',
      items: [
        { key: 'search', label: 'Search', icon: IconSparkles, href: (id) => `/projects/${id}/search`, match: 'exact' },
        { key: 'ask', label: 'Assistant', icon: IconMessageCircle, href: (id) => `/projects/${id}/ask`, match: 'exact' },
        { key: 'knowledge-sources', label: 'Knowledge Sources', icon: IconFolderOpen, href: (id) => `/projects/${id}/sources`, match: 'prefix', featureKey: 'knowledge-sources', permission: 'knowledge.upload' },
        {
          // Deliberately NOT featureKey-gated: a feature-gated entry is
          // rewritten to the upgrade page when the capability is off, which
          // would hide a library that still holds downloadable documents. The
          // page itself decides — library when there is something to show, the
          // upgrade pitch when there is not.
          key: 'reports', label: 'Reports', icon: IconReportAnalytics,
          href: (id) => `/projects/${id}/reports`, match: 'prefix', permission: 'reports.generate',
        },
        {
          key: 'executive-summary', label: 'Executive Summaries', icon: IconNews,
          href: (id) => `/projects/${id}/exec-summaries`, match: 'prefix', featureKey: 'executive-summary', permission: 'execsummary.view',
          // Also highlight on the legacy /executive-summary route.
          activeAlso: (pathname) => pathname.includes('/executive-summary'),
        },
      ],
    },
    {
      title: 'Configure',
      items: [
        { key: 'settings', label: 'Settings', icon: IconSettings, href: (id) => `/projects/${id}/settings`, match: 'exact' },
        // Data Sources icon is warehouse vs. files depending on the project type
        // — resolved by the gate (icon override), not stored here.
        { key: 'data-sources', label: 'Data Sources', icon: IconDatabase, href: (id) => `/projects/${id}/data-sources`, match: 'exact' },
        { key: 'discovery-scope', label: 'Discovery Scope', icon: IconFilter, href: (id) => `/projects/${id}/discovery-scope`, match: 'exact', featureKey: 'discovery-scope' },
        { key: 'playbook', label: 'Playbook', icon: IconNotebook, href: (id) => `/projects/${id}/prompts`, match: 'exact' },
        { key: 'schedules', label: 'Learning schedule', icon: IconCalendarTime, href: (id) => `/projects/${id}/schedules`, match: 'prefix', adminOnly: true, featureKey: 'schedules' },
        { key: 'integrations', label: 'Integrations', icon: IconPlug, href: (id) => `/projects/${id}/integrations`, match: 'prefix', adminOnly: true, featureKey: 'integrations' },
      ],
    },
    {
      title: 'Access & Governance',
      items: [
        // Project Access (#321): project-scoped role ACL — distinct from the
        // global Roles & Access in the root nav. Gated on roles.manage (not
        // literal admin).
        { key: 'project-access', label: 'Project Access', icon: IconLock, href: (id) => `/projects/${id}/access`, match: 'exact', permission: 'roles.manage' },
        { key: 'governance', label: 'Governance', icon: IconShield, href: (id) => `/projects/${id}/governance`, match: 'prefix', adminOnly: true, featureKey: 'governance' },
        { key: 'audit-log', label: 'Audit Log', icon: IconFileAnalytics, href: (id) => `/projects/${id}/audit`, match: 'prefix', adminOnly: true, featureKey: 'audit-log' },
      ],
    },
  ],
};
