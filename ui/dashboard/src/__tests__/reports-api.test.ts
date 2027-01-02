/**
 * Reports API client.
 *
 * The wire shape is hand-synced with the Go structs, so these tests pin the
 * exact paths and field names the server expects — a rename on either side
 * shows up here rather than as a silent 404 in the dashboard.
 */

import {
  describeMetrics,
  downloadURL,
  formatBytes,
  reportArtifactsOf,
  reportsApi,
  type ReportVersion,
} from '@/lib/reports-api';

const okJSON = (data: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => ({ data }),
});

describe('reportsApi', () => {
  afterEach(() => jest.restoreAllMocks());

  it('lists a project’s reports with the total', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      okJSON({ reports: [{ id: 'r1', title: 'Q3' }], total: 120, offset: 0 }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const page = await reportsApi.list('p1', { limit: 25 });

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/p1/reports?limit=25', undefined);
    expect(page.reports).toHaveLength(1);
    // The total is what lets the library offer older reports instead of
    // silently showing the most recent page as if it were everything.
    expect(page.total).toBe(120);
  });

  it('pages into older reports', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJSON({ reports: [], total: 120, offset: 50 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await reportsApi.list('p1', { limit: 50, offset: 50 });

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/p1/reports?limit=50&offset=50', undefined);
  });

  it('narrows the list to one conversation when asked', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJSON({ reports: [], total: 0, offset: 0 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await reportsApi.list('p1', { sessionId: 's1' });

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/p1/reports?session_id=s1', undefined);
  });

  it('returns an empty page rather than undefined when there is nothing', async () => {
    global.fetch = jest.fn().mockResolvedValue(okJSON(null)) as unknown as typeof fetch;
    await expect(reportsApi.list('p1')).resolves.toEqual({ reports: [], total: 0, offset: 0 });
  });

  it('regenerates, optionally into another format', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJSON({ report_id: 'r1', version: 2 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await reportsApi.regenerate('p1', 'r1', 'pptx');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/projects/p1/reports/r1/regenerate',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ format: 'pptx' }) }),
    );
  });

  it('sends an empty body when no format is given', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJSON({ version: 2 }));
    global.fetch = fetchMock as unknown as typeof fetch;

    await reportsApi.regenerate('p1', 'r1');

    expect(fetchMock.mock.calls[0][1].body).toBe('{}');
  });

  it('deletes without expecting a body back', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 204, json: async () => ({}) });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(reportsApi.remove('p1', 'r1')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/projects/p1/reports/r1',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('uploads a style reference as multipart form data', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okJSON({ approximated: false, style_profile: {} }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const file = new File(['x'], 'brand.pptx');

    await reportsApi.uploadStyleReference('p1', 's1', file);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/v1/projects/p1/ask/sessions/s1/style-reference');
    expect(init.method).toBe('POST');
    // FormData, not JSON: the browser sets the multipart boundary itself, so
    // setting Content-Type by hand would break the upload.
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers).toBeUndefined();
  });

  it('surfaces the server’s error message', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ error: 'macro-enabled documents cannot be used' }),
    }) as unknown as typeof fetch;

    await expect(reportsApi.list('p1')).rejects.toThrow('macro-enabled documents cannot be used');
  });

  it('explains a connection failure rather than leaking the raw error', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('boom')) as unknown as typeof fetch;
    await expect(reportsApi.list('p1')).rejects.toThrow(/Cannot connect to DecisionBox API/);
  });
});

describe('downloadURL', () => {
  it('points at the latest version by default', () => {
    expect(downloadURL('p1', 'r1')).toBe('/api/v1/projects/p1/reports/r1/download');
  });

  it('points at a specific version when asked', () => {
    expect(downloadURL('p1', 'r1', 3)).toBe('/api/v1/projects/p1/reports/r1/download/3');
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '—'],
    [512, '512 B'],
    [2048, '2 KB'],
    [5 * 1024 * 1024, '5.0 MB'],
  ])('renders %i as %s', (bytes, want) => {
    expect(formatBytes(bytes as number)).toBe(want);
  });
});

describe('describeMetrics', () => {
  const version = (metrics: Partial<ReportVersion['metrics']>): ReportVersion => ({
    version: 1,
    source: '',
    format: 'pdf',
    size_bytes: 0,
    created_at: '',
    metrics: { pages: 0, slides: 0, sheets: 0, charts_embedded: 0, tables_embedded: 0, ...metrics },
  });

  it('describes only the measurements the format actually has', () => {
    expect(describeMetrics(version({ pages: 3, tables_embedded: 1 }))).toBe('3 pages · 1 table');
    expect(describeMetrics(version({ slides: 1 }))).toBe('1 slide');
    expect(describeMetrics(version({ sheets: 2, charts_embedded: 2 }))).toBe('2 sheets · 2 charts');
  });

  it('falls back to a dash when there is nothing to report', () => {
    expect(describeMetrics(version({}))).toBe('—');
  });
});

describe('reportArtifactsOf', () => {
  // What the report tool puts in its event when it produced a document.
  const produced = (over: Record<string, unknown> = {}) => ({
    name: 'generate_report',
    output: {
      report_id: 'r1',
      version: 1,
      title: 'On-Time Delivery',
      format: 'pdf',
      download_path: '/api/v1/projects/p1/reports/r1/download/1',
      ...over,
    },
  });

  it('offers a produced document for download', () => {
    expect(reportArtifactsOf([produced()], 'p1')).toEqual([{
      reportId: 'r1',
      version: 1,
      title: 'On-Time Delivery',
      format: 'pdf',
      href: downloadURL('p1', 'r1', 1),
    }]);
  });

  it('offers nothing for a call that produced nothing', () => {
    // Listing what a report could be built from, and reading a source back
    // before editing it, both come back without a download path.
    const inventory = { name: 'generate_report', output: { steps: [], message: 'inventory only' } };
    const readBack = { name: 'edit_report', output: { report_id: 'r1', version: 1, format: 'pdf', source: '# Title' } };
    expect(reportArtifactsOf([inventory, readBack], 'p1')).toEqual([]);
  });

  it('ignores a failed call, and tools that are not reports', () => {
    expect(reportArtifactsOf([{ ...produced(), error: 'renderer unavailable' }], 'p1')).toEqual([]);
    expect(reportArtifactsOf([{ ...produced(), name: 'query_data' }], 'p1')).toEqual([]);
  });

  it('refuses a path that is not the one this report would be fetched from', () => {
    // A tool event is stored data. The button points at the report the event
    // names, or there is no button.
    expect(reportArtifactsOf([produced({ download_path: 'https://elsewhere.example/steal' })], 'p1')).toEqual([]);
    expect(reportArtifactsOf([produced({ download_path: '/api/v1/projects/p2/reports/r1/download/1' })], 'p1')).toEqual([]);
    // Right shape, wrong report: the path must match the id and version beside it.
    expect(reportArtifactsOf([produced({ download_path: '/api/v1/projects/p1/reports/r9/download/1' })], 'p1')).toEqual([]);
    expect(reportArtifactsOf([produced()], 'p2')).toEqual([]);
  });

  it('offers one download per report — the newest version of it', () => {
    // A turn that generates a document and then corrects its layout produces
    // two versions of one report; only the corrected one is worth handing over.
    const v2 = produced({ version: 2, download_path: '/api/v1/projects/p1/reports/r1/download/2' });
    const other = produced({
      report_id: 'r2', title: 'Revenue', format: 'xlsx',
      download_path: '/api/v1/projects/p1/reports/r2/download/1',
    });
    const got = reportArtifactsOf([produced(), { ...v2, name: 'edit_report' }, other], 'p1');
    expect(got.map(a => [a.reportId, a.version])).toEqual([['r1', 2], ['r2', 1]]);
  });

  it('skips an unusable event rather than throwing', () => {
    expect(reportArtifactsOf(undefined, 'p1')).toEqual([]);
    expect(reportArtifactsOf([{ name: 'generate_report' }], 'p1')).toEqual([]);
    expect(reportArtifactsOf([{ name: 'generate_report', output: 'not an object' }], 'p1')).toEqual([]);
    expect(reportArtifactsOf([produced({ version: 0 })], 'p1')).toEqual([]);
    expect(reportArtifactsOf([produced({ format: 'exe' })], 'p1')).toEqual([]);
  });
});
