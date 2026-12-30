'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  FileButton,
  Group,
  Loader,
  Radio,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { IconAlertCircle, IconCheck, IconUpload } from '@tabler/icons-react';
import {
  ProviderAuthMethod,
  ProviderConfigField,
  ProviderConfigPayload,
  ProviderSchema,
  testProviderConnection,
} from '@/lib/finetuning-api';

interface Props {
  // Schema fetched from /api/finetuning/provider-schemas/{provider}.
  // The form re-renders entirely from this — every field, every
  // auth method, every label / description comes from the server.
  schema: ProviderSchema;
  // Initial plaintext values (project_id, location, bucket, etc.).
  // Empty map on create; pre-filled from Job.ProviderConfig.fields
  // on edit.
  values: Record<string, string>;
  // Initial auth method ID. Empty on create; copied from
  // Job.ProviderConfig.auth_method on edit.
  authMethod: string;
  // storedCredentialAuthMethod is the auth method ID for which a
  // credential is currently stored in the secret store. The form
  // shows a "Stored" badge and emits `credential_already_stored:
  // true` only when the active auth method EQUALS this value. If
  // the operator switches to a different auth method that also
  // needs a credential, they must re-upload — the stored credential
  // belongs to a different method's shape.
  storedCredentialAuthMethod?: string;
  // Called every time any field, auth method, or credential blob
  // changes. The caller persists nothing on its own — when the
  // operator submits the create / patch action, the caller pulls the
  // latest values from this callback.
  onChange: (payload: ProviderConfigPayload) => void;
}

// findCredentialField returns the credential-typed field on an
// auth method (there's at most one in practice), or null when the
// method needs no credential.
function findCredentialField(method?: ProviderAuthMethod): ProviderConfigField | null {
  if (!method) return null;
  for (const f of method.fields) {
    if (f.type === 'credential') return f;
  }
  return null;
}

// applyDefaults seeds the value map with each field's Default —
// both the schema-level common fields AND the active auth-method's
// non-credential fields — so a blank Required field is rendered
// with its default already filled in. Mirrors the server-side
// validator's defaulting in providerconfig.Validate.
function applyDefaults(
  schema: ProviderSchema,
  current: Record<string, string>,
  authMethodID?: string,
): Record<string, string> {
  const out: Record<string, string> = { ...current };
  const seed = (fields: ProviderConfigField[]) => {
    for (const f of fields) {
      if (f.type === 'credential') continue;
      if (out[f.key] === undefined || out[f.key] === '') {
        if (f.default) out[f.key] = f.default;
      }
    }
  };
  seed(schema.fields);
  if (authMethodID) {
    const method = schema.auth_methods.find((m) => m.id === authMethodID);
    if (method) seed(method.fields);
  }
  return out;
}

export function ProviderConfigForm({
  schema,
  values: initialValues,
  authMethod: initialAuthMethod,
  storedCredentialAuthMethod = '',
  onChange,
}: Props) {
  const initialMethod = initialAuthMethod || schema.auth_methods[0]?.id || '';
  const [fields, setFields] = useState<Record<string, string>>(
    () => applyDefaults(schema, initialValues, initialMethod),
  );
  const [authMethod, setAuthMethod] = useState<string>(initialMethod);
  const [credentialBlob, setCredentialBlob] = useState<string>('');
  const [credentialFilename, setCredentialFilename] = useState<string>('');
  const [testing, setTesting] = useState<boolean>(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; error?: string } | null>(null);
  // fileError surfaces a credential upload that failed to read.
  // FileReader can reject (corrupt file, permission revoked
  // mid-read, browser quota hit). Without explicit handling the
  // form would silently keep its prior credentialBlob — confusing
  // the operator into thinking the new file was accepted.
  const [fileError, setFileError] = useState<string | null>(null);

  const activeAuthMethod = useMemo<ProviderAuthMethod | undefined>(
    () => schema.auth_methods.find((m) => m.id === authMethod),
    [schema, authMethod],
  );
  const credentialField = findCredentialField(activeAuthMethod);

  // Emit the rendered defaults to the parent on first paint so the
  // parent's state matches what the user actually sees. Without
  // this, a wizard that gates its "Continue" button on
  // providerConfig.auth_method would block submission even though
  // the form clearly shows an auth method selected — the form had
  // picked schema.auth_methods[0] as a default but never told the
  // parent.
  //
  // Only on mount: initialValues / initialAuthMethod are uncontrolled
  // props (the useState above only consumes them once), so re-firing
  // on prop change would emit stale local state. The ref captures
  // the latest onChange closure without putting it in the deps array.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    const credentialPreserved =
      storedCredentialAuthMethod !== '' &&
      storedCredentialAuthMethod === authMethod;
    onChangeRef.current({
      fields,
      auth_method: authMethod,
      credential_already_stored: credentialPreserved,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // emit pushes the current state through the onChange callback.
  // credential_already_stored is true ONLY when the active auth
  // method equals the one whose credential is stored AND the
  // operator hasn't started typing a replacement — switching to a
  // different credential-bearing method requires a fresh upload,
  // and an empty blob with a never-matched method must NOT pass
  // the credential gate.
  const emit = useCallback(
    (
      nextFields: Record<string, string>,
      nextAuth: string,
      nextBlob: string,
    ) => {
      const credentialPreserved =
        nextBlob === '' &&
        storedCredentialAuthMethod !== '' &&
        storedCredentialAuthMethod === nextAuth;
      const payload: ProviderConfigPayload = {
        fields: nextFields,
        auth_method: nextAuth,
        credential_already_stored: credentialPreserved,
      };
      if (nextBlob !== '') payload.credential_blob = nextBlob;
      onChange(payload);
    },
    [storedCredentialAuthMethod, onChange],
  );

  const updateField = (key: string, value: string) => {
    const next = { ...fields, [key]: value };
    setFields(next);
    emit(next, authMethod, credentialBlob);
  };

  const updateAuthMethod = (next: string) => {
    setAuthMethod(next);
    // Seed defaults from the newly active auth method's non-
    // credential fields too — otherwise a method that declares
    // its own Default-bearing fields renders blanks until the
    // user edits.
    const refreshed = applyDefaults(schema, fields, next);
    setFields(refreshed);
    // Clear the credential blob when the method changes — the
    // credential shape is method-specific.
    setCredentialBlob('');
    setCredentialFilename('');
    emit(refreshed, next, '');
  };

  const updateCredentialBlob = (next: string, filename = '') => {
    setCredentialBlob(next);
    setCredentialFilename(filename);
    emit(fields, authMethod, next);
  };

  const handleFile = (file: File | null) => {
    if (!file) {
      updateCredentialBlob('', '');
      setFileError(null);
      return;
    }
    setFileError(null);
    file
      .text()
      .then((content) => updateCredentialBlob(content, file.name))
      .catch((err: unknown) => {
        // Clear any partially-read state so the form doesn't think
        // a credential is queued when it isn't, and surface the
        // failure so the operator knows to retry.
        updateCredentialBlob('', '');
        const message =
          err instanceof Error ? err.message : 'Could not read file';
        setFileError(`Failed to read ${file.name}: ${message}`);
      });
  };

  const renderField = (field: ProviderConfigField, value: string, onUpdate: (v: string) => void) => {
    if (field.type === 'select') {
      return (
        <Select
          key={field.key}
          label={field.label}
          description={field.description}
          required={field.required}
          data={(field.options ?? []).map((o) => ({ value: o, label: o }))}
          value={value || null}
          placeholder={field.placeholder}
          onChange={(v) => onUpdate(v ?? '')}
        />
      );
    }
    return (
      <TextInput
        key={field.key}
        label={field.label}
        description={field.description}
        required={field.required}
        value={value}
        placeholder={field.placeholder}
        onChange={(e) => onUpdate(e.currentTarget.value)}
      />
    );
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const credentialPreserved =
        credentialBlob === '' &&
        storedCredentialAuthMethod !== '' &&
        storedCredentialAuthMethod === authMethod;
      const payload: ProviderConfigPayload = {
        fields,
        auth_method: authMethod,
        credential_already_stored: credentialPreserved,
      };
      if (credentialBlob !== '') payload.credential_blob = credentialBlob;
      const result = await testProviderConnection(schema.provider, payload);
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : 'Connection test failed',
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Stack gap="md">
      <Title order={4}>{schema.display_name} configuration</Title>

      {schema.fields.map((f) =>
        renderField(f, fields[f.key] ?? '', (v) => updateField(f.key, v)),
      )}

      {schema.auth_methods.length > 0 && (
        <Stack gap="xs">
          <Text size="sm" fw={500}>
            Authentication method
          </Text>
          <Radio.Group value={authMethod} onChange={updateAuthMethod}>
            <Stack gap="xs">
              {schema.auth_methods.map((m) => (
                <Radio
                  key={m.id}
                  value={m.id}
                  label={m.name}
                  description={m.description}
                />
              ))}
            </Stack>
          </Radio.Group>
        </Stack>
      )}

      {activeAuthMethod?.fields
        .filter((f) => f.type !== 'credential')
        .map((f) =>
          renderField(f, fields[f.key] ?? '', (v) => updateField(f.key, v)),
        )}

      {credentialField && (
        <Stack gap="xs">
          <Group gap="xs" align="center">
            <Text size="sm" fw={500}>
              {credentialField.label}
              {credentialField.required ? ' *' : ''}
            </Text>
            {storedCredentialAuthMethod === authMethod && credentialBlob === '' && (
              <Badge color="green" variant="light">
                Stored
              </Badge>
            )}
          </Group>
          {credentialField.description && (
            <Text size="xs" c="dimmed">
              {credentialField.description}
            </Text>
          )}
          <Group gap="xs">
            <FileButton onChange={handleFile} accept=".json,application/json,text/plain">
              {(props) => (
                <Button
                  {...props}
                  variant="default"
                  leftSection={<IconUpload size={14} />}
                >
                  Upload file
                </Button>
              )}
            </FileButton>
            {credentialFilename && (
              <Text size="xs" c="dimmed">
                {credentialFilename}
              </Text>
            )}
          </Group>
          <Textarea
            value={credentialBlob}
            onChange={(e) => updateCredentialBlob(e.currentTarget.value)}
            autosize
            minRows={3}
            maxRows={10}
            placeholder="…or paste the credential contents here"
          />
          {fileError && (
            <Alert color="red" icon={<IconAlertCircle size={16} />}>
              {fileError}
            </Alert>
          )}
        </Stack>
      )}

      {(() => {
        // Test Connection is disabled when the active credential
        // path is "use stored secret" (auth method requires a
        // credential, the operator hasn't uploaded a replacement,
        // AND a stored secret already exists for this auth method).
        // The test endpoint can't see the stored secret — it would
        // forward the empty credential_blob to the provider tester
        // and Vertex would falsely report "service-account JSON
        // required" even though Save would preserve a valid stored
        // secret. Better to disable + explain than to mislead.
        const testDisabled =
          testing ||
          (credentialField !== null &&
            credentialBlob === '' &&
            storedCredentialAuthMethod !== '' &&
            storedCredentialAuthMethod === authMethod);
        return (
          <Group gap="sm">
            <Button
              variant="default"
              onClick={handleTest}
              disabled={testDisabled}
              leftSection={testing ? <Loader size={14} /> : <IconCheck size={14} />}
            >
              Test connection
            </Button>
            {testDisabled && !testing && (
              <Text size="xs" c="dimmed">
                Re-upload the credential to test, or save your changes — the stored secret can&apos;t be read from the test endpoint.
              </Text>
            )}
            {testResult && testResult.ok && (
              <Badge color="green" variant="light">
                Connection OK
              </Badge>
            )}
          </Group>
        );
      })()}

      {testResult && !testResult.ok && (
        <Alert
          color="red"
          icon={<IconAlertCircle size={16} />}
          title="Connection failed"
        >
          {testResult.error || 'The provider did not accept these settings.'}
        </Alert>
      )}
    </Stack>
  );
}
