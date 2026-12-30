'use client';

import { useEffect, useState } from 'react';
import {
  Alert, Button, Group, Loader, Modal, Stack, Text,
} from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import {
  Job,
  ProviderConfigPayload,
  ProviderSchema,
  getProviderSchema,
  patchJobConfig,
} from '@/lib/finetuning-api';
import { ProviderConfigForm } from './ProviderConfigForm';

interface Props {
  job: Job;
  opened: boolean;
  onClose: () => void;
  onSaved: (updated: Job) => void;
}

// JobConfigEditModal hosts the same ProviderConfigForm the create
// wizard uses, pre-filled from the job's current ProviderConfig.
// Pre-1.x backend treats anything past 'queued' as locked: the
// modal isn't opened in that case, but the PATCH endpoint
// re-checks on the server side so this is a defence-in-depth UX
// affordance, not the security boundary.
export function JobConfigEditModal({ job, opened, onClose, onSaved }: Props) {
  const [schema, setSchema] = useState<ProviderSchema | null>(null);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  // storedCredentialAuthMethod tracks the auth method whose
  // credential is currently in the secret store. We derive it
  // from the job's saved config: if the registered schema says
  // that auth method requires a credential, the create handler
  // wrote one. The form then treats credential_already_stored as
  // active ONLY when the operator hasn't switched methods.
  const [storedCredentialAuthMethod, setStoredCredentialAuthMethod] = useState<string>('');
  const [payload, setPayload] = useState<ProviderConfigPayload>({
    fields: { ...(job.provider_config?.fields || {}) },
    auth_method: job.provider_config?.auth_method || '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Initialise the modal state ONLY when it transitions to open (or
  // when a different job is targeted). The job detail page polls
  // every ~2s and replaces job.provider_config by identity on each
  // poll, so keying the effect on job.provider_config would reset
  // schema + payload + storedCredentialAuthMethod on every poll —
  // wiping in-progress edits and re-fetching the schema repeatedly
  // while the modal is open. The on-open snapshot is the right
  // contract: the operator sees the job's state at the moment they
  // clicked Edit, and explicit Cancel + reopen picks up any external
  // change. The exhaustive-deps lint is intentionally silenced for
  // this read-once-on-open behaviour.
  useEffect(() => {
    if (!opened) return;
    setSchema(null);
    setSchemaError(null);
    setStoredCredentialAuthMethod('');
    setPayload({
      fields: { ...(job.provider_config?.fields || {}) },
      auth_method: job.provider_config?.auth_method || '',
    });
    getProviderSchema(job.provider)
      .then((s) => {
        setSchema(s);
        const savedAuth = job.provider_config?.auth_method || '';
        const method = s.auth_methods.find((m) => m.id === savedAuth);
        const requiresCred = method?.fields.some((f) => f.type === 'credential') ?? false;
        setStoredCredentialAuthMethod(requiresCred ? savedAuth : '');
      })
      .catch((e: Error) => setSchemaError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, job.id]);

  const handleSave = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const updated = await patchJobConfig(job.id, payload);
      onSaved(updated);
      onClose();
    } catch (e) {
      setSubmitError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Edit provider configuration" size="lg">
      <Stack gap="md">
        <Text size="sm" c="dimmed">
          Configuration can be edited while the job is in <b>queued</b> status.
          Once the worker starts uploading the dataset, the config is locked.
        </Text>
        {schemaError && (
          <Alert color="red" icon={<IconAlertCircle size={16} />}>{schemaError}</Alert>
        )}
        {!schema && !schemaError && <Loader size="sm" />}
        {schema && (
          <ProviderConfigForm
            schema={schema}
            values={payload.fields}
            authMethod={payload.auth_method}
            storedCredentialAuthMethod={storedCredentialAuthMethod}
            onChange={setPayload}
          />
        )}
        {submitError && (
          <Alert color="red" icon={<IconAlertCircle size={16} />}>{submitError}</Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleSave} loading={submitting} disabled={!schema}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
