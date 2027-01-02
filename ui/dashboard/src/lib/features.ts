// Feature registry — the canonical, ordered list of plan/license-gated features
// the dashboard surfaces. One entry per feature drives:
//   1. the nav (label + icon + route),
//   2. the dynamic upgrade page (tagline / description / bullets / screenshots).
//
// Availability is NOT resolved here — it comes from the server capabilities
// endpoint (GET /api/v1/capabilities via capabilities.ts), keyed by `key`. Each
// key here MUST match a key the endpoint returns. Adding a gated feature is a
// registry entry here + a row in the backend capabilities table.
//
// Presentation lives in components/features/FeatureUpgrade.tsx.

import type { ComponentType } from 'react';
import {
  IconBrain,
  IconCalendarTime,
  IconDatabaseImport,
  IconFileAnalytics,
  IconFilter,
  IconFolderOpen,
  IconNews,
  IconPackages,
  IconPlug,
  IconReportAnalytics,
  IconScale,
  IconShield,
} from '@tabler/icons-react';

// FeatureKey is the stable slug shared with the backend capabilities endpoint
// and used in the /features/{key} upgrade routes.
export type FeatureKey =
  | 'knowledge-sources'
  | 'executive-summary'
  | 'governance'
  | 'audit-log'
  | 'schedules'
  | 'discovery-scope'
  | 'insight-scoring'
  | 'integrations'
  | 'fine-tuning'
  | 'file-ingestion'
  | 'pack-gen'
  | 'reports';

export interface FeatureDef {
  key: FeatureKey;
  label: string;
  icon: ComponentType<{ size?: number }>;
  // route builds the feature's real destination. projectId is undefined for
  // deployment-level features (Fine-Tuning).
  route: (projectId?: string) => string;
  // adminOnly features are only shown to admins (a role axis, orthogonal to
  // availability). Non-admins never see them regardless of availability.
  adminOnly?: boolean;
  // projectScoped features hang off a project; deployment-level ones don't.
  // Drives the upgrade route (/projects/{id}/features/{key} vs /features/{key})
  // and whether the upgrade page offers a "back to project" link.
  projectScoped: boolean;
  // --- upgrade-page presentation ---
  tagline: string;
  description: string;
  bullets: string[];
}

// FEATURES is ordered for the upgrade-page index; the nav keeps its own order.
export const FEATURES: FeatureDef[] = [
  {
    key: 'knowledge-sources',
    label: 'Knowledge Sources',
    icon: IconFolderOpen,
    route: (p) => `/projects/${p}/sources`,
    projectScoped: true,
    tagline: 'Use your own documents as context for discovery and Ask.',
    description:
      'Add company documents, glossaries, runbooks, spreadsheets and web pages to a project. ' +
      'DecisionBox reads them, indexes them, and uses them while it explores your data, writes ' +
      'insights and answers questions in Ask — so the answers follow your own definitions, not ' +
      'only what the warehouse contains.',
    bullets: [
      'Upload PDF, DOCX, PPTX, XLSX, CSV, MD or TXT files, or add a web page address',
      'Write short notes in the dashboard for small rules and definitions',
      'Connect Google Drive folders and re-sync them when the files change',
      'Every answer shows which document it came from',
    ],
  },
  {
    key: 'executive-summary',
    label: 'Executive Summaries',
    icon: IconNews,
    route: (p) => `/projects/${p}/exec-summaries`,
    projectScoped: true,
    tagline: 'A short newspaper-style report after every discovery.',
    description:
      'When a discovery run finishes, DecisionBox writes a five-minute report for decision makers. ' +
      'It explains what changed, what it is worth in money, and which decisions to take this week. ' +
      'Every number in the text links back to the insight or recommendation it came from.',
    bullets: [
      'Written automatically when a discovery run completes',
      'Every number links back to its source insight or recommendation',
      'Written in your project’s language, with a print-ready PDF layout',
      'Version history, and admins can generate a new version at any time',
    ],
  },
  {
    key: 'reports',
    label: 'Reports',
    icon: IconReportAnalytics,
    route: (p) => `/projects/${p}/reports`,
    projectScoped: true,
    tagline: 'Turn a conversation into a document you can send.',
    description:
      'Once an Ask conversation has established something, ask for a report and get a PDF, Excel ' +
      'workbook, Word document or slide deck built from it. Keep editing it by asking — “drop ' +
      'section 3”, “add revenue by region”, “now as Excel”. Every figure comes from a query the ' +
      'conversation actually ran, and the data is frozen when the report is generated, so a number ' +
      'someone has already seen never changes underneath them.',
    bullets: [
      'PDF, Excel, Word and PowerPoint from the same conversation',
      'Every figure traces back to the query that produced it',
      'Edit by asking; earlier versions stay downloadable',
      'Upload one of your own documents to borrow its look',
    ],
  },
  {
    key: 'discovery-scope',
    label: 'Discovery Scope',
    icon: IconFilter,
    route: (p) => `/projects/${p}/discovery-scope`,
    projectScoped: true,
    tagline: 'Choose which tables discovery is allowed to look at.',
    description:
      'Give each project an allow list or a deny list of warehouse tables. Discovery only considers ' +
      'the tables you permit, so runs stay focused on the data that matters, cost less, and do not ' +
      'report on old or irrelevant tables.',
    bullets: [
      'Allow-list or deny-list mode, with a searchable table picker',
      'Live preview of the tables discovery will see on the next run',
      'You can also ask Ask to propose a scope and apply it with one click',
      'Applied on every following discovery run, with no rebuild step',
    ],
  },
  {
    key: 'insight-scoring',
    label: 'Insight Scoring',
    icon: IconScale,
    route: (p) => `/projects/${p}/settings/insight-scoring`,
    projectScoped: true,
    tagline: 'Tell discovery which kinds of risk matter most to your business.',
    description:
      'Every insight is ranked by a severity that discovery measures from your data and multiplies by ' +
      'the weight of its business-risk category. Set what each category is worth to this project, ' +
      'and preview how your last run would have been ordered before the next one uses them.',
    bullets: [
      'A weight per business-risk category, over whatever the Playbook declares',
      'Weights from 0.01 to 3: nothing can be weighted out of the ranking',
      'Preview the reorder against your last run before you save',
      'Every change is recorded in the audit log with the weights that moved',
    ],
  },
  {
    key: 'file-ingestion',
    label: 'File Ingestion',
    icon: IconDatabaseImport,
    route: (p) => `/projects/${p}/data-sources`,
    projectScoped: true,
    tagline: 'Upload spreadsheets and let DecisionBox build the warehouse for you.',
    description:
      'You do not need your own data warehouse to start. Upload Excel or CSV files and DecisionBox ' +
      'sorts them, designs a database schema, loads the data, and checks the loaded totals against ' +
      'the summary numbers in your own files. When it finishes, the project is ready for discovery.',
    bullets: [
      'Each file is classified automatically as data, background knowledge, or ignore',
      'The schema is designed for your files and shown to you before loading',
      'Loaded totals are compared with the totals in your own files',
      'The result becomes a normal data source for discovery and Ask',
    ],
  },
  {
    key: 'pack-gen',
    label: 'Playbook Generation',
    icon: IconPackages,
    route: (p) => `/projects/${p}/generate`,
    projectScoped: true,
    tagline: 'Create a playbook for your data automatically.',
    description:
      'A playbook tells DecisionBox what to look for: categories, analysis areas and prompts. ' +
      'Instead of writing one by hand, DecisionBox reads your warehouse schema and your knowledge ' +
      'sources and writes a first version for you. You review and edit it before discovery uses it.',
    bullets: [
      'Generated from your real schema and your knowledge sources',
      'Review and edit every section before you accept it',
      'Generate one section again if you are not happy with it',
      'A separate pack per warehouse in multi-warehouse projects',
    ],
  },
  {
    key: 'schedules',
    label: 'Learning schedule',
    icon: IconCalendarTime,
    route: (p) => `/projects/${p}/schedules`,
    adminOnly: true,
    projectScoped: true,
    tagline: 'Start learning sessions automatically on a repeating schedule.',
    description:
      'Set one or more schedules per project so learning sessions start by themselves, for example ' +
      'every night, every Monday morning or every six hours. How often they run decides how well ' +
      'DecisionBox knows the business, and insights, Team Bots and the executive summary stay ' +
      'current without anyone starting one by hand.',
    bullets: [
      'Simple presets: daily, weekly, monthly, every N hours or every N minutes',
      'A cron expression when you need exact control',
      'Each schedule has its own time zone and run settings',
      'Several schedules per project, for example a short daily session and a full weekly one',
    ],
  },
  {
    key: 'governance',
    label: 'Governance',
    icon: IconShield,
    route: (p) => `/projects/${p}/governance`,
    adminOnly: true,
    projectScoped: true,
    tagline: 'Control which data the AI is allowed to use.',
    description:
      'Define rules that keep datasets, tables or columns away from the AI. Excluded columns are ' +
      'removed from the model’s context before it sees them, and their values can be replaced with ' +
      '[REDACTED] in query results. Every decision is written to a governance log.',
    bullets: [
      'Exclusion rules by exact name, pattern or regular expression',
      'Tag columns as safe, internal, confidential, PII or restricted; PII and restricted are excluded automatically',
      'Strict mode rewrites the query; permissive mode hides the values',
      'Every exclusion is recorded with the time, the rule and the affected data',
    ],
  },
  {
    key: 'audit-log',
    label: 'Audit Log',
    icon: IconFileAnalytics,
    route: (p) => `/projects/${p}/audit`,
    adminOnly: true,
    projectScoped: true,
    tagline: 'An append-only record of who did what.',
    description:
      'Every API action across the deployment is recorded with the user, the HTTP method, the path, ' +
      'the response status, the duration and the IP address. Admins can filter the trail for ' +
      'compliance checks and incident review.',
    bullets: [
      'Every API action, timestamped and attributed to a user',
      'Filter by user, HTTP method and path',
      'Old records are removed automatically after your retention period',
      'Paginated, admin-only viewer',
    ],
  },
  {
    key: 'integrations',
    label: 'Integrations',
    icon: IconPlug,
    route: (p) => `/projects/${p}/integrations`,
    adminOnly: true,
    projectScoped: true,
    tagline: 'Send results to the tools your team already uses.',
    description:
      'Connect DecisionBox to Slack, email and Google Drive. Discovery results can be posted to a ' +
      'Slack channel or sent by email, and Drive folders can be used as knowledge sources — so ' +
      'people see the results where they already work.',
    bullets: [
      'Slack: a message when a discovery finishes, plus slash commands to search and ask',
      'Email: discovery and executive-summary emails through your own SMTP server or AWS SES',
      'Google Drive: connect folders as knowledge sources and re-sync them',
      'Set up per project in the dashboard, with no environment variables',
    ],
  },
  {
    key: 'fine-tuning',
    label: 'Fine-Tuning',
    icon: IconBrain,
    route: () => `/finetuning`,
    adminOnly: true,
    projectScoped: false,
    tagline: 'Train a model on your own discovery data.',
    description:
      'Turn your discovery traces, Ask sessions and user feedback into a training dataset, then ' +
      'fine-tune a model on it. The trained model appears in the model list, so discovery and Ask ' +
      'can use a model that knows your domain.',
    bullets: [
      'Build datasets from your own discovery runs, Ask sessions and feedback',
      'A guided wizard: scope, signals, provider and model, then review and start',
      'Follow each job with live logs and status',
      'Score the result on held-out examples before you use the model',
    ],
  },
];

// A Map (not a plain object) so an unknown key that collides with an
// Object.prototype member (e.g. "toString", "constructor") returns undefined
// rather than an inherited function the callers would mistake for a feature.
const BY_KEY = new Map<string, FeatureDef>(FEATURES.map((f) => [f.key, f]));

// getFeature returns the registry entry for a key, or undefined for an unknown
// key (the upgrade route renders a clear "unknown feature" state).
export function getFeature(key: string): FeatureDef | undefined {
  return BY_KEY.get(key);
}
