'use client';

// Connect a data source, read-only (Can, 25 Dec 2026: keep it as in his
// mockup, for the sources we have; Codex's layout). The sources down the
// left; in the middle, the script that makes a read-only account there, then
// where it is (ConnectionForm: Connect, pick the schema, Save, which tests
// before it saves); on the right, the test, choosing the tables (a popup,
// only if wanted), and the steps to send to a colleague. Continue hands the
// project to the workspace, which sets the rest up behind the scenes.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Modal } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconCopy, IconMail, IconX } from '@tabler/icons-react';
import { api, type ProviderMeta, type TestConnectionResult } from '@/lib/api';
import DiscoveryScopePanel from '@/components/projects/DiscoveryScopePanel';
import { discoveryScopeApi } from '@/lib/discovery-scope-api';
import { BackLink, InlineError, LoadingBlocks, Panel } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import ConnectionForm, { plainError, type ConnectionDetails } from './ConnectionForm';
import { KEY_PAIR_SOURCES, projectSetupApi, projectSources, type ProjectSetup } from '@/lib/business/project-setup-api';
import { setupScript } from '@/lib/business/setup-scripts';

/** A mail to a colleague with the steps: the script and what to send back. Never a credential. */
export function colleagueMail(name: string, script: string, fields: string[], egressIps: string[] = []): string {
  const subject = `Connecting ${name} to DecisionBox, read-only`;
  const body = [
    `Could you make a read-only account for DecisionBox in ${name}? This is the script:`,
    '',
    script,
    '',
    ...(egressIps.length ? [`If it sits behind a firewall, please let DecisionBox in from ${egressIps.join(', ')}.`, ''] : []),
    `Then send me ${fields.length ? fields.join(', ') : 'where it is'}, so I can finish connecting it.`,
  ].join('\n');
  return `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export default function ConnectStep({
  projectId,
  source,
  egressIps,
  onStarted,
}: {
  projectId: string;
  source: string | null;
  /** Our addresses, for the customer's firewall; none where they are not fixed. */
  egressIps: string[];
  onStarted: (s: ProjectSetup) => void;
}) {
  const [sources, setSources] = useState<ProviderMeta[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(source);
  const [form, setForm] = useState<ConnectionDetails | null>(null);
  const [reached, setReached] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  // Edited since the last save: Continue waits for the new details to save.
  const [stale, setStale] = useState(false);
  // Counts the saves: the table list is read again after each.
  const [saves, setSaves] = useState(0);
  const saved = saves > 0;
  const [listing, setListing] = useState<{ key: number; all: string[]; unlisted: string[]; error: string | null } | null>(null);
  const tables = listing && listing.key === saves ? listing : null;
  const [copied, setCopied] = useState(false);
  // The public half of the key pair the workspace made, for a source that
  // signs in with one; the private half is already in the project's secrets.
  const [keys, setKeys] = useState<Record<string, string>>({});
  // The connection test that let the save through: reached and signed in,
  // and whether it could write. How many tables it reads is asked after.
  const [test, setTest] = useState<{ key: number; result: TestConnectionResult } | null>(null);
  const tested = test && test.key === saves ? test.result : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The source the project is already saved on, if any.
  const [savedOn, setSavedOn] = useState<string | null>(null);
  // Choose which tables was opened: "all N tables" may no longer be true.
  const [scopeTouched, setScopeTouched] = useState(false);

  useEffect(() => {
    api.getProject(projectId).then(
      (p) => setSavedOn(p.warehouse?.provider || ''),
      () => setSavedOn(''),
    );
  }, [projectId]);

  useEffect(() => {
    api.listWarehouseProviders().then(
      (list) => {
        const usable = projectSources(list ?? []);
        setSources(usable);
        setChosen((c) => (c && usable.some((p) => p.id === c) ? c : usable[0]?.id ?? null));
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  const meta = sources?.find((p) => p.id === chosen) ?? null;
  const keyAuth = meta ? KEY_PAIR_SOURCES[meta.id] : undefined;
  const publicKey = meta ? keys[meta.id] : undefined;
  // A source that signs in with a key pair can't take the place of another
  // the project is already saved on: say which, and where to finish it.
  const savedName = savedOn ? (sources?.find((p) => p.id === savedOn)?.name ?? savedOn) : null;
  const elsewhere = Boolean(meta && keyAuth && savedOn && savedOn !== meta.id);

  // A source that signs in with a key pair gets one as soon as it is chosen,
  // so its script is ready to run. Asked again, the workspace answers with
  // the same key.
  useEffect(() => {
    if (!meta || !keyAuth || keys[meta.id] || savedOn === null || elsewhere) return;
    let live = true;
    const id = meta.id;
    projectSetupApi.keypair(projectId).then(
      (k) => live && setKeys((prev) => ({ ...prev, [id]: k.public_key })),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [meta, keyAuth, keys, projectId, savedOn, elsewhere]);
  const script = useMemo(
    () =>
      meta
        ? setupScript(meta.id, meta.name, {
            publicKey,
            // Each source keeps its schema under `dataset`.
            database: form?.config['database'] || form?.config['catalog'],
            schema: form?.config['dataset'],
            warehouse: form?.config['warehouse'],
          })
        : null,
    [meta, form, publicKey],
  );

  // The tables it can read, once the source is saved: what Choose tables picks from.
  useEffect(() => {
    if (!saves) return;
    let live = true;
    discoveryScopeApi.listAvailableTables(projectId, undefined, 'warehouse').then(
      (got) => live && setListing({ key: saves, all: got.tables, unlisted: got.unlistedDatasets, error: null }),
      (e: Error) => live && setListing({ key: saves, all: [], unlisted: [], error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [saves, projectId]);

  const onFormChange = useCallback((f: ConnectionDetails) => setForm(f), []);
  const onEdited = useCallback(() => setStale(true), []);
  const onSaved = useCallback(
    (result: TestConnectionResult) => {
      setTest({ key: saves + 1, result });
      setSaves(saves + 1);
      setStale(false);
    },
    [saves],
  );

  const copy = () => {
    if (!script) return;
    void navigator.clipboard?.writeText(script.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const goOn = () => {
    setBusy(true);
    setError(null);
    projectSetupApi.start(projectId).then(onStarted, (e: Error) => {
      setError(e.message);
      setBusy(false);
    });
  };

  if (!sources) return error ? <InlineError message={error} testId="b-setup-connect-error" /> : <LoadingBlocks rows={2} height={160} />;

  return (
    <>
    <div className="dbx-b-setupback">
      <BackLink href={businessRoutes.newProject} testId="b-setup-back">Back</BackLink>
    </div>
    <div className="dbx-b-connect" data-testid="b-setup-connect">
      <nav className="dbx-b-connectrail" aria-label="Data source">
        <div className="dbx-b-connectrail-title">Data source</div>
        {sources.map((p) => (
          <button
            key={p.id}
            type="button"
            data-testid={`b-setup-rail-${p.id}`}
            aria-current={p.id === chosen ? 'true' : undefined}
            className="dbx-b-connectrow"
            onClick={() => {
              setChosen(p.id);
              setSaves(0);
              setReached(false);
              setStale(false);
              setError(null);
            }}
          >
            {p.name}
          </button>
        ))}
      </nav>

      <div className="dbx-b-connectmain">
        <h1 className="dbx-b-title" style={{ margin: '0 0 16px', fontSize: 28, lineHeight: '34px' }}>
          {/* A non-breaking hyphen: the line never breaks inside "read-only". */}
          Connect {meta?.name ?? 'a data source'}, read‑only
        </h1>
        <p className="dbx-b-connectnote" data-testid="b-setup-once" style={{ margin: '-8px 0 16px' }}>
          You only do this once. If a colleague looks after this, send them the steps.
        </p>

        {script && (
          <section data-testid="b-setup-script">
            <h2 className="dbx-b-connecth">1. {script.where}</h2>
            <div className="dbx-b-code">
              <pre>{script.text}</pre>
              <button type="button" className="dbx-b-codecopy" aria-label={copied ? 'Copied' : 'Copy'} title={copied ? 'Copied' : 'Copy'} onClick={copy} data-testid="b-setup-script-copy">
                {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
              </button>
            </div>
            <p className="dbx-b-connectnote">{script.note}</p>
          </section>
        )}

        <section>
          <h2 className="dbx-b-connecth">{script ? '2. Enter the connection details' : '1. Enter the connection details'}</h2>
          {elsewhere && (
            <InlineError
              message={`This project is already connected to ${savedName}. Choose ${savedName} on the left to finish setting it up.`}
              testId="b-setup-elsewhere"
            />
          )}
          {meta && !elsewhere && (!keyAuth || publicKey) && (
            <ConnectionForm
              // Read again once the key pair is made, so the form knows its
              // private half is saved.
              key={`${meta.id}:${publicKey ? 'key' : ''}`}
              projectId={projectId}
              meta={meta}
              authPreset={keyAuth}
              egressIps={egressIps}
              onChange={onFormChange}
              onReached={setReached}
              onEdited={onEdited}
              onSaved={onSaved}
            />
          )}
        </section>
      </div>

      <aside className="dbx-b-connectside">
        <Panel testId="b-setup-test">
          <h2 className="dbx-b-connecth" style={{ marginTop: 0 }}>{script ? '3.' : '2.'} Connection test</h2>
          {!saved && !reached ? (
            <p className="dbx-b-connectnote" style={{ margin: 0 }}>Enter the details and click Connect. When the test passes, click Continue and your bots start learning.</p>
          ) : !saved ? (
            <>
              <ul className="dbx-b-testrows">
                <TestRow label="Reached and signed in" state="ok" value="Passed" testId="b-setup-test-reach" />
              </ul>
              <p className="dbx-b-connectnote" style={{ margin: 0 }}>Choose a schema and click Save. We then check what we can read.</p>
            </>
          ) : (
            <ul className="dbx-b-testrows">
              <TestRow
                label="Reached and signed in"
                state={!tested ? 'wait' : tested.success ? 'ok' : 'bad'}
                value={!tested ? 'Testing…' : tested.success ? 'Passed' : 'Failed'}
                detail={tested && !tested.success ? plainError(tested.error || '', meta?.name ?? 'the source', egressIps) : undefined}
                testId="b-setup-test-reach"
              />
              <TestRow
                label="Can read tables"
                state={!tables ? 'wait' : tables.error ? 'bad' : 'ok'}
                value={!tables ? 'Reading…' : tables.error ? 'Failed' : `${tables.all.length} ${tables.all.length === 1 ? 'table' : 'tables'}`}
                // The list's own words: its failure is often not the connection.
                detail={tables?.error ?? undefined}
                testId="b-setup-test-tables"
              />
              <TestRow
                label="Can't write or delete"
                state={!tested || !tested.success ? 'wait' : writeState(tested)}
                value={!tested || !tested.success ? '—' : writeValue(tested)}
                detail={tested?.success ? writeDetail(tested, meta?.name ?? 'the source') : undefined}
                testId="b-setup-test-write"
              />
            </ul>
          )}
          {error && (
            <div style={{ marginTop: 12 }}>
              <InlineError message={error} testId="b-setup-connect-error" />
            </div>
          )}
          {saved && tables && !tables.error && (
            <div data-testid="b-setup-tables-next" style={{ marginTop: 12 }}>
              <p className="dbx-b-connectnote" style={{ margin: 0 }}>
                {!scopeTouched && `Your bots will use all ${tables.all.length} ${tables.all.length === 1 ? 'table' : 'tables'}. `}
                <button
                  type="button"
                  className="dbx-b-btn dbx-b-btn-link"
                  data-testid="b-setup-choose-tables"
                  onClick={() => {
                    setScopeOpen(true);
                    setScopeTouched(true);
                  }}
                  style={{ display: 'inline', height: 'auto', padding: 0 }}
                >
                  Choose which tables
                </button>
              </p>
              <p className="dbx-b-connectnote" style={{ margin: '8px 0 0' }}>Click Continue and your bots start learning.</p>
            </div>
          )}
          {saved && stale && (
            <p className="dbx-b-connectnote" data-testid="b-setup-stale" style={{ marginTop: 12 }}>Save again to use the new details.</p>
          )}
          <button type="button" className="dbx-b-btn dbx-b-btn-primary" data-testid="b-setup-continue" disabled={!saved || stale || busy || !tested?.success || !tables || Boolean(tables.error)} onClick={goOn} style={{ width: '100%', marginTop: 16 }}>
            {busy ? 'Starting…' : 'Continue'}
          </button>
          {script && meta && (
            <a
              className="dbx-b-btn dbx-b-btn-link"
              data-testid="b-setup-colleague"
              href={colleagueMail(meta.name, script.text, (meta.config_fields ?? []).filter((f) => f.required).map((f) => f.label.toLowerCase()), egressIps)}
              style={{ display: 'flex', justifyContent: 'center', gap: 6, marginTop: 12 }}
            >
              <IconMail size={16} /> Send these steps to a colleague
            </a>
          )}
        </Panel>
      </aside>

      {/* In the page's own tree, so the business view's colours reach it. */}
      <Modal
        opened={scopeOpen && Boolean(tables && !tables.error)}
        onClose={() => setScopeOpen(false)}
        title="Choose which tables your bots can use"
        size={640}
        withinPortal={false}
        centered
      >
        <div className="dbx-b-settingsbody dbx-b-scopemodal" data-testid="b-setup-scope">
          {tables && (
            <DiscoveryScopePanel projectId={projectId} allTables={tables.all} unlistedDatasets={tables.unlisted} canEdit plain />
          )}
        </div>
      </Modal>
    </div>
    </>
  );
}

type RowState = 'ok' | 'bad' | 'warn' | 'wait';

function TestRow({ label, state, value, detail, testId }: { label: string; state: RowState; value: string; detail?: string; testId: string }) {
  const color = state === 'ok' ? 'var(--dbx-positive)' : state === 'bad' ? 'var(--dbx-critical)' : state === 'warn' ? 'var(--dbx-caution)' : 'var(--dbx-text-tertiary)';
  return (
    <li data-testid={testId} data-state={state}>
      <span>{label}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color, fontWeight: 600 }}>
        {state === 'ok' && <IconCheck size={16} />}
        {state === 'bad' && <IconX size={16} />}
        {state === 'warn' && <IconAlertTriangle size={16} />}
        {value}
      </span>
      {detail && <p>{detail}</p>}
    </li>
  );
}

/** The write row, from the account's own grants: checked, never tried. */
function writeState(r: TestConnectionResult): RowState {
  const a = r.write_access?.access;
  return a === 'none' ? 'ok' : a === 'write' ? 'bad' : 'warn';
}

function writeValue(r: TestConnectionResult): string {
  const a = r.write_access?.access;
  return a === 'none' ? 'Confirmed' : a === 'write' ? 'It can write' : 'Not checked';
}

function writeDetail(r: TestConnectionResult, name: string): string {
  const a = r.write_access?.access;
  if (a === 'none') return 'This account can read your data and nothing else. We checked its permissions and didn’t change anything.';
  if (a === 'write') return `Its grants allow ${(r.write_access?.found ?? []).join(', ') || 'changes'}. Use a read-only account, such as the one the script makes.`;
  return `${name} does not let us read its grants. Use a read-only account, such as the one the script makes.`;
}
