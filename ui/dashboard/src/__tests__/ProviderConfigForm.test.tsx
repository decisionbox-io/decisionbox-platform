/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { ProviderConfigForm } from '@/components/finetuning/ProviderConfigForm';
import type { ProviderConfigPayload, ProviderSchema } from '@/lib/finetuning-api';

jest.mock('@/lib/finetuning-api', () => {
  const actual = jest.requireActual('@/lib/finetuning-api');
  return {
    ...actual,
    testProviderConnection: jest.fn(),
  };
});

import { testProviderConnection } from '@/lib/finetuning-api';

const vertexSchema: ProviderSchema = {
  provider: 'vertex',
  display_name: 'Vertex AI',
  fields: [
    { key: 'project_id', label: 'GCP project ID', required: true, type: 'string' },
    {
      key: 'location',
      label: 'Location',
      required: true,
      type: 'string',
      default: 'us-central1',
    },
    { key: 'gcs_bucket', label: 'GCS bucket', required: true, type: 'string' },
  ],
  auth_methods: [
    {
      id: 'service_account_key',
      name: 'Service account key',
      description: 'Upload a JSON key',
      fields: [
        { key: 'credentials_json', label: 'SA JSON', required: true, type: 'credential' },
      ],
    },
    {
      id: 'adc',
      name: 'Application default credentials',
      description: 'In-cluster identity',
      fields: [],
    },
  ],
};

function mount(props: {
  values?: Record<string, string>;
  authMethod?: string;
  storedCredentialAuthMethod?: string;
  onChange?: (p: ProviderConfigPayload) => void;
}) {
  const onChange = props.onChange ?? jest.fn();
  return {
    onChange,
    ...render(
      <MantineProvider>
        <ProviderConfigForm
          schema={vertexSchema}
          values={props.values ?? {}}
          authMethod={props.authMethod ?? ''}
          storedCredentialAuthMethod={props.storedCredentialAuthMethod}
          onChange={onChange}
        />
      </MantineProvider>,
    ),
  };
}

describe('ProviderConfigForm', () => {
  beforeEach(() => {
    (testProviderConnection as jest.Mock).mockReset();
  });

  it('renders every common field declared by the schema', () => {
    mount({});
    expect(screen.getByLabelText(/GCP project ID/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Location/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/GCS bucket/i)).toBeInTheDocument();
  });

  it('pre-fills the default value when no initial value is supplied', () => {
    mount({});
    const loc = screen.getByLabelText(/Location/i) as HTMLInputElement;
    expect(loc.value).toBe('us-central1');
  });

  it('emits an updated payload when a field changes', () => {
    const onChange = jest.fn();
    mount({ authMethod: 'adc', onChange });
    const bucketInput = screen.getByLabelText(/GCS bucket/i);
    fireEvent.change(bucketInput, { target: { value: 'my-bucket' } });
    expect(onChange).toHaveBeenCalled();
    const last = onChange.mock.calls.at(-1)![0] as ProviderConfigPayload;
    expect(last.fields.gcs_bucket).toBe('my-bucket');
    expect(last.auth_method).toBe('adc');
  });

  it('shows the credential field for service_account_key but not adc', () => {
    mount({ authMethod: 'service_account_key' });
    expect(screen.getByText(/SA JSON/i)).toBeInTheDocument();
    // authMethod is an uncontrolled prop — the form consumes it once at
    // mount, so re-rendering with a new value would not switch methods.
    // Switch the way the operator does, by selecting the radio.
    fireEvent.click(screen.getByLabelText(/Application default credentials/i));
    expect(screen.queryByText(/SA JSON/i)).not.toBeInTheDocument();
  });

  it('shows a Stored badge only when the active auth method matches the stored one', () => {
    // Same method as the stored credential — Stored badge appears.
    const { unmount } = mount({
      authMethod: 'service_account_key',
      storedCredentialAuthMethod: 'service_account_key',
    });
    // Exact match: the disabled Test-Connection hint also mentions the
    // "stored secret", so a loose /Stored/i matches two elements.
    expect(screen.getByText('Stored')).toBeInTheDocument();
    unmount();
    // Switched to a different method — no Stored badge because the
    // stored credential doesn't apply to the new method.
    mount({
      authMethod: 'adc',
      storedCredentialAuthMethod: 'service_account_key',
    });
    expect(screen.queryByText('Stored')).not.toBeInTheDocument();
  });

  it('emits credential_already_stored=true only when the active method matches the stored one', () => {
    const onChange = jest.fn();
    mount({
      authMethod: 'service_account_key',
      storedCredentialAuthMethod: 'service_account_key',
      onChange,
    });
    // No interaction needed; the initial defaulting triggers an
    // emit only after a field change. Type something into bucket
    // to force an emit.
    fireEvent.change(screen.getByLabelText(/GCS bucket/i), { target: { value: 'b' } });
    const matching = onChange.mock.calls.at(-1)![0] as ProviderConfigPayload;
    expect(matching.credential_already_stored).toBe(true);
  });

  it('emits credential_already_stored=false when the operator switches to a different credential-bearing method', () => {
    const onChange = jest.fn();
    const { rerender } = mount({
      authMethod: 'service_account_key',
      storedCredentialAuthMethod: 'service_account_key',
      onChange,
    });
    // Switching from service_account_key → adc would emit
    // credential_already_stored=false in the next call because
    // the stored credential applies only to the original method.
    rerender(
      <MantineProvider>
        <ProviderConfigForm
          schema={vertexSchema}
          values={{}}
          authMethod="service_account_key"
          storedCredentialAuthMethod="service_account_key"
          onChange={onChange}
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByLabelText(/Application default credentials/i));
    const afterSwitch = onChange.mock.calls.at(-1)![0] as ProviderConfigPayload;
    expect(afterSwitch.auth_method).toBe('adc');
    expect(afterSwitch.credential_already_stored).toBe(false);
  });

  it('updates the credential blob when the operator types into the textarea', () => {
    const onChange = jest.fn();
    mount({ authMethod: 'service_account_key', onChange });
    const textarea = screen.getByPlaceholderText(/paste the credential contents/i);
    fireEvent.change(textarea, { target: { value: '{"type":"service_account"}' } });
    const last = onChange.mock.calls.at(-1)![0] as ProviderConfigPayload;
    expect(last.credential_blob).toBe('{"type":"service_account"}');
  });

  it('clears the credential blob when the auth method changes', () => {
    const onChange = jest.fn();
    mount({ authMethod: 'service_account_key', onChange });
    const textarea = screen.getByPlaceholderText(/paste the credential contents/i);
    fireEvent.change(textarea, { target: { value: 'paste-me' } });
    // Now switch to adc — emit should fire without the blob.
    const adcRadio = screen.getByLabelText(/Application default credentials/i);
    fireEvent.click(adcRadio);
    const last = onChange.mock.calls.at(-1)![0] as ProviderConfigPayload;
    expect(last.credential_blob).toBeUndefined();
    expect(last.auth_method).toBe('adc');
  });

  it('surfaces Test Connection success', async () => {
    (testProviderConnection as jest.Mock).mockResolvedValue({ ok: true });
    mount({ authMethod: 'adc' });
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));
    await waitFor(() => expect(screen.getByText(/Connection OK/i)).toBeInTheDocument());
  });

  it('surfaces Test Connection failure with the error message', async () => {
    (testProviderConnection as jest.Mock).mockResolvedValue({
      ok: false,
      error: 'bucket not found',
    });
    mount({ authMethod: 'adc' });
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));
    await waitFor(() => expect(screen.getByText(/bucket not found/i)).toBeInTheDocument());
  });

  it('surfaces a thrown Test Connection error', async () => {
    (testProviderConnection as jest.Mock).mockRejectedValue(new Error('network down'));
    mount({ authMethod: 'adc' });
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));
    await waitFor(() => expect(screen.getByText(/network down/i)).toBeInTheDocument());
  });
});
