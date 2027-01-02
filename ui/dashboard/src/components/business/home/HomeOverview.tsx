'use client';

// Home on a deployment without bots (#519): there is no feed, so Home is the
// project overview (ProjectOverview, which the Findings page also shows) under
// the project's name, with questions to start from and where the reader left
// off. With bots, Home is the feed (app/b/page.tsx).

import { useMemo } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { projectSubtitle } from '@/components/business/ProjectSwitcher';
import ProjectOverview from '@/components/business/home/ProjectOverview';
import {
  ContentWidth,
  EmptyState,
  InlineError,
  LoadingBlocks,
  PageHeader,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import {
  byRanking,
  byPriority,
  displayHeadline,
  projectAbout,
  type BusinessFinding,
  type ProjectDoc,
} from '@/lib/business/finding';
import type { FindingSet } from '@/lib/business/finding-set';
import { count, label as toLabel, relativeDate } from '@/lib/business/format';
import { ProfilePrompt } from '@/components/business/profile/ProfilePrompt';
import { changeProject } from '@/lib/business/link-scope';
import { threadTitle } from '@/components/business/BusinessShell';

/** How many conversations Home lists before "All conversations". */
const RECENT_CHATS = 4;

const sectionTitle: React.CSSProperties = {
  margin: 0,
  fontSize: 18,
  letterSpacing: '-0.035em',
  color: 'var(--dbx-text-primary)',
};

/**
 * Home without bots: the overview under the project's name. With bots, Home
 * is the feed and this overview is on the Findings page.
 */
export default function HomeOverview() {
  const router = useRouter();
  const {
    projectId,
    project,
    projects,
    projectsLoading,
    projectsError,
    selectProject,
    reloadProjects,
    insights,
    recommendations,
    findingsLoading,
    findingsError,
    reloadFindings,
    threads,
  } = useBusiness();

  if (!projectId) {
    return (
      <ContentWidth>
        <ProjectChooser
          projects={projects}
          loading={projectsLoading}
          error={projectsError}
          // The same gesture as the sidebar's switcher: a chooser shown
          // because the address names a project this reader cannot open
          // has to spend that link, or picking an accessible one puts
          // them straight back on the dead one.
          onPick={(picked) =>
            changeProject(picked, projectId, selectProject, (to) => router.replace(to))
          }
          onRetry={reloadProjects}
        />
      </ContentWidth>
    );
  }

  const hasFindings = insights.findings.length > 0 || recommendations.findings.length > 0;
  const loading = findingsLoading && !hasFindings;
  const about = projectAbout(project);

  return (
    <ContentWidth>
      <div data-testid="b-home">
        <PageHeader title={project?.name ?? 'Your project'} right={<Freshness project={project} />} />
        {about && (
          <p style={{ margin: '-12px 0 24px', fontSize: 16, lineHeight: 1.55, color: 'var(--dbx-text-secondary)', maxWidth: '74ch' }}>
            {about}
          </p>
        )}

        <ProfilePrompt projectId={projectId} />

        {loading && <LoadingBlocks rows={2} height={120} />}

        {/* Shown whether or not the OTHER request worked. Suppressing it
            whenever anything had loaded turned a failed insights read into
            a quiet project: "0+ insights", no picks, and no way to find out
            that the number was a failure rather than a fact. */}
        {!loading && findingsError && (
          <InlineError message={findingsError} onRetry={reloadFindings} testId="b-home-error" />
        )}

        {!loading && !findingsError && !hasFindings && <NoFindingsYet insights={insights} />}

        {hasFindings && (
          <>
            <ProjectOverview />
            <StartingQuestions projectId={projectId} insights={insights.findings} recommendations={recommendations.findings} />
          </>
        )}

        <section style={{ marginTop: 32 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 4 }}>
            <h2 style={{ ...sectionTitle, flex: 1 }}>Pick up where you left off</h2>
            <Link href={businessRoutes.threads} className="dbx-b-link" style={{ fontSize: 15 }}>
              All conversations
            </Link>
          </div>
          <RecentChats threads={threads} projectId={projectId} />
        </section>
      </div>
    </ContentWidth>
  );
}

/** "Updated today" — how fresh the findings are, or what is happening now. */
function Freshness({ project }: { project: ProjectDoc | null }) {
  const at = project?.last_run_completed_at || project?.last_run_at;
  const subtitle = project ? projectSubtitle(project.domain, project.category) : '';
  let text = 'No learning session yet';
  switch (project?.last_run_status) {
    case 'running':
    case 'pending':
      text = 'Learning session in progress';
      break;
    case 'failed':
      text = 'The last learning session failed';
      break;
    case 'cancelled':
      text = 'The last learning session was cancelled';
      break;
    default:
      if (at) text = `Updated ${relativeDate(at)}`;
  }
  return (
    <span data-testid="b-home-freshness">
      {text}
      {subtitle ? ` · ${subtitle}` : ''}
    </span>
  );
}

/**
 * Questions to start from, drawn from what matters most in the project: each
 * opens a chat anchored to that finding.
 */
function StartingQuestions({
  projectId,
  insights,
  recommendations,
}: {
  projectId: string;
  insights: BusinessFinding[];
  recommendations: BusinessFinding[];
}) {
  const picks = useMemo(() => {
    const out: { label: string; finding: BusinessFinding }[] = [];
    for (const finding of [...insights].sort(byRanking).slice(0, 2)) {
      out.push({ label: `Why: ${displayHeadline(finding)}`, finding });
    }
    for (const finding of [...recommendations].sort(byPriority).slice(0, 1)) {
      out.push({ label: `How to: ${displayHeadline(finding)}`, finding });
    }
    return out;
  }, [insights, recommendations]);
  if (picks.length === 0) return null;
  return (
    <section data-testid="b-home-questions" style={{ marginTop: 32 }}>
      <h2 style={sectionTitle}>Questions to start from</h2>
      <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0 }}>
        {picks.map((pick) => (
          <li key={pick.finding.id} style={{ padding: '7px 0' }}>
            <Link
              href={businessRoutes.askAbout({ type: pick.finding.kind, id: pick.finding.id, projectId })}
              className="dbx-b-quiet"
              style={{ fontSize: 15, color: 'var(--dbx-text-secondary)', textDecoration: 'none' }}
            >
              {pick.label}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RecentChats({
  threads,
  projectId,
}: {
  threads: { id: string; title?: string; updated_at?: string; messages?: { question?: string }[] }[] | null;
  /** On every link: the project cookie is shared between tabs. */
  projectId: string;
}) {
  const items = (threads ?? []).slice(0, RECENT_CHATS);
  if (items.length === 0) {
    return (
      <p data-testid="b-recent-chats-empty" style={{ margin: '6px 0 0', fontSize: 15, color: 'var(--dbx-text-tertiary)' }}>
        No conversations yet. Ask a question about this project and it will be waiting here next time.
      </p>
    );
  }
  return (
    <div data-testid="b-recent-chats">
      {items.map((thread) => (
        <Link
          key={thread.id}
          href={businessRoutes.thread(thread.id, projectId)}
          className="dbx-b-quiet"
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: 12,
            padding: '11px 0',
            borderBottom: '1px solid var(--dbx-border-default)',
            textDecoration: 'none',
            color: 'inherit',
          }}
        >
          <span style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 500, color: 'var(--dbx-text-primary)' }}>
            {threadTitle(thread)}
          </span>
          {thread.updated_at && (
            <span style={{ fontSize: 14, color: 'var(--dbx-text-tertiary)', flexShrink: 0 }}>
              {relativeDate(thread.updated_at)}
            </span>
          )}
        </Link>
      ))}
    </div>
  );
}

function NoFindingsYet({ insights }: { insights: FindingSet }) {
  // "Nothing here" and "nothing this build could read" are different answers,
  // and the second one must not send a reader off to run a discovery that has
  // already run.
  if (insights.unreadable > 0) {
    return (
      <EmptyState
        title="This project's findings could not be read"
        description={`The server returned ${count(insights.unreadable)} ${
          insights.unreadable === 1 ? 'finding' : 'findings'
        } this version of the dashboard could not open. Switch to the full view, or ask an administrator to check the deployment's versions.`}
        testId="b-home-unreadable"
      />
    );
  }
  return (
    <EmptyState
      title="Nothing has been found yet"
      description="When a learning session finishes, what it found and what to do about it will appear here."
      testId="b-home-empty"
    />
  );
}

function ProjectChooser({
  projects,
  loading,
  error,
  onPick,
  onRetry,
}: {
  projects: ProjectDoc[];
  loading: boolean;
  error: string | null;
  onPick: (id: string) => void;
  onRetry: () => void;
}) {
  // The failure first: a project list that could not be read never stops
  // "loading" — it is still unknown — so a skeleton here is a screen with
  // no way out, and this is the one screen with nothing else on it.
  if (error) return <InlineError message={error} onRetry={onRetry} testId="b-chooser-error" />;
  if (loading) return <LoadingBlocks rows={3} height={72} />;
  if (projects.length === 0) {
    // A project is started from here now (Can, 25 Dec): files or a data
    // source, and the workspace sets up the rest.
    return (
      <EmptyState
        title="No projects yet"
        description="Start one with a few Excel files or a data source. DecisionBox learns your work from it and your bots start writing to you."
        action={
          <Link href={businessRoutes.newProject} className="dbx-b-btn dbx-b-btn-primary" data-testid="b-chooser-new">
            New project
          </Link>
        }
        testId="b-chooser-empty"
      />
    );
  }
  return (
    <div data-testid="b-chooser">
      <PageHeader title="Choose a project" />
      <p style={{ margin: '-12px 0 16px', fontSize: 16, color: 'var(--dbx-text-secondary)' }}>
        Everything here is scoped to one project.
      </p>
      {projects.map((project) => (
        <button
          key={project.id}
          type="button"
          onClick={() => onPick(project.id)}
          data-testid={`b-chooser-${project.id}`}
          className="dbx-b-quiet"
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: 12,
            width: '100%',
            padding: '12px 0',
            border: 'none',
            borderBottom: '1px solid var(--dbx-border-default)',
            background: 'transparent',
            font: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <span style={{ fontSize: 17, fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{project.name}</span>
          <span style={{ fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>
            {projectSubtitle(project.domain, project.category) || toLabel(project.status || 'project')}
          </span>
        </button>
      ))}
    </div>
  );
}
