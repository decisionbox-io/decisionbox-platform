'use client';

import type { ReactNode } from 'react';
import { Alert, PasswordInput, Select, Stack, Text, TextInput, Textarea } from '@mantine/core';
import { ConfigField, ProviderMeta } from '@/lib/api';

export interface WarehouseFormState {
  provider: string;
  config: Record<string, string>;
  authMethod: string;
  credential: string;
  filterField: string;
  filterValue: string;
}

export function emptyWarehouseFormState(): WarehouseFormState {
  return { provider: '', config: {}, authMethod: '', credential: '', filterField: '', filterValue: '' };
}

export function buildDefaults(fields: ConfigField[]): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const f of fields) {
    if (f.default) defaults[f.key] = f.default;
  }
  return defaults;
}

export function DynamicField({ field, value, onChange }: { field: ConfigField; value: string; onChange: (v: string) => void }) {
  // A field with a fixed set of values (an SSL mode) is chosen, not typed.
  if (field.options?.length && !field.free_text) {
    return (
      <Select
        label={field.label}
        required={field.required}
        description={field.description}
        data={field.options.map((o) => ({ value: o.value, label: o.label || o.value }))}
        value={value || null}
        onChange={(v) => onChange(v || '')}
        allowDeselect={false}
      />
    );
  }
  if (field.type === 'textarea') {
    return (
      <Textarea
        label={field.label}
        required={field.required}
        placeholder={field.placeholder || field.default}
        description={field.description}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        minRows={6}
        autosize
        styles={{ input: { fontFamily: 'monospace', fontSize: '13px' } }}
      />
    );
  }
  return (
    <TextInput
      label={field.label}
      required={field.required}
      placeholder={field.placeholder || field.default}
      description={field.description}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

interface Props {
  providers: ProviderMeta[];
  value: WarehouseFormState;
  onChange: (next: WarehouseFormState) => void;
  /** When true, the credential textarea label says "Update <X>" and a hint
   *  about leaving the field empty to keep the saved value is appended.
   *  Used by the settings/wizard variants where a credential may already
   *  be persisted. */
  hasSavedCredential?: boolean;
  /** Rendered in place of the three-legged notice below, for a caller that
   *  can offer the authorization here rather than after the save. The notice
   *  is the honest answer only where nothing else is on offer, so a caller
   *  that has something better passes it and this one steps aside. */
  authorizationSlot?: ReactNode;
}

// WarehouseFormFields renders the warehouse provider selector and all
// provider-driven fields (config, auth method, auth fields, credential).
// The row filter (filter_field / filter_value) is no longer offered here: the
// form keeps whatever a data source already has and saves it back unchanged.
// It is fully controlled — the parent owns `value` and reacts
// to `onChange` events. Used by:
//   - projects/new/page.tsx       (Step 2 of the new-project wizard)
//   - WarehouseConfigPanel.tsx    (settings tab + plugin-overlaid wizards)
export function WarehouseFormFields({ providers, value, onChange, hasSavedCredential, authorizationSlot }: Props) {
  const selected = providers.find((p) => p.id === value.provider);
  const authMethods = selected?.auth_methods || [];
  const selectedAuth = authMethods.find((m) => m.id === value.authMethod);
  const authFields = selectedAuth?.fields || [];
  const authCredField = authFields.find((f) => f.type === 'credential');
  const authConfigFields = authFields.filter((f) => f.type !== 'credential');
  // A three-legged method has no fields, because its credential is the grant a
  // consent screen produces rather than anything a person can type. Rendering
  // the form for it would show an empty box and a Save button, and saving
  // would attach a data source that cannot authenticate — with no error, since
  // nothing was left blank. Say so instead, or let the caller put its own
  // authorization affordance there via authorizationSlot.
  const isAuthorizationCode = selectedAuth?.flow === 'authorization_code';

  const setProvider = (id: string) => {
    const prov = providers.find((p) => p.id === id);
    onChange({
      ...value,
      provider: id,
      config: prov ? buildDefaults(prov.config_fields) : {},
      authMethod: prov?.auth_methods?.length === 1 ? prov.auth_methods[0].id : '',
      credential: '',
    });
  };

  const setConfigField = (key: string, val: string) => {
    onChange({ ...value, config: { ...value.config, [key]: val } });
  };

  return (
    <Stack>
      <Select
        label="Warehouse Provider"
        required
        placeholder="Select warehouse"
        data={providers.map((p) => ({ value: p.id, label: p.name }))}
        value={value.provider}
        onChange={(v) => setProvider(v || '')}
      />
      {selected?.description && <Text size="xs" c="dimmed">{selected.description}</Text>}

      {selected?.config_fields.map((field) => (
        <DynamicField
          key={field.key}
          field={field}
          value={value.config[field.key] || ''}
          onChange={(val) => setConfigField(field.key, val)}
        />
      ))}

      {authMethods.length > 0 && (
        <Select
          key={`auth-${value.provider}`}
          label="Authentication"
          required
          placeholder="Select auth method"
          data={authMethods.map((m) => ({ value: m.id, label: m.name }))}
          value={value.authMethod}
          onChange={(v) => onChange({ ...value, authMethod: v || '', credential: '' })}
        />
      )}

      {selectedAuth?.description && <Text size="xs" c="dimmed">{selectedAuth.description}</Text>}

      {isAuthorizationCode && (authorizationSlot ?? (
        <Alert color="blue" variant="light">
          <Text size="sm">
            This method has no credential to enter: you authorize {selected?.name || 'the provider'} by
            signing in with it, which is done from the data source itself once it has been saved.
          </Text>
        </Alert>
      ))}

      {!isAuthorizationCode && authConfigFields.map((field) => (
        <DynamicField
          key={field.key}
          field={field}
          value={value.config[field.key] || ''}
          onChange={(val) => setConfigField(field.key, val)}
        />
      ))}

      {!isAuthorizationCode && authCredField && (
        <CredentialInput
          field={authCredField}
          value={value.credential}
          onChange={(credential) => onChange({ ...value, credential })}
          hasSavedCredential={hasSavedCredential}
        />
      )}
    </Stack>
  );
}

/** A credential is one line (a password, a token, a connection string) unless
 *  it is a key file: a JSON service-account key or a PEM private key. */
export function isMultilineCredential(field: ConfigField): boolean {
  return /json|pem|private key|key file|BEGIN/i.test(`${field.label} ${field.placeholder || ''}`);
}

// CredentialInput is the credential box: a real password field for a one-line
// secret, a monospace text area for a key file.
export function CredentialInput({ field, value, onChange, hasSavedCredential, label, description: given }: {
  field: ConfigField;
  value: string;
  onChange: (v: string) => void;
  hasSavedCredential?: boolean;
  label?: string;
  /** Replaces the hint under the label; null shows none (a host that says it elsewhere). */
  description?: string | null;
}) {
  const shown = label ?? (hasSavedCredential ? `Update ${field.label}` : field.label);
  const description = given === null ? '' : given ?? (field.description || '') + (hasSavedCredential ? ' Stored encrypted. Leave empty to keep current.' : ' Stored encrypted.');
  const required = field.required && !hasSavedCredential;
  if (isMultilineCredential(field)) {
    return (
      <Textarea
        label={shown}
        required={required}
        placeholder={field.placeholder || `Enter ${field.label.toLowerCase()}`}
        description={description.trim() || undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        minRows={3}
        autosize
        styles={{ input: { fontFamily: 'monospace', fontSize: '13px' } }}
      />
    );
  }
  return (
    <PasswordInput
      label={shown}
      required={required}
      placeholder={hasSavedCredential ? 'Saved' : field.placeholder || undefined}
      description={description.trim() || undefined}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      autoComplete="new-password"
    />
  );
}
