import { api, ApiError, AnalysisAreaConfig, DEFAULT_WAREHOUSE_ID, Project, ProjectPrompts, enabledAnalysisAreas, resolvePrimaryDatasourceId, _resetReauthGuardForTests, _reauth } from '@/lib/api';

// Mock fetch globally
const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  mockFetch.mockClear();
});

function mockSuccess(data: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ data }),
  });
}

function mockError(status: number, error: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    json: async () => ({ error }),
  });
}

// --- Providers ---

describe('api.listLLMProviders', () => {
  it('returns provider metadata', async () => {
    const providers = [
      { id: 'claude', name: 'Claude', description: 'test', config_fields: [{ key: 'api_key', label: 'API Key', required: true, type: 'string' }] },
    ];
    mockSuccess(providers);

    const result = await api.listLLMProviders();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('claude');
    expect(result[0].config_fields).toHaveLength(1);
    expect(result[0].config_fields[0].key).toBe('api_key');
  });
});

describe('api.listWarehouseProviders', () => {
  it('returns provider metadata with config fields', async () => {
    const providers = [
      { id: 'bigquery', name: 'BigQuery', description: 'test', config_fields: [
        { key: 'project_id', label: 'GCP Project', required: true, type: 'string' },
        { key: 'dataset', label: 'Dataset', required: true, type: 'string' },
      ]},
    ];
    mockSuccess(providers);

    const result = await api.listWarehouseProviders();
    expect(result[0].config_fields).toHaveLength(2);
    expect(result[0].config_fields[0].key).toBe('project_id');
  });
});

// --- System ---

describe('api.getSystemInfo', () => {
  it('returns the component inventory', async () => {
    mockSuccess({
      components: [
        { name: 'API', kind: 'service', version: '1.2.3', commit: 'abc1234' },
        { name: 'Schema indexing', kind: 'worker', runs_in: 'API', version: '1.2.3', note: 'shares its image version' },
      ],
    });

    const result = await api.getSystemInfo();
    expect(result.components).toHaveLength(2);
    expect(result.components[0].name).toBe('API');
    expect(result.components[1].kind).toBe('worker');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/system'),
      expect.any(Object)
    );
  });
});

// --- Domain Packs (CRUD) ---

describe('api.listDomainPacks', () => {
  it('returns all domain packs', async () => {
    const packs = [
      { id: 'dp-1', slug: 'gaming', name: 'Gaming', is_published: true, categories: [] },
      { id: 'dp-2', slug: 'ecommerce', name: 'E-Commerce', is_published: true, categories: [] },
    ];
    mockSuccess(packs);

    const result = await api.listDomainPacks();
    expect(result).toHaveLength(2);
    expect(result[0].slug).toBe('gaming');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domain-packs'),
      expect.any(Object)
    );
  });
});

describe('api.getDomainPack', () => {
  it('includes slug in URL', async () => {
    mockSuccess({ id: 'dp-1', slug: 'gaming', name: 'Gaming' });
    const result = await api.getDomainPack('gaming');
    expect(result.slug).toBe('gaming');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domain-packs/gaming'),
      expect.any(Object)
    );
  });

  it('throws on not found', async () => {
    mockError(404, 'domain pack not found: nonexistent');
    await expect(api.getDomainPack('nonexistent')).rejects.toThrow('domain pack not found');
  });
});

describe('api.createDomainPack', () => {
  it('sends POST with pack data', async () => {
    const pack = { slug: 'fintech', name: 'FinTech', is_published: true };
    mockSuccess({ id: 'dp-3', ...pack });

    const result = await api.createDomainPack(pack);
    expect(result.slug).toBe('fintech');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/domain-packs');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ slug: 'fintech', name: 'FinTech' });
  });

  it('throws on duplicate slug', async () => {
    mockError(409, 'domain pack with slug "gaming" already exists');
    await expect(api.createDomainPack({ slug: 'gaming' })).rejects.toThrow('already exists');
  });
});

describe('api.updateDomainPack', () => {
  it('sends PUT with slug in URL', async () => {
    mockSuccess({ id: 'dp-1', slug: 'gaming', name: 'Updated Gaming' });
    await api.updateDomainPack('gaming', { name: 'Updated Gaming' });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/domain-packs/gaming');
    expect(opts.method).toBe('PUT');
  });
});

describe('api.deleteDomainPack', () => {
  it('sends DELETE', async () => {
    mockSuccess({ deleted: 'gaming' });
    const result = await api.deleteDomainPack('gaming');
    expect(result.deleted).toBe('gaming');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/domain-packs/gaming');
    expect(opts.method).toBe('DELETE');
  });
});

describe('api.importDomainPack', () => {
  it('sends POST with portable format', async () => {
    const portable = {
      format: 'decisionbox-domain-pack',
      format_version: 1,
      pack: { slug: 'fintech', name: 'FinTech' },
    };
    mockSuccess({ id: 'dp-3', slug: 'fintech', name: 'FinTech' });

    const result = await api.importDomainPack(portable as never);
    expect(result.slug).toBe('fintech');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/domain-packs/import');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ format: 'decisionbox-domain-pack' });
  });
});

describe('api.exportDomainPack', () => {
  it('returns portable format', async () => {
    const portable = {
      format: 'decisionbox-domain-pack',
      format_version: 1,
      pack: { slug: 'gaming', name: 'Gaming' },
    };
    mockSuccess(portable);

    const result = await api.exportDomainPack('gaming');
    expect(result.format).toBe('decisionbox-domain-pack');
    expect(result.pack.slug).toBe('gaming');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domain-packs/gaming/export'),
      expect.any(Object)
    );
  });
});

// --- Domains ---

describe('api.listDomains', () => {
  it('returns domains on success', async () => {
    const domains = [{ id: 'gaming', categories: [{ id: 'match3', name: 'Match-3', description: '' }] }];
    mockSuccess(domains);

    const result = await api.listDomains();
    expect(result).toEqual(domains);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domains'),
      expect.any(Object)
    );
  });

  it('throws on API error', async () => {
    mockError(500, 'internal error');
    await expect(api.listDomains()).rejects.toThrow('internal error');
  });
});

describe('api.listCategories', () => {
  it('includes domain in URL', async () => {
    mockSuccess([]);
    await api.listCategories('gaming');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domains/gaming/categories'),
      expect.any(Object)
    );
  });
});

describe('api.getProfileSchema', () => {
  it('includes domain and category in URL', async () => {
    mockSuccess({ properties: {} });
    await api.getProfileSchema('gaming', 'match3');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/domains/gaming/categories/match3/schema'),
      expect.any(Object)
    );
  });
});

describe('api.getAnalysisAreas', () => {
  it('returns analysis areas', async () => {
    const areas = [{ id: 'churn', name: 'Churn', description: '', keywords: [], is_base: true, priority: 1 }];
    mockSuccess(areas);

    const result = await api.getAnalysisAreas('gaming', 'match3');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('churn');
  });
});

// --- Projects ---

describe('api.createProject', () => {
  it('sends POST with project data', async () => {
    const project = { id: '123', name: 'Test', domain: 'gaming', category: 'match3' };
    mockSuccess(project);

    const result = await api.createProject({ name: 'Test', domain: 'gaming', category: 'match3' });
    expect(result.id).toBe('123');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ name: 'Test', domain: 'gaming' });
  });

  it('throws on validation error', async () => {
    mockError(400, 'name is required');
    await expect(api.createProject({})).rejects.toThrow('name is required');
  });
});

describe('api.listProjects', () => {
  it('returns project list', async () => {
    mockSuccess([{ id: '1', name: 'P1' }, { id: '2', name: 'P2' }]);
    const result = await api.listProjects();
    expect(result).toHaveLength(2);
  });

  it('returns empty array', async () => {
    mockSuccess([]);
    const result = await api.listProjects();
    expect(result).toEqual([]);
  });
});

describe('api.getProject', () => {
  it('includes id in URL', async () => {
    mockSuccess({ id: 'abc', name: 'Test' });
    await api.getProject('abc');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/abc'),
      expect.any(Object)
    );
  });

  it('throws on not found', async () => {
    mockError(404, 'project not found');
    await expect(api.getProject('nonexistent')).rejects.toThrow('project not found');
  });
});

describe('api.updateProject', () => {
  it('sends PUT', async () => {
    mockSuccess({ id: 'abc', name: 'Updated' });
    await api.updateProject('abc', { name: 'Updated' });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/abc');
    expect(opts.method).toBe('PUT');
  });
});

describe('api.deleteProject', () => {
  it('sends DELETE', async () => {
    mockSuccess({ deleted: 'abc' });
    const result = await api.deleteProject('abc');
    expect(result.deleted).toBe('abc');

    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('DELETE');
  });
});

// --- Discovery ---

describe('api.triggerDiscovery', () => {
  it('sends POST', async () => {
    mockSuccess({ status: 'accepted', message: 'queued' });
    const result = await api.triggerDiscovery('proj-1');
    expect(result.status).toBe('accepted');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/discover');
    expect(opts.method).toBe('POST');
  });
});

describe('api.listDiscoveries', () => {
  it('returns discoveries for project', async () => {
    mockSuccess([{ id: 'd1', total_steps: 50 }]);
    const result = await api.listDiscoveries('proj-1');
    expect(result).toHaveLength(1);
  });
});

describe('api.getLatestDiscovery', () => {
  it('returns latest discovery', async () => {
    mockSuccess({ id: 'd1', total_steps: 42, insights: [] });
    const result = await api.getLatestDiscovery('proj-1');
    expect(result.total_steps).toBe(42);
  });

  it('throws when no discoveries', async () => {
    mockError(404, 'no discoveries found');
    await expect(api.getLatestDiscovery('proj-1')).rejects.toThrow('no discoveries found');
  });
});

describe('api.getDiscoveryByDate', () => {
  it('includes date in URL', async () => {
    mockSuccess({ id: 'd1' });
    await api.getDiscoveryByDate('proj-1', '2026-03-10');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/discoveries/2026-03-10'),
      expect.any(Object)
    );
  });
});

describe('api.getProjectStatus', () => {
  it('returns status', async () => {
    mockSuccess({ project_id: 'proj-1' });
    const result = await api.getProjectStatus('proj-1');
    expect(result.project_id).toBe('proj-1');
  });
});

// --- Prompts ---

describe('api.getPrompts', () => {
  it('includes project id in URL', async () => {
    mockSuccess({ exploration: 'explore prompt', recommendations: 'rec prompt' });
    const result = await api.getPrompts('proj-1');
    expect(result.exploration).toBe('explore prompt');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/prompts'),
      expect.any(Object)
    );
  });
});

describe('api.updatePrompts', () => {
  it('sends PUT with prompts data', async () => {
    const prompts = { exploration: 'new prompt', recommendations: 'new rec' };
    mockSuccess(prompts);
    await api.updatePrompts('proj-1', prompts as never);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/prompts');
    expect(opts.method).toBe('PUT');
    expect(JSON.parse(opts.body)).toMatchObject({ exploration: 'new prompt' });
  });
});

// enabledAnalysisAreas is what the Run discovery picker lists (#573). Before
// this it listed the DOMAIN PACK's areas, which seeds a project's playbook once
// at creation and then knows nothing about it — so a custom area could not be
// run from the UI at all, and an area switched off was still offered.
describe('enabledAnalysisAreas', () => {
  const area = (over: Partial<AnalysisAreaConfig>): AnalysisAreaConfig => ({
    name: '', description: '', keywords: [], prompt: '',
    is_base: false, is_custom: false, priority: 0, enabled: true,
    ...over,
  });
  const prompts = (areas: Record<string, AnalysisAreaConfig>): ProjectPrompts => ({
    exploration: '', recommendations: '', base_context: '', analysis_areas: areas,
  });

  it('lists a custom area the domain pack never had', () => {
    expect(enabledAnalysisAreas(prompts({
      churn: area({ name: 'Churn', priority: 1 }),
      cart_abandonment: area({ name: 'Cart Abandonment', is_custom: true, priority: 2 }),
    }))).toEqual([
      { id: 'churn', name: 'Churn' },
      { id: 'cart_abandonment', name: 'Cart Abandonment' },
    ]);
  });

  it('omits an area switched off on the playbook', () => {
    // Offering a disabled area is how a run that analysed nothing got started:
    // the agent drops it before the id is ever matched.
    expect(enabledAnalysisAreas(prompts({
      churn: area({ name: 'Churn', priority: 1 }),
      levels: area({ name: 'Level Difficulty', priority: 2, enabled: false }),
    }))).toEqual([{ id: 'churn', name: 'Churn' }]);
  });

  it('orders by priority, then by id', () => {
    // Priority is the Playbook page's own order. The id breaks a tie, so two
    // areas sharing a priority — which a custom area and a seeded one can —
    // still list the same way on every render.
    expect(enabledAnalysisAreas(prompts({
      zeta: area({ name: 'Zeta', priority: 2 }),
      beta: area({ name: 'Beta', priority: 1 }),
      alpha: area({ name: 'Alpha', priority: 2 }),
    })).map((a) => a.id)).toEqual(['beta', 'alpha', 'zeta']);
  });

  it('falls back to the id when an area has been saved with a blank name', () => {
    // Name is a free-text field on the Playbook page; blank would render an
    // unlabelled checkbox.
    expect(enabledAnalysisAreas(prompts({ churn: area({ name: '' }) })))
      .toEqual([{ id: 'churn', name: 'churn' }]);
  });

  it('is empty for a project whose prompts were never seeded', () => {
    // GET /prompts answers null for such a project, and the endpoint's
    // declared type does not admit that.
    expect(enabledAnalysisAreas(null)).toEqual([]);
    expect(enabledAnalysisAreas({} as ProjectPrompts)).toEqual([]);
    expect(enabledAnalysisAreas(prompts({}))).toEqual([]);
  });
});

// --- Runs ---

describe('api.getRun', () => {
  it('returns run status', async () => {
    mockSuccess({ id: 'run-1', status: 'running', phase: 'exploration', progress: 42 });
    const result = await api.getRun('run-1');
    expect(result.status).toBe('running');
    expect(result.progress).toBe(42);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/runs/run-1'),
      expect.any(Object)
    );
  });
});

describe('api.cancelRun', () => {
  it('sends DELETE to run endpoint', async () => {
    mockSuccess({ status: 'cancelled', message: 'run cancelled' });
    const result = await api.cancelRun('run-1');
    expect(result.status).toBe('cancelled');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/runs/run-1');
    expect(opts.method).toBe('DELETE');
  });
});

// --- Feedback ---
//
// Every feedback call answers with the finding's TargetFeedback: the caller's
// own rating plus the totals. A card has to show both, and neither is
// answerable from a listing of rows with no reader in it.

describe('api.submitFeedback', () => {
  it('sends POST and returns the target with mine and the totals', async () => {
    const fb = { target_type: 'insight', target_id: 'i-1', rating: 'like', comment: 'good' };
    mockSuccess({
      discovery_id: 'disc-1', target_type: 'insight', target_id: 'i-1',
      mine: { id: 'fb-1', user_id: 'alice', rating: 'like', comment: 'good' },
      likes: 8, dislikes: 1,
    });
    const result = await api.submitFeedback('disc-1', fb);
    expect(result.mine?.rating).toBe('like');
    expect(result.likes).toBe(8);
    expect(result.dislikes).toBe(1);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/discoveries/disc-1/feedback');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ target_type: 'insight', rating: 'like' });
  });
});

describe('api.listFeedback', () => {
  it('returns one entry per rated target', async () => {
    mockSuccess([
      { discovery_id: 'disc-1', target_type: 'insight', target_id: 'i-1', mine: { id: 'fb-1', rating: 'like' }, likes: 3, dislikes: 0 },
      { discovery_id: 'disc-1', target_type: 'insight', target_id: 'i-2', mine: null, likes: 8, dislikes: 1 },
    ]);
    const result = await api.listFeedback('disc-1');
    expect(result).toHaveLength(2);
    // A finding others rated is not a finding YOU rated.
    expect(result[1].mine).toBeNull();
    expect(result[1].likes).toBe(8);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/discoveries/disc-1/feedback'),
      expect.any(Object)
    );
  });
});

describe('api.withdrawFeedback', () => {
  it('sends DELETE addressed by target, not by row id', async () => {
    mockSuccess({
      discovery_id: 'disc-1', target_type: 'insight', target_id: 'i-1',
      mine: null, likes: 7, dislikes: 1,
    });
    const result = await api.withdrawFeedback('disc-1', { target_type: 'insight', target_id: 'i-1' });
    expect(result.mine).toBeNull();
    expect(result.likes).toBe(7);

    const [url, opts] = mockFetch.mock.calls[0];
    // The run's own feedback path — the server keys the delete on the caller,
    // so there is no row id to send and no way to reach anyone else's.
    expect(url).toContain('/api/v1/discoveries/disc-1/feedback');
    expect(opts.method).toBe('DELETE');
    expect(JSON.parse(opts.body)).toEqual({ target_type: 'insight', target_id: 'i-1' });
  });
});

// --- Pricing ---

describe('api.getPricing', () => {
  it('returns pricing data', async () => {
    mockSuccess({ llm: { claude: {} }, warehouse: { bigquery: {} } });
    const result = await api.getPricing();
    expect(result.llm).toBeDefined();
    expect(result.warehouse).toBeDefined();
  });
});

describe('api.updatePricing', () => {
  it('sends PUT with pricing', async () => {
    const pricing = { llm: { claude: {} }, warehouse: { bigquery: {} } };
    mockSuccess(pricing);
    await api.updatePricing(pricing as never);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/pricing');
    expect(opts.method).toBe('PUT');
  });
});

// --- Secrets ---

describe('api.setSecret', () => {
  it('sends PUT with value', async () => {
    mockSuccess({ key: 'api_key', masked: 'sk-***', status: 'created' });
    const result = await api.setSecret('proj-1', 'api_key', 'sk-secret');
    expect(result.key).toBe('api_key');
    expect(result.masked).toBe('sk-***');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/secrets/api_key');
    expect(opts.method).toBe('PUT');
    expect(JSON.parse(opts.body)).toMatchObject({ value: 'sk-secret' });
  });
});

describe('api.listSecrets', () => {
  it('returns secret entries', async () => {
    mockSuccess([{ key: 'api_key', masked: 'sk-***', updated_at: '2026-03-20' }]);
    const result = await api.listSecrets('proj-1');
    expect(result).toHaveLength(1);
    expect(result[0].key).toBe('api_key');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/secrets'),
      expect.any(Object)
    );
  });
});

// --- Connection Testing ---

describe('api.testWarehouse', () => {
  it('sends POST', async () => {
    mockSuccess({ success: true, provider: 'bigquery', datasets: ['analytics'] });
    const result = await api.testWarehouse('proj-1');
    expect(result.success).toBe(true);
    expect(result.provider).toBe('bigquery');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/test/warehouse');
    expect(opts.method).toBe('POST');
  });
});

describe('api.testLLM', () => {
  it('sends POST', async () => {
    mockSuccess({ success: true, provider: 'claude', model: 'claude-sonnet-4-20250514' });
    const result = await api.testLLM('proj-1');
    expect(result.success).toBe(true);
    expect(result.model).toBe('claude-sonnet-4-20250514');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/test/llm');
    expect(opts.method).toBe('POST');
  });
});

// --- Discovery by ID ---

describe('api.getDiscoveryById', () => {
  it('includes discovery id in URL', async () => {
    mockSuccess({ id: 'disc-abc', total_steps: 30 });
    const result = await api.getDiscoveryById('disc-abc');
    expect(result.id).toBe('disc-abc');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/discoveries/disc-abc'),
      expect.any(Object)
    );
  });
});

// --- Trigger Discovery with options ---

describe('api.triggerDiscovery with options', () => {
  it('sends areas and max_steps in body', async () => {
    mockSuccess({ status: 'accepted', run_id: 'run-1' });
    const result = await api.triggerDiscovery('proj-1', { areas: ['churn', 'retention'], max_steps: 20 });
    expect(result.run_id).toBe('run-1');

    const [, opts] = mockFetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    expect(body.areas).toEqual(['churn', 'retention']);
    expect(body.max_steps).toBe(20);
  });

  it('sends no body when no options', async () => {
    mockSuccess({ status: 'accepted' });
    await api.triggerDiscovery('proj-1');

    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.body).toBeUndefined();
  });

  it('forwards min_steps when provided', async () => {
    mockSuccess({ status: 'accepted', run_id: 'run-min' });
    await api.triggerDiscovery('proj-1', { max_steps: 100, min_steps: 70 });

    const [, opts] = mockFetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    expect(body.max_steps).toBe(100);
    expect(body.min_steps).toBe(70);
  });

  it('forwards explicit min_steps=0 to disable the floor', async () => {
    mockSuccess({ status: 'accepted' });
    await api.triggerDiscovery('proj-1', { min_steps: 0 });

    const [, opts] = mockFetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    // Explicit zero must survive JSON round-trip (regression: an earlier
    // `if (min_steps)` guard would have dropped it, letting the server
    // apply its 60% default instead of honouring the user's disable).
    expect(body).toHaveProperty('min_steps', 0);
  });

  it('omits min_steps entirely when not provided (server computes default)', async () => {
    mockSuccess({ status: 'accepted' });
    await api.triggerDiscovery('proj-1', { max_steps: 50 });

    const [, opts] = mockFetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    expect(body.max_steps).toBe(50);
    expect(body).not.toHaveProperty('min_steps');
  });
});

// --- Error Handling ---

describe('error handling', () => {
  it('throws with error message from API', async () => {
    mockError(500, 'database connection failed');
    await expect(api.listProjects()).rejects.toThrow('database connection failed');
  });

  it('throws with status code when no error message', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({}),
    });
    await expect(api.listProjects()).rejects.toThrow('API error: 503');
  });

  it('handles network failure with helpful message', async () => {
    mockFetch.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(api.listProjects()).rejects.toThrow('Cannot connect to DecisionBox API');
  });
});

// --- Embedding Providers ---

describe('api.listEmbeddingProviders', () => {
  it('returns embedding provider metadata', async () => {
    const providers = [{ id: 'openai', name: 'OpenAI', models: [{ id: 'text-embedding-3-small', name: 'Small', dimensions: 1536 }], config_fields: [] }];
    mockSuccess(providers);

    const result = await api.listEmbeddingProviders();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('openai');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/providers/embedding'),
      expect.any(Object)
    );
  });
});

// --- Vector Search ---

describe('api.searchInsights', () => {
  it('sends POST with search request', async () => {
    const resp = { results: [{ id: 'ins-1', type: 'insight', score: 0.9, name: 'Test', description: '', discovery_id: 'd1', discovered_at: '' }], embedding_model: 'text-embedding-3-small' };
    mockSuccess(resp);

    const result = await api.searchInsights('proj-1', { query: 'churn', limit: 5 });
    expect(result.results).toHaveLength(1);
    expect(result.results[0].score).toBe(0.9);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/search');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ query: 'churn', limit: 5 });
  });
});

describe('api.crossProjectSearch', () => {
  it('sends POST to global search endpoint', async () => {
    mockSuccess({ results: [], embedding_model: 'text-embedding-3-small' });

    await api.crossProjectSearch({ query: 'retention', embedding_model: 'text-embedding-3-small', limit: 10 });

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/search');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ query: 'retention' });
  });
});

describe('api.askInsights', () => {
  it('sends POST with question', async () => {
    const resp = { answer: 'Based on the data...', sources: [], model: 'claude-sonnet', session_id: 'sess-1' };
    mockSuccess(resp);

    const result = await api.askInsights('proj-1', { question: 'What is the churn rate?', limit: 5 });
    expect(result.answer).toContain('Based on');
    expect(result.session_id).toBe('sess-1');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/ask');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ question: 'What is the churn rate?' });
  });
});

// --- Standalone Insights & Recommendations ---

describe('api.listStandaloneInsights', () => {
  it('includes limit and offset in URL', async () => {
    mockSuccess([{ id: 'ins-1', name: 'Test Insight' }]);
    const result = await api.listStandaloneInsights('proj-1', 10, 5);
    expect(result).toHaveLength(1);

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/insights?limit=10&offset=5'),
      expect.any(Object)
    );
  });

  it('uses default limit and offset', async () => {
    mockSuccess([]);
    await api.listStandaloneInsights('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/insights?limit=50&offset=0'),
      expect.any(Object)
    );
  });
});

describe('api.getStandaloneInsight', () => {
  it('includes insight id in URL', async () => {
    mockSuccess({ id: 'ins-1', name: 'Test Insight' });
    const result = await api.getStandaloneInsight('proj-1', 'ins-1');
    expect(result.id).toBe('ins-1');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/insights/ins-1'),
      expect.any(Object)
    );
  });
});

describe('api.listStandaloneRecommendations', () => {
  it('includes limit and offset in URL', async () => {
    mockSuccess([{ id: 'rec-1', title: 'Test Recommendation' }]);
    const result = await api.listStandaloneRecommendations('proj-1', 20, 0);
    expect(result).toHaveLength(1);

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/recommendations?limit=20&offset=0'),
      expect.any(Object)
    );
  });

  it('uses default limit and offset', async () => {
    mockSuccess([]);
    await api.listStandaloneRecommendations('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/recommendations?limit=50&offset=0'),
      expect.any(Object)
    );
  });
});

describe('api.getStandaloneRecommendation', () => {
  it('includes recommendation id in URL', async () => {
    mockSuccess({ id: 'rec-1', title: 'Test Recommendation' });
    const result = await api.getStandaloneRecommendation('proj-1', 'rec-1');
    expect(result.id).toBe('rec-1');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/recommendations/rec-1'),
      expect.any(Object)
    );
  });
});

// --- Search History ---

describe('api.listSearchHistory', () => {
  it('includes limit in URL', async () => {
    mockSuccess([{ query: 'churn', created_at: '2026-04-08T00:00:00Z' }]);
    const result = await api.listSearchHistory('proj-1', 10);
    expect(result).toHaveLength(1);

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/search/history?limit=10'),
      expect.any(Object)
    );
  });

  it('uses default limit', async () => {
    mockSuccess([]);
    await api.listSearchHistory('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/search/history?limit=20'),
      expect.any(Object)
    );
  });
});

// --- Ask Sessions ---

describe('api.listAskSessions', () => {
  it('includes limit in URL', async () => {
    mockSuccess([{ id: 'sess-1', title: 'First chat', message_count: 3 }]);
    const result = await api.listAskSessions('proj-1', 30);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('sess-1');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/ask/sessions?limit=30'),
      expect.any(Object)
    );
  });

  it('uses default limit', async () => {
    mockSuccess([]);
    await api.listAskSessions('proj-1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/ask/sessions?limit=20'),
      expect.any(Object)
    );
  });
});

describe('api.getAskSession', () => {
  it('includes session id in URL', async () => {
    mockSuccess({ id: 'sess-1', title: 'Chat', messages: [] });
    const result = await api.getAskSession('proj-1', 'sess-1');
    expect(result.id).toBe('sess-1');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/ask/sessions/sess-1'),
      expect.any(Object)
    );
  });
});

describe('api.deleteAskSession', () => {
  it('sends DELETE', async () => {
    mockSuccess({ status: 'deleted' });
    const result = await api.deleteAskSession('proj-1', 'sess-1');
    expect(result.status).toBe('deleted');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/ask/sessions/sess-1');
    expect(opts.method).toBe('DELETE');
  });
});

// --- Bookmark lists / bookmarks / reads ---

describe('api.listBookmarkLists', () => {
  it('GETs project-scoped lists', async () => {
    mockSuccess([{ id: 'l1', name: 'Retention', project_id: 'proj-1', user_id: 'anonymous', item_count: 0, created_at: '', updated_at: '' }]);
    const result = await api.listBookmarkLists('proj-1');
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Retention');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/projects/proj-1/lists'),
      expect.any(Object)
    );
  });
});

describe('api.createBookmarkList', () => {
  it('POSTs name, description, color', async () => {
    mockSuccess({ id: 'l1', name: 'R', project_id: 'proj-1', user_id: 'anonymous', item_count: 0, created_at: '', updated_at: '' });
    await api.createBookmarkList('proj-1', { name: 'R', color: '#2b7' });
    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ name: 'R', color: '#2b7' });
  });
});

describe('api.getBookmarkList', () => {
  it('returns list with resolved items', async () => {
    mockSuccess({
      id: 'l1', name: 'R', project_id: 'proj-1', user_id: 'anonymous', item_count: 1,
      created_at: '', updated_at: '',
      items: [{ bookmark: { id: 'b1', list_id: 'l1', project_id: 'proj-1', user_id: 'anonymous', discovery_id: 'd1', target_type: 'insight', target_id: 'i1', created_at: '' }, target: { id: 'i1', name: 'X' } }],
    });
    const result = await api.getBookmarkList('proj-1', 'l1');
    expect(result.items).toHaveLength(1);
    expect(result.items[0].bookmark.target_type).toBe('insight');
  });
});

describe('api.updateBookmarkList', () => {
  it('PATCHes partial fields', async () => {
    mockSuccess({ id: 'l1', name: 'New', project_id: 'proj-1', user_id: 'anonymous', item_count: 0, created_at: '', updated_at: '' });
    await api.updateBookmarkList('proj-1', 'l1', { name: 'New' });
    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('PATCH');
    expect(JSON.parse(opts.body)).toEqual({ name: 'New' });
  });
});

describe('api.deleteBookmarkList', () => {
  it('sends DELETE', async () => {
    mockSuccess({ status: 'deleted' });
    await api.deleteBookmarkList('proj-1', 'l1');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('DELETE');
    expect(url).toContain('/api/v1/projects/proj-1/lists/l1');
  });
});

describe('api.addBookmark', () => {
  it('POSTs target to list items', async () => {
    mockSuccess({ id: 'b1', list_id: 'l1', project_id: 'proj-1', user_id: 'anonymous', discovery_id: 'd1', target_type: 'insight', target_id: 'i1', created_at: '' });
    await api.addBookmark('proj-1', 'l1', { target_type: 'insight', target_id: 'i1', discovery_id: 'd1' });
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/lists/l1/items');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({ target_type: 'insight', target_id: 'i1' });
  });
});

describe('api.removeBookmark', () => {
  it('DELETEs by bookmark id', async () => {
    mockSuccess({ status: 'deleted' });
    await api.removeBookmark('proj-1', 'l1', 'b1');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('DELETE');
    expect(url).toContain('/api/v1/projects/proj-1/lists/l1/items/b1');
  });
});

describe('api.listsContaining', () => {
  it('URL-encodes query params', async () => {
    mockSuccess(['l1', 'l2']);
    const ids = await api.listsContaining('proj-1', 'insight', 'i space/1');
    expect(ids).toEqual(['l1', 'l2']);
    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain('target_type=insight');
    expect(url).toContain('target_id=i%20space%2F1');
  });
});

describe('api.markRead', () => {
  it('POSTs target to reads endpoint', async () => {
    mockSuccess({ target_id: 'i1', read_at: '2026-04-17T00:00:00Z' });
    await api.markRead('proj-1', 'insight', 'i1');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/projects/proj-1/reads');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toEqual({ target_type: 'insight', target_id: 'i1' });
  });
});

describe('api.markUnread', () => {
  it('DELETEs with body (not 204) to stay compatible with request()', async () => {
    mockSuccess({ status: 'unread' });
    await api.markUnread('proj-1', 'insight', 'i1');
    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe('DELETE');
    expect(JSON.parse(opts.body)).toEqual({ target_type: 'insight', target_id: 'i1' });
  });
});

describe('api.listReadIDs', () => {
  it('returns array of target ids', async () => {
    mockSuccess(['i1', 'i2']);
    const result = await api.listReadIDs('proj-1', 'insight');
    expect(result).toEqual(['i1', 'i2']);
  });
});

// resolvePrimaryDatasourceId must mirror the Go models.PrimaryWarehouse
// resolution so the settings history queries the id the agent stamps runs
// under — across legacy, explicit-primary, implicit-primary, and id-less cases.
describe('resolvePrimaryDatasourceId', () => {
  const p = (over: Partial<Project>): Project => ({ warehouse: {} as Project['warehouse'], ...over } as Project);

  it('legacy single-warehouse project → reserved default', () => {
    expect(resolvePrimaryDatasourceId(p({}))).toBe(DEFAULT_WAREHOUSE_ID);
  });

  it('multi-warehouse with a matching primary id → that id', () => {
    expect(resolvePrimaryDatasourceId(p({
      primary_warehouse_id: 'wh_b',
      warehouses: [{ id: 'wh_a' }, { id: 'wh_b' }] as Project['warehouses'],
    }))).toBe('wh_b');
  });

  it('multi-warehouse with an UNSET primary id → first warehouse id (backend fallback)', () => {
    expect(resolvePrimaryDatasourceId(p({
      warehouses: [{ id: 'wh_a' }, { id: 'wh_b' }] as Project['warehouses'],
    }))).toBe('wh_a');
  });

  it('multi-warehouse with an UNKNOWN primary id → first warehouse id (backend fallback)', () => {
    expect(resolvePrimaryDatasourceId(p({
      primary_warehouse_id: 'wh_gone',
      warehouses: [{ id: 'wh_a' }, { id: 'wh_b' }] as Project['warehouses'],
    }))).toBe('wh_a');
  });

  it('multi-warehouse with an id-less first warehouse → reserved default', () => {
    expect(resolvePrimaryDatasourceId(p({
      warehouses: [{ provider: 'postgres' }] as Project['warehouses'],
    }))).toBe(DEFAULT_WAREHOUSE_ID);
  });
});

// A 401 is an authentication failure, not a data error. request() must hand off
// to the auth layer (reload → the dashboard middleware re-gates and redirects)
// instead of throwing a generic ApiError that pages render as "…not found".
describe('request() — 401 re-authentication handoff', () => {
  let reloadSpy: jest.SpyInstance;

  beforeEach(() => {
    _resetReauthGuardForTests();
    window.sessionStorage.clear();
    // Spy on the navigation seam — jsdom's window.location can't be stubbed.
    reloadSpy = jest.spyOn(_reauth, 'navigate').mockImplementation(() => {});
  });

  afterEach(() => {
    reloadSpy.mockRestore();
    _resetReauthGuardForTests();
    window.sessionStorage.clear();
  });

  function mock401() {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'invalid or expired token' }),
    });
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('reloads the page and does not reject the caller on a 401', async () => {
    mock401();
    let settled = false;
    // The returned promise never settles (the page is unloading); guard the
    // await so the test doesn't hang.
    void api.getSystemInfo().then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await flush();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(window.sessionStorage.getItem('dbx:reauth-at')).not.toBeNull();
  });

  it('reloads at most once when several requests 401 concurrently', async () => {
    mock401();
    mock401();
    mock401();
    void api.getSystemInfo().catch(() => {});
    void api.listReadIDs('p', 'insight').catch(() => {});
    void api.listLLMProviders().catch(() => {});
    await flush();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT reload again if a 401 recurs within the guard window (no loop)', async () => {
    // Simulate a just-completed reload by pre-seeding the guard timestamp.
    window.sessionStorage.setItem('dbx:reauth-at', String(Date.now()));
    mock401();
    // Falls through to the normal error path → the caller sees a 401 ApiError.
    await expect(api.getSystemInfo()).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('reloads again once the guard window has elapsed', async () => {
    window.sessionStorage.setItem(
      'dbx:reauth-at',
      String(Date.now() - 11_000), // older than REAUTH_MIN_INTERVAL_MS (10s)
    );
    mock401();
    void api.getSystemInfo().catch(() => {});
    await flush();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('clears the guard on a successful response so a later expiry re-triggers', async () => {
    window.sessionStorage.setItem('dbx:reauth-at', String(Date.now() - 11_000));
    mockSuccess({ components: [] });
    await api.getSystemInfo();
    expect(window.sessionStorage.getItem('dbx:reauth-at')).toBeNull();
  });

  it('still throws a normal ApiError for non-401 failures', async () => {
    mockError(404, 'not found');
    await expect(api.getSystemInfo()).rejects.toBeInstanceOf(ApiError);
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('does not navigate (and throws normally) when sessionStorage is unavailable', async () => {
    // Private-mode / sandboxed-iframe contexts: without a durable guard we can't
    // prevent a reload loop, so fall through to the normal 401 error path rather
    // than reloading blindly.
    const setItemSpy = jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('QuotaExceededError');
      });
    try {
      mock401();
      await expect(api.getSystemInfo()).rejects.toMatchObject({
        name: 'ApiError',
        status: 401,
      });
      expect(reloadSpy).not.toHaveBeenCalled();
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

// --- Schema editor ---

describe('api.listSchemaEditorTables', () => {
  it('builds the query (datasource_id + search + limit) and returns the table list', async () => {
    mockSuccess({ tables: [{ table: 'dbo.orders', row_count: 5, columns: [], blurb: 'x', has_blurb: true }], total: 1, truncated: false, datasource_id: 'default' });
    const res = await api.listSchemaEditorTables('p1', 'default', 'ord', 50);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/tables?datasource_id=default&search=ord&limit=50',
      expect.anything(),
    );
    expect(res.tables[0].table).toBe('dbo.orders');
    expect(res.total).toBe(1);
  });

  it('omits empty optional params', async () => {
    mockSuccess({ tables: [], total: 0, truncated: false, datasource_id: '' });
    await api.listSchemaEditorTables('p1');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/tables',
      expect.anything(),
    );
  });
});

describe('api.updateSchemaEditorTable', () => {
  it('PUTs the edit with table + datasource in the query and the input as the body', async () => {
    mockSuccess({ table: 'dbo.orders', row_count: 5, columns: [], blurb: 'new', has_blurb: true });
    const res = await api.updateSchemaEditorTable('p1', 'dbo.orders', { blurb: 'new' }, 'default');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/tables?datasource_id=default&table=dbo.orders',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ blurb: 'new' }) }),
    );
    expect(res.blurb).toBe('new');
  });

  it('URL-encodes a table name and works without a datasource id', async () => {
    mockSuccess({ table: 'a b.orders', row_count: 0, columns: [], blurb: '', has_blurb: false });
    await api.updateSchemaEditorTable('p1', 'a b.orders', { keywords: ['x'] });
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/tables?table=a+b.orders',
      expect.objectContaining({ method: 'PUT' }),
    );
  });
});

describe('api.deleteSchemaEditorTable', () => {
  it('DELETEs with table + datasource in the query', async () => {
    mockSuccess({ deleted: 'dbo.orders' });
    const res = await api.deleteSchemaEditorTable('p1', 'dbo.orders', 'default');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/tables?datasource_id=default&table=dbo.orders',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(res.deleted).toBe('dbo.orders');
  });
});

describe('api.listSchemaEdits', () => {
  it('returns the audit trail + since_last_index count', async () => {
    mockSuccess({ edits: [{ project_id: 'p1', datasource_id: 'default', table: 'dbo.orders', action: 'blurb_edit', at: '2026-09-17T00:00:00Z' }], since_last_index: 2 });
    const res = await api.listSchemaEdits('p1', 'default');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/v1/projects/p1/schema-editor/edits?datasource_id=default',
      expect.anything(),
    );
    expect(res.since_last_index).toBe(2);
    expect(res.edits).toHaveLength(1);
  });
});

// --- Resume (#438) ---

describe('api.pauseRun', () => {
  it('POSTs to the run-scoped pause endpoint and returns the deadline', async () => {
    mockSuccess({
      status: 'pause_requested', run_id: 'run-1', attempt: 1,
      pause_deadline_at: '2026-01-01T00:30:00Z',
    });

    const result = await api.pauseRun('run-1');

    // "pause_requested", not "paused": the agent writes the status when it
    // reaches a clean seam, which can be minutes later.
    expect(result.status).toBe('pause_requested');
    expect(result.pause_deadline_at).toBe('2026-01-01T00:30:00Z');

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/runs/run-1/pause');
    expect(opts.method).toBe('POST');
  });

  it('surfaces a 409 as an ApiError carrying the server message', async () => {
    // The most useful refusal names the phase — the run is past the point
    // where stopping is free — so the UI has to be able to show it verbatim
    // rather than a generic failure.
    mockError(409, 'run is past the point where it can be paused (phase: recommendations)');

    const err = await api.pauseRun('run-1').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.message).toContain('phase: recommendations');
  });
});

describe('api.resumeRun', () => {
  it('POSTs to the run-scoped resume endpoint and returns the attempt', async () => {
    mockSuccess({ status: 'resumed', run_id: 'run-1', attempt: 2 });

    const result = await api.resumeRun('run-1');

    expect(result.status).toBe('resumed');
    expect(result.attempt).toBe(2);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain('/api/v1/runs/run-1/resume');
    expect(opts.method).toBe('POST');
  });

  it('surfaces a 409 as an ApiError carrying the server message', async () => {
    // The refusals are real answers — the checkpoint expired, the run is not
    // resumable, another request got there first — so the UI must be able to
    // show what the server said rather than a generic failure.
    mockError(409, 'no checkpoint to resume from — it expired or was never written');

    // One mocked response, so assert both facts about the same rejection.
    const err = await api.resumeRun('run-1').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.message).toBe('no checkpoint to resume from — it expired or was never written');
  });
});
