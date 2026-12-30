// What the business view's Settings lists for an admin (24 Dec 2026), and in
// which groups: Can asked for the full view's admin pages under Settings,
// laid out like Grok's settings, with the business sidebar left as it is.
//
// Each link names its full-view nav entry (`navKey`), so the entry's own gates
// (role, permission, licence feature, cloud) decide here exactly as they do in
// the full view's sidebar. The pages themselves are the full view's, rendered
// at the same path under /b.

import { ENTERPRISE_NAV } from '@/components/layout/nav-config';
import type { NavItemDef } from '@/components/layout/nav';

export interface SettingsLink {
  /** The full-view nav entry this is; `preferences` is the business page. */
  navKey: string;
  label: string;
  /** One line under the title, as Grok's pages have. */
  description: string;
  /**
   * The page draws its own title and description, so the frame shows only
   * the eyebrow over it rather than saying the title twice.
   */
  ownTitle?: boolean;
  /** Full-view pages that belong to this one, after the base path. */
  also?: string[];
}

export interface SettingsGroup {
  title: string;
  scope: 'you' | 'project' | 'deployment';
  links: SettingsLink[];
}

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    title: 'You',
    scope: 'you',
    links: [
      { navKey: 'preferences', label: 'Preferences', description: 'How DecisionBox looks for you, and who you are signed in as.' },
    ],
  },
  {
    title: 'Project',
    scope: 'project',
    links: [
      { navKey: 'settings', label: 'Project settings', description: 'Name, language, warehouse and AI models.' },
      { navKey: 'data-sources', label: 'Data sources', description: 'The warehouses and files this project reads.', ownTitle: true },
      { navKey: 'knowledge-sources', label: 'Knowledge sources', description: 'Documents and links that give the project context.', ownTitle: true },
      { navKey: 'discovery-scope', label: 'Discovery scope', description: 'Which tables a learning session reads.', ownTitle: true },
      { navKey: 'schedules', label: 'Learning schedule', description: 'When learning sessions run on their own.' },
      { navKey: 'playbook', label: 'Playbook', description: 'The areas this project studies, and how.', ownTitle: true, also: ['ask'] },
      { navKey: 'integrations', label: 'Integrations', description: 'Slack, email and Google for this project.' },
      { navKey: 'project-access', label: 'Project access', description: 'Which roles can open this project.', ownTitle: true },
      { navKey: 'governance', label: 'Governance', description: 'Data policies and classifications.' },
      { navKey: 'audit-log', label: 'Audit log', description: 'Who changed what in this project.' },
    ],
  },
  {
    title: 'Project activity',
    scope: 'project',
    links: [
      { navKey: 'questions', label: 'Questions', description: 'What learning sessions asked about the data.' },
      { navKey: 'ledger', label: 'Ledger', description: 'What learning sessions have built up, run after run.', ownTitle: true },
    ],
  },
  {
    title: 'Organisation',
    scope: 'deployment',
    links: [
      { navKey: 'roles', label: 'Roles', description: 'Roles and what each one can do.', ownTitle: true },
      { navKey: 'usage', label: 'Usage', description: 'How people use DecisionBox.', ownTitle: true },
      { navKey: 'system-license', label: 'System & license', description: 'The licence and what this deployment runs.' },
      { navKey: 'support', label: 'Diagnostics', description: 'A support bundle for the DecisionBox team.' },
    ],
  },
];

/** The full-view nav entry a link stands for. */
export function navItemFor(link: SettingsLink, scope: SettingsGroup['scope']): NavItemDef | undefined {
  const sections = scope === 'project' ? ENTERPRISE_NAV.project : ENTERPRISE_NAV.root;
  for (const section of sections) {
    const found = section.items.find((item) => item.key === link.navKey);
    if (found) return found;
  }
  return undefined;
}
