'use client';

// A new project: how do you want to start? (Can, 25 Dec 2026; his mockup,
// Codex's layout.) A file shows how it works in a few minutes; a data source
// shows what it can really do. Either way the project is made at once, as a
// draft the workspace sets up behind the scenes; the reader only gives it its
// data. The first project and every later one start here.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { IconCheck } from '@tabler/icons-react';
import { api, type ProviderMeta } from '@/lib/api';
import { useBusiness } from '@/components/business/BusinessProvider';
import { usePermissions } from '@/components/PermissionProvider';
import SetupFrame, { stepLabels } from '@/components/business/setup/SetupFrame';
import { InlineError, PageHeader, Panel } from '@/components/business/kit';
import { projectSetupApi, projectSources, type ProjectSetup, type SetupStart } from '@/lib/business/project-setup-api';
import { businessRoutes } from '@/lib/business/routes';
import { DEFAULT_LANGUAGE, languageOptionsFor, userProfileApi, MISSING } from '@/lib/user-profile-api';

export default function NewProjectPage() {
  const router = useRouter();
  const { projects, reloadProjects } = useBusiness();
  const { can, resolved } = usePermissions();
  const mayCreate = can('project.create', 'member') && can('project.edit', 'member');
  // Only once the reader's permissions are known: until then can() falls back.
  const mayDiscard = resolved && can('project.delete', 'admin');
  const [name, setName] = useState('');
  // What the findings are written in: the reader's own language when their
  // profile states one, English otherwise. Changeable before they choose.
  const [language, setLanguage] = useState(DEFAULT_LANGUAGE);
  const [sources, setSources] = useState<ProviderMeta[] | null>(null);
  const [unfinished, setUnfinished] = useState<ProjectSetup[]>([]);
  const [busy, setBusy] = useState<SetupStart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The unfinished project being asked about, and the one being thrown away.
  const [asking, setAsking] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState<string | null>(null);

  useEffect(() => {
    api.listWarehouseProviders().then(
      (list) => setSources(projectSources(list ?? [])),
      () => setSources([]),
    );
    projectSetupApi.unfinished().then(setUnfinished, () => setUnfinished([]));
    userProfileApi.get().then(
      (p) => {
        if (p !== MISSING && p.stated?.language) setLanguage(p.stated.language);
      },
      () => {},
    );
  }, []);

  // A name to start with; the reader can change it before choosing.
  const fallback = projects.length === 0 ? 'My first project' : `Project ${projects.length + 1}`;

  const start = (how: SetupStart, driver?: string) => {
    if (busy) return;
    setBusy(how);
    setError(null);
    projectSetupApi.create(name.trim() || fallback, how, language).then(
      ({ project_id }) => router.push(businessRoutes.projectSetup(project_id) + (driver ? `?source=${encodeURIComponent(driver)}` : '')),
      (e: Error) => {
        setError(e.message);
        setBusy(null);
      },
    );
  };

  // Someone who picked one way and changed their mind throws the half-made
  // project away and starts again. Only one that is waiting for its data or
  // has failed: a setup at work is left to finish.
  const discard = (projectId: string) => {
    setDiscarding(projectId);
    setError(null);
    setNotice(null);
    // Asked again now: another tab may have carried the setup on since this
    // page loaded, and then it is no longer a half-made project.
    projectSetupApi
      .get(projectId)
      .then((current) => {
        if (current.status === 'running' || current.status === 'done') {
          throw new Error('This project has carried on setting up since, so it was not discarded.');
        }
        return api.deleteProject(projectId);
      })
      .then(
      (res) => {
        setUnfinished((list) => list.filter((s) => s.project_id !== projectId));
        setAsking(null);
        setDiscarding(null);
        reloadProjects();
        if (res.secrets_skipped) {
          setNotice('Discarded, but its saved data source credentials could not be removed automatically. Check where this workspace keeps its secrets.');
        }
      },
      (e: Error) => {
        setError(e.message);
        setDiscarding(null);
      },
    );
  };

  return (
    <SetupFrame labels={stepLabels(null)} at={0}>
      <PageHeader
        testId="b-setup-start"
        title="How do you want to start?"
        description="A file shows you how it works in a few minutes. Your data sources show you what it can really do."
      />

      {unfinished.length > 0 && (
        <div data-testid="b-setup-unfinished" style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: 12, margin: '-12px 0 24px', fontSize: 14, color: 'var(--dbx-text-secondary)' }}>
          <span>Not finished yet:</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 20px' }}>
            {/* The latest three, newest first, as the workspace lists them. */}
            {unfinished.slice(0, 3).map((s) => (
              <span key={s.project_id} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <Link href={businessRoutes.projectSetup(s.project_id)} className="dbx-b-btn dbx-b-btn-link" style={{ height: 'auto', padding: 0 }}>
                  {s.name}
                </Link>
                {/* Two drafts can share a name; how each started tells them apart. */}
                <span>({startLabel(s.start)})</span>
                {mayDiscard && s.status !== 'running' && (asking === s.project_id ? (
                  <>
                    <span>Discard {s.name} ({startLabel(s.start)})?</span>
                    <button
                      type="button"
                      className="dbx-b-btn dbx-b-btn-link"
                      data-testid={`b-setup-discard-yes-${s.project_id}`}
                      disabled={discarding !== null}
                      onClick={() => discard(s.project_id)}
                      style={{ height: 'auto', padding: 0, color: 'var(--dbx-critical)' }}
                    >
                      {discarding === s.project_id ? 'Discarding…' : 'Discard'}
                    </button>
                    <button
                      type="button"
                      className="dbx-b-btn dbx-b-btn-link"
                      disabled={discarding !== null}
                      onClick={() => setAsking(null)}
                      style={{ height: 'auto', padding: 0, color: 'var(--dbx-text-secondary)' }}
                    >
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="dbx-b-btn dbx-b-btn-link"
                    data-testid={`b-setup-discard-${s.project_id}`}
                    aria-label={`Discard ${s.name}`}
                    onClick={() => setAsking(s.project_id)}
                    style={{ height: 'auto', padding: 0, color: 'var(--dbx-text-secondary)', fontWeight: 400 }}
                  >
                    Discard
                  </button>
                ))}
              </span>
            ))}
          </div>
        </div>
      )}

      {notice && (
        <p data-testid="b-setup-discard-notice" style={{ margin: '-12px 0 24px', fontSize: 14, color: 'var(--dbx-text-secondary)' }}>
          {notice}
        </p>
      )}
      {error && resolved && !mayCreate && (
        <div style={{ marginBottom: 16 }}>
          <InlineError message={error} testId="b-setup-start-error" />
        </div>
      )}

      {resolved && !mayCreate ? (
        <Panel testId="b-setup-not-allowed">
          <p style={{ margin: 0, fontSize: 14, color: 'var(--dbx-text-secondary)' }}>An admin of this workspace starts new projects.</p>
        </Panel>
      ) : (
        <>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '-8px 0 20px', fontSize: 14, color: 'var(--dbx-text-secondary)' }}>
            <span style={{ width: 96 }}>Project name</span>
            <input
              data-testid="b-setup-name"
              value={name}
              placeholder={fallback}
              onChange={(e) => setName(e.target.value)}
              maxLength={80}
              style={{ height: 36, minWidth: 0, width: 280, padding: '0 12px', border: '1px solid var(--dbx-border-strong)', borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-surface)', color: 'var(--dbx-text-primary)', font: 'inherit', fontSize: 14 }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 24px', fontSize: 14, color: 'var(--dbx-text-secondary)' }}>
            <span style={{ width: 96 }}>Language</span>
            <select
              data-testid="b-setup-language"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              style={{ height: 36, minWidth: 0, width: 280, padding: '0 8px', border: '1px solid var(--dbx-border-strong)', borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-surface)', color: 'var(--dbx-text-primary)', font: 'inherit', fontSize: 14 }}
            >
              {languageOptionsFor(language).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>

          {error && (
            <div style={{ marginBottom: 16 }}>
              <InlineError message={error} testId="b-setup-start-error" />
            </div>
          )}

          <div className="dbx-b-startgrid">
            <div className="dbx-b-panel dbx-b-startcard" data-testid="b-setup-files">
              <h2>Try it with an Excel file</h2>
              <p className="dbx-b-startlead">Nothing to set up and no one to ask.</p>
              <p style={{ margin: 0, fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
                Add a few Excel or CSV files, the ones you open most often. DecisionBox reads them, builds tables from them and checks them against their own totals.
              </p>
              <button
                type="button"
                className="dbx-b-btn dbx-b-btn-outline"
                data-testid="b-setup-files-go"
                disabled={busy !== null}
                onClick={() => start('files')}
                style={{ marginTop: 'auto', width: '100%' }}
              >
                {busy === 'files' ? 'Starting…' : 'Add files'}
              </button>
            </div>

            <div className="dbx-b-panel dbx-b-startcard" data-primary="" data-testid="b-setup-sources">
              <h2>Connect your data sources</h2>
              <p className="dbx-b-startlead">Read-only, with an account that you control.</p>
              <div className="dbx-b-sourcechips" data-testid="b-setup-source-chips">
                {(sources ?? []).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="dbx-b-btn dbx-b-btn-outline"
                    data-testid={`b-setup-source-${p.id}`}
                    disabled={busy !== null}
                    onClick={() => start('warehouse', p.id)}
                    style={{ fontWeight: 500 }}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
              <ul className="dbx-b-checklist">
                <li><IconCheck size={16} /> Create a read-only account with our script</li>
                <li><IconCheck size={16} /> Allow access through your firewall</li>
                <li><IconCheck size={16} /> Choose which tables the AI may see</li>
              </ul>
              <button
                type="button"
                className="dbx-b-btn dbx-b-btn-primary"
                data-testid="b-setup-sources-go"
                disabled={busy !== null}
                onClick={() => start('warehouse')}
                style={{ marginTop: 'auto', width: '100%' }}
              >
                {busy === 'warehouse' ? 'Starting…' : 'Connect a data source'}
              </button>
            </div>
          </div>

          <p style={{ margin: '20px 0 0', fontSize: 14, color: 'var(--dbx-text-secondary)' }}>
            You can do both: a data source can be added to a project later, in Settings. What DecisionBox learns from your data stays in this workspace.
          </p>
        </>
      )}
    </SetupFrame>
  );
}

function startLabel(start: SetupStart): string {
  return start === 'files' ? 'files' : 'data source';
}
