import { diagnosticsApi, statusColor, GenerateResponse } from '@/lib/diagnostics-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockJSON(status: number, body: unknown, ok = true) {
  mockFetch.mockResolvedValueOnce({ ok, status, json: async () => body });
}

const sampleResponse: GenerateResponse = {
  bundle_id: 'abc123',
  generated_at: '2026-09-01T12:00:00Z',
  expires_at: '2026-09-01T12:30:00Z',
  filename: 'dbx-support-bundle-global-20260901-120000.zip',
  scope: { kind: 'global' },
  verdict: '# summary\nSuspect LLM endpoint.',
  manifest: {
    schema_version: 1,
    generated_at: '2026-09-01T12:00:00Z',
    scope: { kind: 'global' },
    generator: { version: '1.0.0', commit: 'abc', build_date: '2026-09-01' },
    collectors: [{ name: 'deployment', status: 'ok', duration_ms: 5 }],
    redaction: { total: 3, counts: { 'aws-key': 3 } },
  },
  redaction_report: 'redaction report body',
};

describe('diagnosticsApi.generate', () => {
  it('POSTs the scope and returns the response', async () => {
    mockJSON(200, sampleResponse);
    const res = await diagnosticsApi.generate({ scope: 'global' });
    expect(res.bundle_id).toBe('abc123');
    expect(res.manifest.redaction.total).toBe(3);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/v1/support-bundle/generate');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ scope: 'global' });
  });

  it('surfaces the server error message', async () => {
    mockJSON(400, { error: 'project_id is required for scope=project' }, false);
    await expect(diagnosticsApi.generate({ scope: 'project' })).rejects.toThrow(/project_id is required/);
  });

  it('attaches the HTTP status to thrown errors', async () => {
    mockJSON(503, { error: 'not ready' }, false);
    await expect(diagnosticsApi.generate({ scope: 'global' })).rejects.toMatchObject({ status: 503 });
  });
});

describe('diagnosticsApi.download', () => {
  it('builds a per-bundle download URL', () => {
    expect(diagnosticsApi.downloadUrl('abc 123')).toBe('/api/v1/support-bundle/abc%20123/download');
  });

  it('returns the blob body', async () => {
    const blob = new Blob(['zip'], { type: 'application/zip' });
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, blob: async () => blob });
    const out = await diagnosticsApi.download('abc123');
    expect(out).toBe(blob);
  });

  it('throws on a failed download', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, blob: async () => new Blob() });
    await expect(diagnosticsApi.download('missing')).rejects.toThrow(/Download failed/);
  });
});

describe('statusColor', () => {
  it('maps collector statuses to colors', () => {
    expect(statusColor('ok')).toBe('green');
    expect(statusColor('unavailable')).toBe('yellow');
    expect(statusColor('error')).toBe('red');
  });
});
