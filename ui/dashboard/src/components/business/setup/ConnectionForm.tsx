'use client';

// Tell us where it is (Can, 25 Dec 2026): only what has to be filled in, two
// to a row; the rest (port, SSL mode, a role, another way to sign in) under
// Advanced options. No test button: Connect checks that DecisionBox gets in
// and reads which schemas the account can see, saving nothing; Save tests
// the chosen schema and saves only if that passes. The row filter is not
// offered at all.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Select } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import {
  api, type ConfigField, type Project, type ProviderMeta, type TestConnectionResult, type WarehouseCandidate,
} from '@/lib/api';
import { buildDefaults, CredentialInput, DynamicField, isMultilineCredential } from '@/components/projects/WarehouseFormFields';
import { InlineError } from '@/components/business/kit';

/** Sources whose readable schemas DecisionBox can list: the schema is picked, not typed. */
export const SCHEMA_LIST_SOURCES = ['postgres', 'redshift', 'snowflake', 'mssql'];

export const CREDENTIAL_KEY = 'warehouse-credentials';

/**
 * What each source asks first, in order: where it is, then who signs in. The
 * password follows the username; the schema comes last; everything else is
 * under Advanced options. `need` adds fields a source marks optional only
 * because a connection string can stand in for them. `hint` is a short
 * placeholder where the field's own help would be too long for the form.
 */
export const SETUP_LAYOUT: Record<string, { first: string[]; need?: string[]; hint?: Record<string, string>; credential?: string; choices?: Record<string, string[]> }> = {
  snowflake: { first: ['account', 'warehouse', 'database', 'user'] },
  bigquery: { first: ['project_id'], hint: { dataset: 'sales, marketing' } },
  databricks: { first: ['host', 'http_path', 'catalog'] },
  redshift: { first: ['workgroup', 'database', 'region'], hint: { workgroup: 'For Redshift Serverless' }, credential: 'Access key' },
  postgres: { first: ['host', 'database', 'user'] },
  mssql: { first: ['host', 'database', 'user'], choices: { encrypt: ['true', 'false', 'strict'], trust_server_certificate: ['false', 'true'] } },
  oracle: { first: ['host', 'service_name', 'user'], need: ['host', 'user'], hint: { service_name: 'ORCLPDB1', dataset: 'The owner, e.g. HR' } },
  hana: { first: ['host', 'port', 'user'], need: ['host', 'user'], hint: { dataset: 'e.g. MY_APP' }, choices: { encrypt: ['true', 'false'], tls_skip_verify: ['false', 'true'] } },
  qlik: { first: ['tenant_url'], hint: { dataset: 'The ID in the app\'s address' } },
};

export interface ConnectionDetails {
  provider: string;
  config: Record<string, string>;
  authMethod: string;
  credential: string;
}

/** The sign-in a source starts on: the one the setup makes (a key pair), else the first one with something to type. */
export function startingAuth(meta: ProviderMeta, preset?: string): string {
  const methods = meta.auth_methods ?? [];
  if (preset && methods.some((m) => m.id === preset)) return preset;
  return (methods.find((m) => (m.fields ?? []).some((f) => f.type === 'credential')) ?? methods[0])?.id ?? '';
}

/** The details as the project stores them; the candidate a test or a save sends. */
export function toCandidate(d: ConnectionDetails): WarehouseCandidate {
  const datasets = (d.config['dataset'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rest = Object.fromEntries(Object.entries(d.config).filter(([k]) => k !== 'project_id' && k !== 'location' && k !== 'dataset'));
  return {
    warehouse: {
      provider: d.provider,
      project_id: d.config['project_id'] || '',
      datasets,
      location: d.config['location'] || '',
      config: { ...rest, ...(d.authMethod ? { auth_method: d.authMethod } : {}) },
    },
    ...(d.credential ? { credential: d.credential } : {}),
  };
}

/** A schema to start on: the one already typed, a source's usual one, or the only one. */
export function pickSchema(schemas: string[], current: string): string | null {
  if (current && schemas.includes(current)) return current;
  for (const usual of ['public', 'PUBLIC', 'dbo']) if (schemas.includes(usual)) return usual;
  return schemas.length === 1 ? schemas[0] : null;
}

/** The driver's message in plain words, for the cases people meet. Anything else is shown as it came. */
export function plainError(message: string, name: string): string {
  if (/password authentication failed|authentication failed|login failed|incorrect username or password|invalid (username|user name) or password|JWT token is invalid/i.test(message)) {
    return `DecisionBox could not sign in to ${name} with these details. Check the username and password.`;
  }
  if (/no such host|could not translate host|connection refused|i\/o timeout|timed out|timeout|network is unreachable|dial tcp/i.test(message)) {
    return `DecisionBox could not reach ${name} at this address. Check the host and port, and that the firewall lets DecisionBox in.`;
  }
  if (/database "?[^"]*"? does not exist|unknown database|cannot open database/i.test(message)) {
    return `${name} has no database by that name.`;
  }
  return message;
}

type Phase = 'details' | 'schema';

export default function ConnectionForm({
  projectId,
  meta,
  authPreset,
  onChange,
  onReached,
  onEdited,
  onSaved,
}: {
  projectId: string;
  meta: ProviderMeta;
  /** The sign-in the setup chose (Snowflake's key pair, already saved). */
  authPreset?: string;
  /** Every change, so the script can follow what is typed. */
  onChange?: (d: ConnectionDetails) => void;
  /** Connect got in; null again once the details change. */
  onReached?: (reached: boolean) => void;
  /** The details changed after a save: what was tested is no longer what is shown. */
  onEdited?: () => void;
  /** Saved, after a passing test: the test's result. */
  onSaved: (result: TestConnectionResult, project: Project) => void;
}) {
  const [details, setDetails] = useState<ConnectionDetails>(() => ({
    provider: meta.id,
    config: buildDefaults(meta.config_fields),
    authMethod: startingAuth(meta, authPreset),
    credential: '',
  }));
  const [hasSaved, setHasSaved] = useState(false);
  // The source the saved credential belongs to: another source's password is
  // never reused for this one.
  const [savedProvider, setSavedProvider] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [phase, setPhase] = useState<Phase>('details');
  const [schemas, setSchemas] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(false);
  // A row filter set elsewhere is not offered here, but is kept on save.
  const filter = useRef<{ filter_field?: string; filter_value?: string }>({});

  // What the project already has: a connection being edited again, or the
  // key pair the setup saved.
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    Promise.all([api.getProject(projectId), api.listSecrets(projectId).catch(() => [])]).then(([p, secrets]) => {
      setHasSaved((secrets ?? []).some((s) => s.key === CREDENTIAL_KEY));
      const wh = p.warehouse;
      setSavedProvider(wh?.provider || '');
      if (wh?.provider !== meta.id) return;
      filter.current = { filter_field: wh.filter_field, filter_value: wh.filter_value };
      const cfg: Record<string, string> = { ...buildDefaults(meta.config_fields), ...(wh.config || {}) };
      if (wh.datasets?.length) cfg['dataset'] = wh.datasets.join(', ');
      if (wh.project_id) cfg['project_id'] = wh.project_id;
      if (wh.location) cfg['location'] = wh.location;
      const auth = cfg['auth_method'] || startingAuth(meta, authPreset);
      delete cfg['auth_method'];
      setDetails({ provider: meta.id, config: cfg, authMethod: auth, credential: '' });
    }, () => undefined);
  }, [projectId, meta, authPreset]);

  useEffect(() => onChange?.(details), [details, onChange]);

  const listable = SCHEMA_LIST_SOURCES.includes(meta.id);
  const methods = meta.auth_methods ?? [];
  const method = methods.find((m) => m.id === details.authMethod);
  const methodFields = useMemo(() => method?.fields ?? [], [method]);
  const credField = methodFields.find((f) => f.type === 'credential');
  // The setup made this sign-in and saved it: nothing to type or choose.
  const presetDone = Boolean(authPreset && details.authMethod === authPreset && hasSaved);
  const credentialSaved = hasSaved && savedProvider === meta.id;
  // A connection string says where it is by itself: nothing else to fill in.
  const connString = /connection.?string|dsn/i.test(`${details.authMethod} ${credField?.label ?? ''}`);
  const configFields = useMemo(() => (connString ? [] : meta.config_fields), [connString, meta.config_fields]);

  const isSchema = (f: ConfigField) => f.key === 'dataset';
  // The schema is chosen after Connect where the source can list them.
  const schemaLater = listable && phase === 'details';
  const layout = SETUP_LAYOUT[meta.id];
  // Asked first, in the source's own order (where it is, then who signs in);
  // a source without a layout asks for its required fields. The schema has a
  // place of its own, below the rest.
  const asked = useMemo(() => {
    const fields = [...configFields, ...methodFields.filter((f) => f.type !== 'credential')].filter((f) => !isSchema(f));
    if (!layout) return fields.filter((f) => f.required);
    const first = layout.first.map((k) => fields.find((f) => f.key === k)).filter((f): f is ConfigField => Boolean(f));
    return [...first, ...fields.filter((f) => f.required && !layout.first.includes(f.key))];
  }, [configFields, methodFields, layout]);
  const optional = useMemo(
    () => [...configFields, ...methodFields.filter((f) => f.type !== 'credential')].filter((f) => !isSchema(f) && !asked.includes(f)),
    [configFields, methodFields, asked],
  );
  const required = useMemo(() => asked.filter((f) => f.required || layout?.need?.includes(f.key)), [asked, layout]);
  const schemaField = meta.config_fields.find(isSchema);
  const hinted = (f: ConfigField): ConfigField => ({
    ...f,
    description: '',
    required: f.required || Boolean(layout?.need?.includes(f.key)),
    placeholder: layout?.hint?.[f.key] ?? f.placeholder,
    // A setting with a few fixed values is chosen, not typed.
    ...(layout?.choices?.[f.key] && !f.options?.length
      ? { options: layout.choices[f.key].map((v) => ({ value: v, label: v === 'true' ? 'Yes' : v === 'false' ? 'No' : v })) }
      : {}),
  });

  // A change to where it is or how it signs in has to get in again before a
  // schema is chosen; choosing the schema itself changes nothing else.
  const set = (patch: Partial<ConnectionDetails>) => {
    setDetails((prev) => ({ ...prev, ...patch }));
    setError(null);
    onEdited?.();
    if (phase === 'schema' && listable) {
      setPhase('details');
      setSchemas(null);
      onReached?.(false);
    }
  };
  const setSchema = (value: string) => setDetails((prev) => ({ ...prev, config: { ...prev.config, dataset: value } }));
  const setField = (key: string, value: string) => (key === 'dataset' ? setSchema(value) : set({ config: { ...details.config, [key]: value } }));

  const missing = required.some((f) => !(details.config[f.key] || '').trim())
    || (credField?.required && !presetDone && !credentialSaved && !details.credential)
    || (methods.length > 0 && !details.authMethod);
  const schemaChosen = Boolean((details.config['dataset'] || '').trim());

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const got = await api.listWarehouseSchemas(projectId, toCandidate(details));
      if (!got.success) {
        setError(plainError(got.error || 'DecisionBox could not get in with these details.', meta.name));
        return;
      }
      onReached?.(true);
      setPhase('schema');
      if (got.supported === false) {
        setSchemas(null);
        return;
      }
      const list = got.schemas ?? [];
      setSchemas(list);
      if (list.length === 0) {
        setSchema('');
        setError('This account cannot read any schema. Check its grants: the script above gives the ones it needs.');
        return;
      }
      setSchema(pickSchema(list, (details.config['dataset'] || '').trim()) ?? '');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const candidate = toCandidate(details);
      const result = await api.testWarehouseCandidate(projectId, candidate);
      if (!result.success) {
        setError(`${plainError(result.error || 'The connection test did not pass.', meta.name)} Nothing was saved.`);
        return;
      }
      const project = await api.updateProject(projectId, {
        warehouse: {
          provider: candidate.warehouse.provider,
          project_id: candidate.warehouse.project_id || '',
          datasets: candidate.warehouse.datasets,
          location: candidate.warehouse.location || '',
          config: candidate.warehouse.config,
          ...filter.current,
        },
      } as Partial<Project>);
      setSavedProvider(meta.id);
      if (details.credential) {
        await api.setSecret(projectId, CREDENTIAL_KEY, details.credential);
        setHasSaved(true);
        setDetails((prev) => ({ ...prev, credential: '' }));
      }
      onSaved(result, project);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const showSchemaNow = !listable || phase === 'schema';
  const primaryIsConnect = listable && phase === 'details';
  const schemaOffered = !schemas || schemas.includes((details.config['dataset'] || '').trim());
  const primaryDisabled = busy || Boolean(missing) || (!primaryIsConnect && (!schemaChosen || !schemaOffered));
  const primaryLabel = primaryIsConnect ? (busy ? 'Connecting…' : 'Connect') : busy ? 'Saving…' : 'Save';

  const field = (f: ConfigField, wide = false) => (
    <div key={f.key} className={wide ? 'dbx-b-connectwide' : undefined}>
      <DynamicField field={hinted(f)} value={details.config[f.key] || ''} onChange={(v) => setField(f.key, v)} />
    </div>
  );

  return (
    <div className="dbx-b-settingsbody" data-testid="b-setup-form">
      <div className="dbx-b-connectgrid">
        {asked.map((f) => field(f))}
        {credField && !presetDone && (
          <div className={isMultilineCredential(credField) ? 'dbx-b-connectwide' : undefined}>
            <CredentialInput
              field={credField}
              label={layout?.credential ?? credField.label}
              value={details.credential}
              onChange={(credential) => set({ credential })}
              hasSavedCredential={credentialSaved}
              description={null}
            />
          </div>
        )}
        {showSchemaNow && schemaField && (
          <div className="dbx-b-connectwide" data-testid="b-setup-schema">
            {schemas ? (
              <Select
                label={schemaField.label}
                required
                placeholder="Choose a schema"
                description={schemas.length > 1 ? `${schemas.length} schemas this account can read.` : undefined}
                data={schemas}
                value={details.config['dataset'] || null}
                onChange={(v) => {
                  setSchema(v || '');
                  onEdited?.();
                }}
                searchable={schemas.length > 8}
                allowDeselect={false}
              />
            ) : (
              <DynamicField field={hinted(schemaField)} value={details.config['dataset'] || ''} onChange={(v) => setField('dataset', v)} />
            )}
          </div>
        )}
      </div>
      <p className="dbx-b-connectnote" data-testid="b-setup-form-note" style={{ marginTop: 8 }}>
        {[
          schemaLater ? 'You choose the schema once DecisionBox gets in.' : '',
          credField && !presetDone ? (credentialSaved ? 'What is saved is kept unless you type something new.' : 'Passwords and keys are stored encrypted.') : '',
        ].filter(Boolean).join(' ')}
      </p>

      {(optional.length > 0 || (methods.length > 1 && !authPreset)) && (
        <>
          <button type="button" className="dbx-b-advanced" aria-expanded={advanced} data-testid="b-setup-advanced" onClick={() => setAdvanced((v) => !v)}>
            {advanced ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
            Advanced options
          </button>
          {advanced && (
            <div className="dbx-b-connectgrid" data-testid="b-setup-advanced-fields">
              {methods.length > 1 && !authPreset && (
                <div>
                  <Select
                    label="Sign in with"
                    data={methods.map((m) => ({ value: m.id, label: m.name }))}
                    value={details.authMethod}
                    onChange={(v) => set({ authMethod: v || '', credential: '' })}
                    allowDeselect={false}
                  />
                </div>
              )}
              {/* A text area (a certificate) takes a whole row, after the rest. */}
              {optional.filter((f) => f.type !== 'textarea' && !/PEM/.test(f.label)).map((f) => field(f))}
              {optional.filter((f) => f.type === 'textarea' || /PEM/.test(f.label)).map((f) => field(f, true))}
            </div>
          )}
        </>
      )}

      {error && (
        <div style={{ marginTop: 16 }}>
          <InlineError message={error} testId="b-setup-form-error" />
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
        <button
          type="button"
          className="dbx-b-btn dbx-b-btn-primary"
          data-testid="b-setup-connect-btn"
          disabled={primaryDisabled}
          onClick={() => void (primaryIsConnect ? connect() : save())}
          style={{ minWidth: 120 }}
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  );
}
