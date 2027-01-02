import {
  licenseApi, isActive, isReadOnly, statusColor, statusLabel,
  StatusReport,
} from '@/lib/license-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockJSON(status: number, body: unknown, ok = true) {
  mockFetch.mockResolvedValueOnce({
    ok,
    status,
    json: async () => body,
  });
}

const sampleReport: StatusReport = {
  status: 'active',
  claims: {
    iss: 'https://license.decisionbox.io',
    sub: 'acme-corp-prod',
    aud: 'decisionbox-enterprise',
    iat: 1746176400,
    nbf: 1746176400,
    exp: 1809248400,
    jti: 'lic_test',
    dbx_features: ['audit_enabled', 'governance_enabled'],
    dbx_max_users: 100,
    dbx_max_projects: -1,
    dbx_max_data_sources: 50,
    dbx_max_deployments: 5,
    dbx_grace_days: 30,
    dbx_customer_name: 'Acme Corp',
    dbx_contact_email: 'ops@acme.test',
  },
  grace_until: '2027-06-01T12:00:00Z',
  days_until_expiry: 365,
  days_until_grace_end: 395,
  computed_at: '2026-05-03T11:00:00Z',
};

describe('licenseApi.get', () => {
  it('fetches /api/v1/license and returns the report', async () => {
    mockJSON(200, sampleReport);
    const r = await licenseApi.get();
    expect(r.status).toBe('active');
    expect(r.claims?.dbx_customer_name).toBe('Acme Corp');
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/license', expect.any(Object));
  });

  it('throws when the API returns an error body', async () => {
    mockJSON(500, { error: 'simulated failure' }, false);
    await expect(licenseApi.get()).rejects.toThrow('simulated failure');
  });

  it('wraps network/proxy failures with the cross-client message', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(licenseApi.get()).rejects.toThrow(/Cannot connect to DecisionBox API/);
  });

  it('throws on non-JSON response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => { throw new Error('parse'); },
    });
    await expect(licenseApi.get()).rejects.toThrow('non-JSON response');
  });
});

describe('licenseApi.install', () => {
  it('POSTs the JWT and returns the new report', async () => {
    mockJSON(200, sampleReport);
    const r = await licenseApi.install('eyJ.payload.sig');
    expect(r.status).toBe('active');
    const [, opts] = mockFetch.mock.calls[0];
    expect((opts as RequestInit).method).toBe('POST');
    expect((opts as RequestInit).body).toBe(JSON.stringify({ jwt: 'eyJ.payload.sig' }));
  });

  it('surfaces 400 verification failures', async () => {
    mockJSON(400, { error: 'license verification failed: kid not found' }, false);
    await expect(licenseApi.install('garbage')).rejects.toThrow('kid not found');
  });

  it('surfaces 503 storage-not-ready', async () => {
    mockJSON(503, { error: 'license storage not yet ready (try again in a moment)' }, false);
    await expect(licenseApi.install('eyJ')).rejects.toThrow('not yet ready');
  });
});

describe('licenseApi.publicKeys', () => {
  it('fetches the embedded keyset fingerprints', async () => {
    mockJSON(200, { keys: [{ kid: 'k2026-01', alg: 'EdDSA', fingerprint: 'abcdef0123456789', active: true }] });
    const { keys } = await licenseApi.publicKeys();
    expect(keys).toHaveLength(1);
    expect(keys[0].kid).toBe('k2026-01');
    expect(keys[0].fingerprint).toHaveLength(16);
  });
});

describe('helpers', () => {
  it('isActive', () => {
    expect(isActive(null)).toBe(false);
    expect(isActive({ ...sampleReport, status: 'active' })).toBe(true);
    expect(isActive({ ...sampleReport, status: 'grace' })).toBe(true);
    expect(isActive({ ...sampleReport, status: 'expired-past-grace' })).toBe(false);
    expect(isActive({ ...sampleReport, status: 'missing' })).toBe(false);
    expect(isActive({ ...sampleReport, status: 'not-yet-valid' })).toBe(false);
  });

  it('isReadOnly', () => {
    expect(isReadOnly(null)).toBe(false);
    expect(isReadOnly({ ...sampleReport, status: 'active' })).toBe(false);
    expect(isReadOnly({ ...sampleReport, status: 'grace' })).toBe(false);
    expect(isReadOnly({ ...sampleReport, status: 'expired-past-grace' })).toBe(true);
    expect(isReadOnly({ ...sampleReport, status: 'missing' })).toBe(false);
    expect(isReadOnly({ ...sampleReport, status: 'not-yet-valid' })).toBe(false);
  });

  it('statusLabel covers every status', () => {
    expect(statusLabel('active')).toBe('Active');
    expect(statusLabel('grace')).toBe('Grace');
    expect(statusLabel('expired-past-grace')).toBe('Expired');
    expect(statusLabel('missing')).toBe('No license');
    expect(statusLabel('not-yet-valid')).toBe('Not yet valid');
  });

  it('statusColor covers every status', () => {
    expect(statusColor('active')).toBe('green');
    expect(statusColor('grace')).toBe('yellow');
    expect(statusColor('expired-past-grace')).toBe('red');
    expect(statusColor('missing')).toBe('gray');
    expect(statusColor('not-yet-valid')).toBe('blue');
  });
});
