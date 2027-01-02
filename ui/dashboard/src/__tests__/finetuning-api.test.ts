/**
 * @jest-environment jsdom
 */
import {
  FineTuningApiError,
  listDatasets,
  getDataset,
  listJobs,
  getJob,
  createJob,
  cancelJob,
  getEvaluation,
  previewDataset,
  estimateJob,
  listBaseModels,
  listModels,
} from '@/lib/finetuning-api';

describe('finetuning-api', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const mockOk = (body: unknown, status = 200) =>
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });

  const mockErr = (status: number, body: unknown) =>
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });

  it('listDatasets builds the project-filtered URL', async () => {
    mockOk({ data: [], total: 0 });
    await listDatasets('proj_1', 10, 5);
    const url = (global.fetch as jest.Mock).mock.calls[0][0];
    expect(url).toMatch(/project_id=proj_1/);
    expect(url).toMatch(/limit=10/);
    expect(url).toMatch(/skip=5/);
  });

  it('listDatasets omits project_id when blank', async () => {
    mockOk({ data: [], total: 0 });
    await listDatasets();
    const url = (global.fetch as jest.Mock).mock.calls[0][0];
    expect(url).not.toMatch(/project_id/);
  });

  it('getDataset unwraps the data envelope', async () => {
    mockOk({ data: { id: 'ds_1', name: 'Test' } });
    const ds = await getDataset('ds_1');
    expect(ds).toEqual({ id: 'ds_1', name: 'Test' });
  });

  it('listJobs passes through total + items', async () => {
    mockOk({ data: [{ id: 'j1' }, { id: 'j2' }], total: 2 });
    const res = await listJobs();
    expect(res.data).toHaveLength(2);
    expect(res.total).toBe(2);
  });

  it('getJob unwraps envelope', async () => {
    mockOk({ data: { id: 'j_1', status: 'running' } });
    const j = await getJob('j_1');
    expect(j.id).toBe('j_1');
  });

  it('createJob POSTs the full body and unwraps response', async () => {
    mockOk({ data: { id: 'new_j', status: 'queued' } }, 202);
    const j = await createJob({
      name: 'Test',
      project_ids: ['p1'],
      provider: 'vertex',
      base_model: 'gemini-2.5-flash',
      method: 'supervised',
      source_signals: ['sft_exploration'],
      hyperparameters: { epochs: 3 },
      provider_config: {
        // Field keys and auth-method IDs match the Vertex schema in
        // finetuning/providerconfig/vertex/vertex.go — keeping the
        // test in sync with the real schema means a future rename
        // breaks this test (deliberately) instead of silently
        // diverging from the wire contract.
        fields: { project_id: 'gcp-test', location: 'us-central1', gcs_bucket: 'b' },
        auth_method: 'adc',
      },
    });
    expect(j.id).toBe('new_j');
    const opts = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({
      name: 'Test',
      provider: 'vertex',
      method: 'supervised',
      provider_config: { auth_method: 'adc' },
    });
  });

  it('cancelJob POSTs to the cancel endpoint', async () => {
    mockOk({ data: { id: 'j_1', status: 'cancelled' } });
    const j = await cancelJob('j_1');
    expect(j.status).toBe('cancelled');
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toMatch(/\/cancel$/);
  });

  it('getEvaluation returns null on 404 (never-evaluated job)', async () => {
    mockErr(404, { error: 'no evaluation for this job' });
    const ev = await getEvaluation('j_1');
    expect(ev).toBeNull();
  });

  it('getEvaluation rethrows non-404 errors', async () => {
    mockErr(500, { error: 'database down' });
    await expect(getEvaluation('j_1')).rejects.toBeInstanceOf(FineTuningApiError);
  });

  it('previewDataset POSTs project_ids + signals + sample_limit', async () => {
    mockOk({
      content_hash: 'abc',
      stats: { sft_count: 1, dpo_count: 0, kto_count: 0, total_tokens: 50 },
      held_out_count: 0,
      discoveries_scanned: 3,
      sample_examples: [],
    });
    const r = await previewDataset(['p1', 'p2'], ['sft_exploration'], 7);
    expect(r.content_hash).toBe('abc');
    const opts = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(JSON.parse(opts.body)).toEqual({
      project_ids: ['p1', 'p2'],
      signals: ['sft_exploration'],
      sample_limit: 7,
    });
  });

  it('estimateJob includes provider + base_model + epochs', async () => {
    mockOk({
      provider: 'vertex',
      base_model: 'gemini-2.5-flash',
      epochs: 3,
      content_hash: 'h',
      stats: { sft_count: 1, dpo_count: 0, kto_count: 0, total_tokens: 50 },
      approx_tokens: 100,
      approx_tokens_per_epoch: 100,
      approx_tokens_total: 300,
      sample_size: 1,
      discoveries_scanned: 1,
    });
    const r = await estimateJob(['p1'], ['sft_exploration'], 'vertex', 'gemini-2.5-flash', 3);
    expect(r.approx_tokens_total).toBe(300);
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body).toEqual({
      project_ids: ['p1'],
      signals: ['sft_exploration'],
      provider: 'vertex',
      base_model: 'gemini-2.5-flash',
      epochs: 3,
    });
  });

  it('listBaseModels reads from the per-provider endpoint', async () => {
    mockOk({ data: [{ id: 'gemini-2.5-flash', display_name: 'Gemini 2.5 Flash', methods: ['supervised'] }] });
    const m = await listBaseModels('vertex');
    expect(m).toHaveLength(1);
    expect(m[0].id).toBe('gemini-2.5-flash');
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toMatch(/providers\/vertex\/base-models$/);
  });

  it('listModels returns the rows directly', async () => {
    mockOk({ data: [{ id: 'm1' }, { id: 'm2' }] });
    const m = await listModels();
    expect(m).toHaveLength(2);
  });

  it('useModelInProject sends model_id + project_id in the body (path stays static)', async () => {
    // Regression coverage for the route shape: tuned-model IDs contain
    // slashes (Vertex resource names) so they must travel in the body,
    // not the URL path. The path must be the bare endpoint with no
    // model id segment. The wrapper also returns the backend's
    // structured response so the UI can render a confirmation without
    // a follow-up fetch.
    mockOk({ data: { model_id: 'projects/x/endpoints/y', project_id: 'p1', provider: 'vertex', base_model: 'gemini-2.5-flash' } });
    const { useModelInProject } = await import('@/lib/finetuning-api');
    const out = await useModelInProject('projects/x/endpoints/y', 'p1');
    expect(out).toEqual({
      model_id: 'projects/x/endpoints/y',
      project_id: 'p1',
      provider: 'vertex',
      base_model: 'gemini-2.5-flash',
    });
    const [url, opts] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('/api/finetuning/models/use-in-project');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({
      model_id: 'projects/x/endpoints/y',
      project_id: 'p1',
    });
  });

  it('FineTuningApiError carries status + parsed message', async () => {
    mockErr(503, { error: 'fine-tuning builder not initialised' });
    try {
      await previewDataset(['p1'], ['sft_exploration']);
      fail('expected to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(FineTuningApiError);
      expect((e as FineTuningApiError).status).toBe(503);
      expect((e as Error).message).toMatch(/builder not initialised/);
    }
  });

  it('handles 204 No Content from DELETE-style calls', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 204,
      text: () => Promise.resolve(''),
    });
    // Direct request via deleteDataset wrapper would also work, but we
    // exercise via createJob with a contrived 204 to assert the
    // 204-short-circuit branch in request().
    // (createJob normally returns 202; this test pins the helper.)
    const { deleteDataset } = await import('@/lib/finetuning-api');
    await expect(deleteDataset('ds_1')).resolves.toBeUndefined();
  });

  it('translates network failures into FineTuningApiError', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new TypeError('connection refused'));
    try {
      await listJobs();
      fail('expected to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(FineTuningApiError);
      expect((e as FineTuningApiError).status).toBe(0);
      expect((e as Error).message).toMatch(/Cannot reach DecisionBox/);
    }
  });
});
