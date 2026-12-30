import { emailApi, EmailCategory, EmailConfig, EmailProviderMeta, EmailRecipients } from '@/lib/email-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess<T>(data: T, status = 200) {
  mockFetch.mockResolvedValueOnce({ ok: true, status, json: async () => ({ data }) });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({ ok: false, status, json: async () => ({ error }) });
}

describe('emailApi.listProviders', () => {
  it('GETs the providers catalog', async () => {
    const providers: EmailProviderMeta[] = [
      { id: 'smtp', name: 'SMTP', description: '', config_fields: [], auth_methods: [] },
    ];
    mockSuccess(providers);
    const res = await emailApi.listProviders();
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/integrations/email/providers', expect.any(Object));
    expect(res[0].id).toBe('smtp');
  });
});

describe('emailApi.getConfig / saveConfig', () => {
  it('GETs the instance config', async () => {
    const cfg: EmailConfig = {
      provider: 'smtp', config: { host: 'mail.x.com' }, from_address: 'f@x.com',
      dashboard_url: '', configured: true, has_credentials: { password: true },
    };
    mockSuccess(cfg);
    const res = await emailApi.getConfig();
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/integrations/email/config', expect.any(Object));
    expect(res.configured).toBe(true);
    expect(res.has_credentials.password).toBe(true);
  });

  it('PUTs the config as JSON', async () => {
    mockSuccess({ configured: true, validation_error: '' });
    await emailApi.saveConfig({
      provider: 'smtp', from_address: 'f@x.com', dashboard_url: 'https://d.x.com',
      config: { host: 'mail.x.com', port: '587', password: 'secret' },
    });
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/integrations/email/config');
    expect(opts.method).toBe('PUT');
    expect(JSON.parse(opts.body).config.password).toBe('secret');
  });

  it('throws the server error message', async () => {
    mockError(400, 'unknown email provider');
    await expect(
      emailApi.saveConfig({ provider: 'x', from_address: '', dashboard_url: '', config: {} }),
    ).rejects.toThrow('unknown email provider');
  });
});

describe('emailApi.test', () => {
  it('POSTs the recipient address', async () => {
    mockSuccess({ status: 'sent' });
    const res = await emailApi.test('ops@x.com');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/integrations/email/test');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body).to).toBe('ops@x.com');
    expect(res.status).toBe('sent');
  });
});

describe('emailApi.listCategories', () => {
  it('GETs the categories catalog', async () => {
    const cats: EmailCategory[] = [
      { id: 'discovery_completed', label: 'Discovery completed', description: '', supports_severity: true },
      { id: 'discovery_failed', label: 'Discovery failed', description: '', supports_severity: false },
      { id: 'exec_summary', label: 'Executive summary ready', description: '', supports_severity: false },
    ];
    mockSuccess(cats);
    const res = await emailApi.listCategories();
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/integrations/email/categories', expect.any(Object));
    expect(res.map((c) => c.id)).toContain('exec_summary');
  });
});

describe('emailApi.recipients', () => {
  it('lists categorized recipients', async () => {
    const recips: EmailRecipients[] = [
      { project_id: 'p1', categories: { exec_summary: { enabled: true, recipients: ['execs@x.com'] } } },
    ];
    mockSuccess(recips);
    const res = await emailApi.listRecipients();
    expect(res[0].categories.exec_summary.recipients[0]).toBe('execs@x.com');
  });

  it('PUTs categorized recipients', async () => {
    const r: EmailRecipients = {
      project_id: 'p1',
      categories: {
        discovery_completed: { enabled: true, recipients: ['a@x.com', 'b@x.com'], min_severity: 'high' },
        discovery_failed: { enabled: true, recipients: ['oncall@x.com'] },
      },
    };
    mockSuccess(r);
    await emailApi.saveRecipients(r);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/integrations/email/recipients');
    expect(opts.method).toBe('PUT');
    const body = JSON.parse(opts.body);
    expect(body.categories.discovery_completed.recipients).toHaveLength(2);
    expect(body.categories.discovery_failed.recipients[0]).toBe('oncall@x.com');
  });

  it('DELETEs recipients with an encoded project id', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) });
    await emailApi.deleteRecipients('proj/1');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/integrations/email/recipients?project_id=proj%2F1');
    expect(opts.method).toBe('DELETE');
  });
});
