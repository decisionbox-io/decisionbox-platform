/**
 * @jest-environment jsdom
 */
// Connect a data source and add files, simplified (Can, 25 Dec 2026): only
// the fields that must be filled in, the rest under Advanced options; no
// test button, Connect gets in and lists the schemas, Save tests and saves
// only if the test passes; files go on a drop area and Next starts reading.
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import type { ProviderMeta } from '@/lib/api';
import ConnectionForm, { pickSchema, plainError, startingAuth, toCandidate } from '@/components/business/setup/ConnectionForm';
import FilesStep from '@/components/business/setup/FilesStep';

const mockApi = {
  getProject: jest.fn(),
  listSecrets: jest.fn(),
  listWarehouseSchemas: jest.fn(),
  testWarehouseCandidate: jest.fn(),
  updateProject: jest.fn(),
  setSecret: jest.fn(),
};
jest.mock('@/lib/api', () => ({ api: new Proxy({}, { get: (_t, k: string) => (mockApi as Record<string, unknown>)[k] }) }));

const mockIngestion = { get: jest.fn(), uploadFile: jest.fn(), removeFile: jest.fn(), run: jest.fn() };
jest.mock('@/lib/ingestion-api', () => ({ ingestionApi: new Proxy({}, { get: (_t, k: string) => (mockIngestion as Record<string, unknown>)[k] }) }));
const mockStart = jest.fn();
jest.mock('@/lib/business/project-setup-api', () => ({ projectSetupApi: { start: (...a: unknown[]) => mockStart(...a) } }));

const postgres: ProviderMeta = {
  id: 'postgres',
  name: 'PostgreSQL',
  description: '',
  config_fields: [
    { key: 'host', label: 'Host', required: true, type: 'string', default: '', placeholder: '', description: '' },
    { key: 'port', label: 'Port', required: false, type: 'string', default: '5432', placeholder: '', description: '' },
    { key: 'database', label: 'Database', required: true, type: 'string', default: '', placeholder: '', description: '' },
    { key: 'user', label: 'Username', required: true, type: 'string', default: '', placeholder: '', description: '' },
    { key: 'dataset', label: 'Schema', required: true, type: 'string', default: 'public', placeholder: '', description: '' },
    {
      key: 'sslmode', label: 'SSL Mode', required: false, type: 'string', default: 'require', placeholder: '', description: '',
      options: ['disable', 'require', 'verify-ca', 'verify-full'].map((v) => ({ value: v, label: v })),
    },
  ],
  auth_methods: [
    { id: 'password', name: 'Username / Password', description: '', fields: [{ key: 'credentials', label: 'Password', required: true, type: 'credential', default: '', placeholder: '', description: '' }] },
    { id: 'connection_string', name: 'Connection String', description: '', fields: [{ key: 'credentials', label: 'Connection String', required: true, type: 'credential', default: '', placeholder: '', description: '' }] },
  ],
} as ProviderMeta;

const wrap = (ui: React.ReactNode) => render(<MantineProvider>{ui}</MantineProvider>);

beforeEach(() => {
  jest.clearAllMocks();
  mockApi.getProject.mockResolvedValue({ id: 'p1', warehouse: { provider: '', datasets: [] } });
  mockApi.listSecrets.mockResolvedValue([]);
});

async function fillPostgres() {
  wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
  await act(async () => {});
  fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'db.example.com' } });
  fireEvent.change(screen.getByLabelText(/^Database/), { target: { value: 'shop' } });
  fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: 'reader' } });
  fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'pw' } });
}

describe('where it is', () => {
  test('shows only what must be filled in; port and SSL mode wait under Advanced options', async () => {
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    expect(screen.getByLabelText(/^Host/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Port/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Schema/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Filter/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Test .*Connection/i)).not.toBeInTheDocument();
    const pw = screen.getByLabelText(/^Password/) as HTMLInputElement;
    expect(pw.type).toBe('password');
    fireEvent.click(screen.getByTestId('b-setup-advanced'));
    expect(screen.getByLabelText(/^Port/)).toBeInTheDocument();
    expect((screen.getByRole('textbox', { name: /^Encryption \(SSL mode\)/ }) as HTMLInputElement).value).toBe('On (require)');
    expect(screen.getByRole('textbox', { name: /^Sign in with/ })).toBeInTheDocument();
  });

  test('Connect lists the schemas the account reads, saving nothing; Save tests, then saves', async () => {
    const onSaved = jest.fn();
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={onSaved} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'db.example.com' } });
    fireEvent.change(screen.getByLabelText(/^Database/), { target: { value: 'shop' } });
    fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: 'reader' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'pw' } });
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: true, supported: true, schemas: ['public', 'sales'] });
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Connect');
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    const sent = mockApi.listWarehouseSchemas.mock.calls[0][1];
    expect(sent.warehouse.config).toMatchObject({ host: 'db.example.com', database: 'shop', user: 'reader', auth_method: 'password' });
    expect(sent.credential).toBe('pw');
    expect(mockApi.updateProject).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: /^Schema/ }) as HTMLInputElement).value).toBe('public');

    mockApi.testWarehouseCandidate.mockResolvedValue({ success: true, write_access: { access: 'none' } });
    mockApi.updateProject.mockResolvedValue({ id: 'p1' });
    mockApi.setSecret.mockResolvedValue({});
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Save');
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(mockApi.testWarehouseCandidate.mock.calls[0][1].warehouse.datasets).toEqual(['public']);
    expect(mockApi.updateProject).toHaveBeenCalledTimes(1);
    expect(mockApi.updateProject.mock.calls[0][1].warehouse).toMatchObject({ provider: 'postgres', datasets: ['public'] });
    expect(mockApi.setSecret).toHaveBeenCalledWith('p1', 'warehouse-credentials', 'pw');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ success: true }), { id: 'p1' });
  });

  test('a failed test saves nothing and says why', async () => {
    await fillPostgres();
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: true, supported: true, schemas: ['public'] });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    mockApi.testWarehouseCandidate.mockResolvedValue({ success: false, error: 'permission denied for schema public' });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(mockApi.updateProject).not.toHaveBeenCalled();
    expect(mockApi.setSecret).not.toHaveBeenCalled();
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('can’t read this data');
    expect(screen.getByTestId('b-setup-form-error')).not.toHaveTextContent('permission denied');
  });

  test('details that do not get in stay on Connect, with the reason', async () => {
    await fillPostgres();
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: false, error: 'password authentication failed' });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Connect');
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('could not sign in to PostgreSQL');
  });

  test('changing where it is after Connect asks to connect again', async () => {
    await fillPostgres();
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: true, supported: true, schemas: ['public'] });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Save');
    fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'other.example.com' } });
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Connect');
  });

  test('a source that cannot list schemas has the schema typed, and saves straight away', async () => {
    const other = { ...postgres, id: 'databricks', name: 'Databricks' } as ProviderMeta;
    wrap(<ConnectionForm projectId="p1" meta={other} onSaved={jest.fn()} />);
    await act(async () => {});
    expect((screen.getByLabelText(/^Schema/) as HTMLInputElement).value).toBe('public');
    expect(screen.getByTestId('b-setup-connect-btn')).toHaveTextContent('Connect');
  });

  test('Connect with empty fields names them and marks them', async () => {
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'db.example.com' } });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('Fill in the database, username and password, then click Connect.');
    expect(mockApi.listWarehouseSchemas).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/^Database/).closest('[data-invalid]')).not.toBeNull();
    expect(screen.getByLabelText(/^Host/).closest('[data-invalid]')).toBeNull();
  });

  test('a server without SSL gets plain words and opens Advanced options', async () => {
    await fillPostgres();
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: false, error: 'failed to list schemas: postgres: query failed: pq: SSL is not enabled on the server' });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('doesn’t accept encrypted connections');
    expect(screen.getByTestId('b-setup-advanced-fields')).toBeInTheDocument();
  });

  test('details saved before say so, and offer Connect again', async () => {
    mockApi.getProject.mockResolvedValue({ id: 'p1', warehouse: { provider: 'postgres', datasets: ['public'], config: { host: 'h', database: 'd', user: 'u' } } });
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    expect(screen.getByTestId('b-setup-form-saved')).toHaveTextContent('Your connection details are saved. Click Connect to check access again.');
  });

  test('the firewall note, with our address, only where we reach the customer’s own server', async () => {
    const { unmount } = wrap(<ConnectionForm projectId="p1" meta={postgres} egressIps={['203.0.113.7']} onSaved={jest.fn()} />);
    await act(async () => {});
    expect(screen.getByTestId('b-setup-firewall')).toHaveTextContent('Behind a firewall? Allow our address first: 203.0.113.7.');
    unmount();
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    expect(screen.queryByTestId('b-setup-firewall')).not.toBeInTheDocument();
  });
});

describe('what Codex caught', () => {
  test('no readable schema: Save stays off', async () => {
    await fillPostgres();
    mockApi.listWarehouseSchemas.mockResolvedValue({ success: true, supported: true, schemas: [] });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('cannot read any schema');
    expect(screen.getByTestId('b-setup-connect-btn')).toBeDisabled();
  });

  test('another source\'s saved password is not reused', async () => {
    mockApi.getProject.mockResolvedValue({ id: 'p1', warehouse: { provider: 'snowflake', datasets: [] } });
    mockApi.listSecrets.mockResolvedValue([{ key: 'warehouse-credentials', masked: '***' }]);
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'db.example.com' } });
    fireEvent.change(screen.getByLabelText(/^Database/), { target: { value: 'shop' } });
    fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: 'reader' } });
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-connect-btn')));
    expect(screen.getByTestId('b-setup-form-error')).toHaveTextContent('Fill in the password, then click Connect.');
    expect(mockApi.listWarehouseSchemas).not.toHaveBeenCalled();
  });

  test('a connection string needs nothing else', async () => {
    mockApi.getProject.mockResolvedValue({ id: 'p1', warehouse: { provider: 'postgres', datasets: ['public'], config: { auth_method: 'connection_string' } } });
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} />);
    await act(async () => {});
    expect(screen.queryByLabelText(/^Host/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Connection String/), { target: { value: 'postgres://u:p@h/db' } });
    expect(screen.getByTestId('b-setup-connect-btn')).not.toBeDisabled();
  });

  test('an edit after a save is reported, so Continue can wait', async () => {
    const onEdited = jest.fn();
    wrap(<ConnectionForm projectId="p1" meta={postgres} onSaved={jest.fn()} onEdited={onEdited} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText(/^Host/), { target: { value: 'x' } });
    expect(onEdited).toHaveBeenCalled();
  });
});

describe('each source asks in its own order', () => {
  const field = (key: string, label: string, required = false, def = '') => ({ key, label, required, type: 'string', default: def, placeholder: '', description: '' });
  const oracle = {
    id: 'oracle',
    name: 'Oracle Database',
    description: '',
    config_fields: [
      field('host', 'Host'), field('port', 'Port', false, '1521'), field('service_name', 'Service Name'), field('user', 'Username'),
      field('dataset', 'Schema (Owner)', true), field('sid', 'SID'),
    ],
    auth_methods: [{ id: 'password', name: 'Username / Password', description: '', fields: [{ ...field('credentials', 'Password', true), type: 'credential' }] }],
  } as ProviderMeta;

  test('Oracle: where it is, then who signs in, then the owner; port and SID are extras', async () => {
    wrap(<ConnectionForm projectId="p1" meta={oracle} onSaved={jest.fn()} />);
    await act(async () => {});
    const labels = Array.from(screen.getByTestId('b-setup-form').querySelectorAll('label')).map((l) => l.textContent?.replace(/\s*\*$/, '').trim());
    expect(labels).toEqual(['Host', 'Service Name', 'Username', 'Password', 'Schema (Owner)']);
    // Host and username are needed, though the source marks them optional for its connection string.
    expect(screen.getByLabelText(/^Host/)).toBeRequired();
    fireEvent.click(screen.getByTestId('b-setup-advanced'));
    expect(screen.getByLabelText(/^Port/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^SID/)).toBeInTheDocument();
  });

  test('SQL Server: encrypt is a choice, not typed', async () => {
    const mssql = {
      id: 'mssql',
      name: 'Microsoft SQL Server',
      description: '',
      config_fields: [field('host', 'Host', true), field('database', 'Database', true), field('user', 'Username', true), field('dataset', 'Schema', true, 'dbo'), field('encrypt', 'Encrypt', false, 'true')],
      auth_methods: [{ id: 'password', name: 'SQL Login', description: '', fields: [{ ...field('credentials', 'Password', true), type: 'credential' }] }],
    } as ProviderMeta;
    wrap(<ConnectionForm projectId="p1" meta={mssql} onSaved={jest.fn()} />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('b-setup-advanced'));
    const encrypt = screen.getByRole('textbox', { name: /^Encrypt/ }) as HTMLInputElement;
    expect(encrypt.readOnly).toBe(true);
    expect(encrypt.value).toBe('Yes');
  });
});

describe('the helpers', () => {
  test('the driver\'s message in plain words', () => {
    expect(plainError('failed to list schemas: postgres: query failed: pq: password authentication failed for user "x"', 'PostgreSQL')).toMatch(/could not sign in to PostgreSQL/);
    expect(plainError('dial tcp: lookup db.example.com: no such host', 'PostgreSQL', ['203.0.113.7'])).toBe(
      'We couldn’t find a PostgreSQL server at this address. Check the host and the port for typing mistakes. If the server is behind a firewall, allow our address: 203.0.113.7. Then click Connect again.',
    );
    expect(plainError('dial tcp: i/o timeout', 'Microsoft SQL Server')).toMatch(/^We couldn’t find a Microsoft SQL Server at this address/);
    expect(plainError('pq: database "shop" does not exist', 'PostgreSQL')).toBe('PostgreSQL has no database by that name.');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(plainError('something else', 'PostgreSQL')).toBe('We couldn’t connect with these details. Check them, then click Connect again.');
  });

  test('a schema to start on', () => {
    expect(pickSchema(['a', 'public'], '')).toBe('public');
    expect(pickSchema(['a', 'b'], 'b')).toBe('b');
    expect(pickSchema(['only'], '')).toBe('only');
    expect(pickSchema(['a', 'b'], '')).toBeNull();
  });

  test('the sign-in to start on', () => {
    expect(startingAuth(postgres)).toBe('password');
    expect(startingAuth(postgres, 'connection_string')).toBe('connection_string');
  });

  test('the candidate keeps the schema as datasets and the sign-in in the config', () => {
    const c = toCandidate({ provider: 'postgres', config: { host: 'h', dataset: 'public, sales' }, authMethod: 'password', credential: '' });
    expect(c).toEqual({ warehouse: { provider: 'postgres', project_id: '', datasets: ['public', 'sales'], location: '', config: { host: 'h', auth_method: 'password' } } });
  });
});

describe('add your files', () => {
  const session = (files: object[], state = 'uploading') => ({ id: 's', project_id: 'p1', schema: '', state, files, rows_loaded: 0, created_at: '', updated_at: '' });
  const xlsx = { id: 'f1', name: 'sales.xlsx', type: 'xlsx', size_bytes: 2048, status: 'pending', content_hash: '', uploaded_by: '', uploaded_at: '' };

  test('a dashed area to drop on, and Next only once there is a data file', async () => {
    mockIngestion.get.mockResolvedValue(session([]));
    wrap(<FilesStep projectId="p1" onStarted={jest.fn()} />);
    await waitFor(() => expect(screen.getByTestId('b-setup-drop')).toBeInTheDocument());
    expect(screen.getByText('Drop your files here')).toBeInTheDocument();
    expect(screen.getByTestId('b-setup-files-next')).toBeDisabled();
    expect(screen.queryByText(/Build warehouse/)).not.toBeInTheDocument();
    expect(screen.queryByText(/PENDING|pending/)).not.toBeInTheDocument();
  });

  test('Next starts reading the files, then the setup carries on', async () => {
    mockIngestion.get.mockResolvedValue(session([xlsx]));
    mockIngestion.run.mockResolvedValue(session([xlsx], 'queued'));
    mockStart.mockResolvedValue({ project_id: 'p1' });
    const onStarted = jest.fn();
    wrap(<FilesStep projectId="p1" onStarted={onStarted} />);
    await waitFor(() => expect(screen.getByText('sales.xlsx')).toBeInTheDocument());
    expect(screen.getByText('2 KB')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-files-next')));
    expect(mockIngestion.run).toHaveBeenCalledWith('p1', { rebuild: false });
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith({ project_id: 'p1' }));
  });

  test('when the hand-over fails, Next asks again for it alone', async () => {
    mockIngestion.get.mockResolvedValue(session([xlsx]));
    mockIngestion.run.mockResolvedValue(session([xlsx], 'queued'));
    mockStart.mockRejectedValueOnce(new Error('try again')).mockResolvedValueOnce({ project_id: 'p1' });
    const onStarted = jest.fn();
    wrap(<FilesStep projectId="p1" onStarted={onStarted} />);
    await waitFor(() => expect(screen.getByText('sales.xlsx')).toBeInTheDocument());
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-files-next')));
    await waitFor(() => expect(screen.getByTestId('b-setup-files-error')).toHaveTextContent('try again'));
    await act(async () => fireEvent.click(screen.getByTestId('b-setup-files-next')));
    expect(mockIngestion.run).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
  });

  test('a dropped file is uploaded', async () => {
    mockIngestion.get.mockResolvedValue(session([]));
    mockIngestion.uploadFile.mockResolvedValue(session([xlsx]));
    wrap(<FilesStep projectId="p1" onStarted={jest.fn()} />);
    await waitFor(() => expect(screen.getByTestId('b-setup-drop')).toBeInTheDocument());
    const file = new File(['a,b'], 'sales.csv', { type: 'text/csv' });
    await act(async () => fireEvent.drop(screen.getByTestId('b-setup-drop'), { dataTransfer: { files: [file] } }));
    expect(mockIngestion.uploadFile).toHaveBeenCalledWith('p1', file);
    expect(screen.getByText('sales.xlsx')).toBeInTheDocument();
    expect(screen.getByTestId('b-setup-files-next')).not.toBeDisabled();
  });
});
