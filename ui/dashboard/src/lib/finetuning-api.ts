// Enterprise API client for the fine-tuning plugin. Routes are mounted
// under /api/finetuning by the plugin's apiserver.RegisterRouteGroup
// hook. Every route requires the admin role; the request hits the
// global auth chain first.
//
// We deliberately do not share the community api.ts request helper —
// the response envelopes differ (community uses { data, error }; the
// finetuning plugin emits the same shape but the dashboard reads a
// couple of root-level fields like content_hash / sample_examples
// that the community helper would strip).

const API_BASE = '';

export class FineTuningApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'FineTuningApiError';
    this.status = status;
    this.code = code;
  }
}

interface RequestOpts {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    throw new FineTuningApiError(
      `Cannot reach DecisionBox API: ${(err as Error).message}`,
      0,
    );
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text }; }
  if (!res.ok) {
    const msg = (body as { error?: string })?.error ?? `HTTP ${res.status}`;
    throw new FineTuningApiError(msg, res.status);
  }
  return body as T;
}

// ---- Types --------------------------------------------------------

export type SignalType =
  | 'sft_exploration'
  | 'sft_analysis'
  | 'sft_recommendation'
  | 'sft_ask'
  | 'dpo_sql_fix'
  | 'kto_feedback';

export const ALL_SIGNALS: SignalType[] = [
  'sft_exploration',
  'sft_analysis',
  'sft_recommendation',
  'sft_ask',
  'dpo_sql_fix',
  'kto_feedback',
];

export const SIGNAL_LABELS: Record<SignalType, string> = {
  sft_exploration: 'SFT — Exploration (SQL author)',
  sft_analysis: 'SFT — Analysis (insights)',
  sft_recommendation: 'SFT — Recommendations',
  sft_ask: 'SFT — Ask (multi-turn)',
  dpo_sql_fix: 'DPO — SQL fix pairs',
  kto_feedback: 'KTO — User feedback',
};

// SIGNAL_METHODS maps each signal slug to its training method (SFT /
// DPO / KTO) so the wizard can group signals visually by method and
// the method-legend renders alongside the right rows.
export const SIGNAL_METHODS: Record<SignalType, 'SFT' | 'DPO' | 'KTO'> = {
  sft_exploration:    'SFT',
  sft_analysis:       'SFT',
  sft_recommendation: 'SFT',
  sft_ask:            'SFT',
  dpo_sql_fix:        'DPO',
  kto_feedback:       'KTO',
};

// SIGNAL_DESCRIPTIONS is the customer-facing copy: what the signal
// teaches the model and which DecisionBox surface it comes from.
// Kept as a flat map (not inline JSX) so the wizard can render it
// consistently and tests can assert it without parsing markup.
export const SIGNAL_DESCRIPTIONS: Record<SignalType, { name: string; teaches: string; source: string }> = {
  sft_exploration: {
    name: 'Exploration',
    teaches: 'Write SQL queries against your warehouse to investigate questions.',
    source: 'Discovery exploration steps — each query the agent wrote and the result it got back.',
  },
  sft_analysis: {
    name: 'Analysis',
    teaches: 'Extract structured insights from query results.',
    source: 'Discovery analysis steps — the JSON insight objects the agent produced from query data.',
  },
  sft_recommendation: {
    name: 'Recommendations',
    teaches: 'Turn insights into actionable, customer-facing recommendations.',
    source: 'Discovery recommendation logs — the recommendation objects the agent produced from insights.',
  },
  sft_ask: {
    name: 'Ask (multi-turn)',
    teaches: 'Hold a multi-turn conversation about your data — clarifying, citing, drilling in.',
    source: 'Ask sessions — each Q+A turn an analyst had with the assistant.',
  },
  dpo_sql_fix: {
    name: 'SQL fix pairs',
    teaches: 'Prefer corrected SQL over the original broken version when a query fails.',
    source: 'SQL fix-attempt history — the first failing query and the last successful fix of it.',
  },
  kto_feedback: {
    name: 'User feedback',
    teaches: 'Recognise which insights / recommendations users accepted versus rejected.',
    source: 'User feedback (👍 / 👎 on insights, recommendations, ask answers), bookmarks, and read-marks.',
  },
};

// SIGNAL_MIN_RECOMMENDED maps signals to the per-signal example
// count below which the wizard surfaces a soft "not enough data"
// hint. The threshold is a heuristic: above it the model has
// enough surface area to specialise; below it the resulting
// fine-tune is dominated by individual phrasing and rarely
// generalises. The wizard does NOT gate the checkbox on this —
// users can override for experimentation, and the cloud provider
// (e.g. Vertex) will reject a job that's actually too small to
// fine-tune at all. Signals not in the map have no minimum hint.
export const SIGNAL_MIN_RECOMMENDED: Partial<Record<SignalType, number>> = {
  // Ask-SFT generalises poorly below ~200 sessions: the answer
  // distribution is dominated by individual analyst phrasing and
  // the fine-tune ends up over-fitting tool-call shape rather
  // than learning the underlying Q+A reasoning.
  sft_ask: 200,
};

// METHOD_DEFINITIONS is the legend the wizard renders at the top of
// the Signals step so a non-ML user can read SFT / DPO / KTO without
// looking them up.
export const METHOD_DEFINITIONS: Record<'SFT' | 'DPO' | 'KTO', { name: string; blurb: string }> = {
  SFT: {
    name: 'Supervised fine-tuning',
    blurb: 'The model learns to produce a target answer given a prompt. Each example is a (prompt → target answer) pair.',
  },
  DPO: {
    name: 'Direct Preference Optimization',
    blurb: 'The model learns from preference pairs — for each prompt, a "chosen" answer and a "rejected" answer. Pushes the model toward the chosen style.',
  },
  KTO: {
    name: 'Kahneman–Tversky Optimization',
    blurb: 'The model learns from binary feedback (👍 / 👎) on individual answers. Simpler than DPO when you don\'t have explicit chosen/rejected pairs.',
  },
};

// ROLE_DESCRIPTIONS labels the three OpenAI-style chat roles the
// canonical-JSONL examples use. Surfaced as a small legend on the
// sample-preview area so a customer who hasn't seen messages JSONL
// before can read the transcripts immediately.
export const ROLE_DESCRIPTIONS: Record<string, string> = {
  system: 'Sets the model\'s behaviour and context for the rest of the conversation.',
  user: 'The question or instruction the model needs to respond to.',
  assistant: 'The target answer the model should learn to produce.',
};

export type JobMethod = 'supervised' | 'dpo' | 'kto';
export type Provider = 'vertex' | 'bedrock' | 'azure' | 'openai' | 'ollama';
export type JobStatus =
  | 'queued'
  | 'building'
  | 'uploading'
  | 'validating'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';
export type DatasetStatus = 'queued' | 'building' | 'ready' | 'failed';

export interface DatasetScope {
  project_ids: string[];
  date_from?: string;
  date_to?: string;
}

export interface DatasetStats {
  sft_count: number;
  dpo_count: number;
  kto_count: number;
  total_tokens: number;
  // by_signal: per-signal example counts keyed by SignalType
  // (e.g. {"sft_ask": 87, "sft_analysis": 412}). The wizard's
  // recommended-minimum soft warning reads this so the warning
  // applies to any signal — not just sft_analysis which happens
  // to also be tagged with area metadata.
  by_signal?: Record<string, number>;
  // by_signal_per_area: SFT-analysis breakdown keyed by
  // "signal:area" (e.g. {"sft_analysis:retention": 38}). Kept for
  // area-aware previews and downstream tools that already consume
  // it; do NOT use it for per-signal totals — use by_signal.
  by_signal_per_area?: Record<string, number>;
}

export interface Hyperparameters {
  epochs?: number;
  lr_multiplier?: number;
  batch_size?: number;
  validation_split?: number;
}

export interface InferencePrice {
  input: number;
  output: number;
}

export interface Dataset {
  id: string;
  name: string;
  scope: DatasetScope;
  content_hash: string;
  source_signals: SignalType[];
  stats: DatasetStats;
  schema: string;
  storage_ref: string;
  storage_bytes: number;
  held_out_count: number;
  created_by: string;
  created_at: string;
  builder_image: string;
  status: DatasetStatus;
  build_error?: string;
  built_by_job_id?: string;
}

export interface Job {
  id: string;
  name: string;
  scope: DatasetScope;
  dataset_id?: string;
  provider: Provider;
  base_model: string;
  method: JobMethod;
  source_signals?: SignalType[];
  hyperparameters: Hyperparameters;
  provider_job_id?: string;
  status: JobStatus;
  status_reason?: string;
  submitted_by: string;
  submitted_at: string;
  started_at?: string;
  completed_at?: string;
  result_model_id?: string;
  result_metrics?: Record<string, unknown>;
  evaluation_id?: string;
  estimated_training_usd?: number;
  estimated_inference_usd_per_million?: InferencePrice;
  next_poll_at: string;
  provider_config: ProviderConfigState;
}

// ProviderConfigState is the per-job provider settings the
// worker reads to talk to the provider. Fields is a flat
// string->string map keyed by ProviderConfigField.key; auth_method
// names the chosen AuthMethod.id declared by the provider's schema.
export interface ProviderConfigState {
  fields: Record<string, string>;
  auth_method: string;
}

// ProviderConfigFieldType matches the server-side `Type` strings
// (string | credential | select). `credential` renders a file
// upload; the stored value is never returned by GET endpoints.
export type ProviderConfigFieldType = 'string' | 'credential' | 'select';

export interface ProviderConfigField {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  type: ProviderConfigFieldType;
  default?: string;
  placeholder?: string;
  options?: string[];
}

export interface ProviderAuthMethod {
  id: string;
  name: string;
  description: string;
  fields: ProviderConfigField[];
}

export interface ProviderSchema {
  provider: string;
  display_name: string;
  auth_methods: ProviderAuthMethod[];
  fields: ProviderConfigField[];
}

// ProviderConfigPayload is the wire shape every provider-config
// bearing endpoint accepts (create, patch, test-connection). The
// dashboard's ProviderConfigForm produces values in this shape.
export interface ProviderConfigPayload {
  fields: Record<string, string>;
  auth_method: string;
  credential_blob?: string;
  credential_already_stored?: boolean;
}

export interface EvalSamplePair {
  prompt: string;
  base_output: string;
  tuned_output: string;
  judge_note?: string;
}

// SignalScores carries the numeric metric averages for one model across
// the held-out partition of one signal type. The Go side always emits
// all three fields (omitempty intentionally absent so a real measured 0
// like ValidSQL=0 across every prediction round-trips through JSON
// instead of vanishing). Fields are typed optional here so the
// dashboard defends against partial payloads from older builds, but
// the contract is: only the field matching the signal type is
// meaningful. Readers MUST consult SignalMetrics.signal_type:
//   - SQL signals (sft_exploration, dpo_sql_fix): valid_sql
//   - Analysis signals (sft_analysis, sft_recommendation): schema_valid
//   - Ask signal (sft_ask): quality (LLM-judge 0..1 score)
export interface SignalScores {
  valid_sql?: number;
  schema_valid?: number;
  quality?: number;
}

export interface SignalMetrics {
  signal_type: string;
  sample_count: number;
  base: SignalScores;
  tuned: SignalScores;
  tuned_wins: number;
  base_wins: number;
  ties: number;
}

export interface Evaluation {
  id: string;
  job_id: string;
  dataset_id: string;
  // held_out_count is the number of examples the runner attempted to
  // score from the held-out partition (after MaxSamples cap, before
  // skip filters). scored_count is the subset that actually
  // contributed to per-signal totals — examples can be skipped when
  // they lack a user prompt / assistant reference, lack signal
  // metadata, or carry a signal type without a wired scorer. UI
  // shows "Scored {scored_count} of {held_out_count}".
  held_out_count: number;
  scored_count: number;
  base_model: string;
  tuned_model: string;
  per_signal: SignalMetrics[];
  sample_pairs: EvalSamplePair[];
  judge_model?: string;
  judge_tokens_in?: number;
  judge_tokens_out?: number;
  created_at: string;
}

export interface JobLogEntry {
  id: string;
  job_id: string;
  project_id: string;
  timestamp: string;
  phase: string;
  level: string;
  message: string;
  detail?: Record<string, unknown>;
  duration_ms?: number;
}

export interface TunedModel {
  id: string;
  display_name: string;
  provider: Provider;
  base_model: string;
  job_id: string;
  project_ids: string[];
  input_price_per_million?: number;
  output_price_per_million?: number;
}

export interface BaseModel {
  id: string;
  display_name: string;
  methods: JobMethod[];
}

export interface ExampleMessage {
  role: string;
  content: string;
}

// SampleExample mirrors the shape the builder emits into per-signal
// JSONL: `messages` is the model-facing transcript and `_metadata`
// carries the lineage fields the dashboard surfaces in the preview
// (project_id, discovery_id, source signal slug, partition, etc.).
// Field names match what `finetuning/dataset/signals/` writes — the
// metadata bag is open-ended so newer signals can attach extra
// telemetry (e.g. insight_count, recommendation_count) without a
// schema change here.
export interface SampleExampleMetadata {
  project_id?: string;
  discovery_id?: string;
  step?: number;
  area_id?: string;
  source?: SignalType;
  partition?: string;
  ask_session_id?: string;
  [key: string]: unknown;
}

export interface SampleExample {
  messages: ExampleMessage[];
  _metadata?: SampleExampleMetadata;
}

export interface PreviewResponse {
  content_hash: string;
  stats: DatasetStats;
  held_out_count: number;
  discoveries_scanned: number;
  sample_examples: SampleExample[];
}

export interface EstimateResponse {
  provider: string;
  base_model: string;
  epochs: number;
  content_hash: string;
  stats: DatasetStats;
  approx_tokens: number;
  approx_tokens_per_epoch: number;
  approx_tokens_total: number;
  sample_size: number;
  discoveries_scanned: number;
}

export interface SampleDatasetResponse {
  dataset_id: string;
  examples: SampleExample[];
  stats: DatasetStats;
  persisted_stats: DatasetStats;
  current_content_hash: string;
  persisted_content_hash: string;
}

// Envelope shape: list endpoints return { data, total?, limit?, skip? };
// single-doc endpoints return { data }. Some endpoints (preview / estimate
// / sample) inline their fields at the top level — surfaced via the
// PreviewResponse / EstimateResponse / SampleDatasetResponse types above.

interface ListEnvelope<T> { data: T[]; total?: number; limit?: number; skip?: number; }
interface DocEnvelope<T> { data: T; }

// ---- Datasets -----------------------------------------------------

export async function listDatasets(
  projectId?: string,
  limit = 50,
  skip = 0,
): Promise<ListEnvelope<Dataset>> {
  const params = new URLSearchParams();
  if (projectId) params.set('project_id', projectId);
  params.set('limit', String(limit));
  params.set('skip', String(skip));
  return request(`/api/finetuning/datasets?${params}`);
}

export async function getDataset(id: string): Promise<Dataset> {
  const env = await request<DocEnvelope<Dataset>>(`/api/finetuning/datasets/${id}`);
  return env.data;
}

export async function sampleDataset(
  id: string,
  limit = 20,
  signal?: SignalType,
): Promise<SampleDatasetResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (signal) params.set('signal', signal);
  return request(`/api/finetuning/datasets/${id}/preview?${params}`);
}

export async function deleteDataset(id: string): Promise<void> {
  await request(`/api/finetuning/datasets/${id}`, { method: 'DELETE' });
}

export async function previewDataset(
  projectIds: string[],
  signals?: SignalType[],
  sampleLimit = 5,
): Promise<PreviewResponse> {
  return request('/api/finetuning/datasets/preview', {
    method: 'POST',
    body: { project_ids: projectIds, signals, sample_limit: sampleLimit },
  });
}

// ---- Jobs ---------------------------------------------------------

export interface CreateJobRequest {
  name: string;
  project_ids: string[];
  provider: Provider;
  base_model: string;
  method: JobMethod;
  source_signals: SignalType[];
  hyperparameters: Hyperparameters;
  provider_config: ProviderConfigPayload;
}

// ---- Provider schemas ---------------------------------------------

// listProviderSchemas returns every provider that registered a
// schema in the running API binary. Exposed for telemetry /
// debugging surfaces; the wizard fetches one schema at a time via
// getProviderSchema(provider) since it already knows the provider
// id from its (deliberately curated) PROVIDER_OPTIONS list.
export async function listProviderSchemas(): Promise<ProviderSchema[]> {
  const env = await request<ListEnvelope<ProviderSchema>>(
    '/api/finetuning/provider-schemas',
  );
  return env.data ?? [];
}

export async function getProviderSchema(
  provider: string,
): Promise<ProviderSchema> {
  const env = await request<DocEnvelope<ProviderSchema>>(
    `/api/finetuning/provider-schemas/${provider}`,
  );
  return env.data;
}

export interface TestConnectionResult {
  ok: boolean;
  error?: string;
}

export async function testProviderConnection(
  provider: string,
  payload: ProviderConfigPayload,
): Promise<TestConnectionResult> {
  return request<TestConnectionResult>(
    `/api/finetuning/provider-schemas/${provider}/test-connection`,
    { method: 'POST', body: payload },
  );
}

// normalizeJob defends the dashboard against `null`-shaped fields
// that Go's encoding/json produces for nil maps. On the Go side
// `ProviderConfig.Fields` is `map[string]string`, which marshals to
// JSON `null` when nil — common for jobs created before the
// per-job-provider-config feature existed, or any job where the
// builder didn't seed defaults. Every Job-returning client funnel
// passes the response through this so consumers always see
// `provider_config.fields` as `Record<string, string>` (possibly
// empty), never null. Done at the client layer so component code
// doesn't have to defend against the same shape repeatedly.
function normalizeJob(j: Job): Job {
  if (j.provider_config && j.provider_config.fields == null) {
    j.provider_config = {
      ...j.provider_config,
      fields: {},
    };
  }
  return j;
}

export async function patchJobConfig(
  jobId: string,
  payload: ProviderConfigPayload,
): Promise<Job> {
  const env = await request<DocEnvelope<Job>>(
    `/api/finetuning/jobs/${jobId}/config`,
    { method: 'PATCH', body: payload },
  );
  return normalizeJob(env.data);
}

export async function listJobs(
  projectId?: string,
  limit = 50,
  skip = 0,
): Promise<ListEnvelope<Job>> {
  const params = new URLSearchParams();
  if (projectId) params.set('project_id', projectId);
  params.set('limit', String(limit));
  params.set('skip', String(skip));
  const env = await request<ListEnvelope<Job>>(`/api/finetuning/jobs?${params}`);
  return { ...env, data: (env.data ?? []).map(normalizeJob) };
}

export async function getJob(id: string): Promise<Job> {
  const env = await request<DocEnvelope<Job>>(`/api/finetuning/jobs/${id}`);
  return normalizeJob(env.data);
}

export async function getJobLogs(id: string, limit = 200): Promise<JobLogEntry[]> {
  const env = await request<ListEnvelope<JobLogEntry>>(
    `/api/finetuning/jobs/${id}/logs?limit=${limit}`,
  );
  return env.data ?? [];
}

export async function createJob(req: CreateJobRequest): Promise<Job> {
  const env = await request<DocEnvelope<Job>>('/api/finetuning/jobs', {
    method: 'POST',
    body: req,
  });
  return normalizeJob(env.data);
}

export async function cancelJob(id: string): Promise<Job> {
  const env = await request<DocEnvelope<Job>>(`/api/finetuning/jobs/${id}/cancel`, {
    method: 'POST',
  });
  return normalizeJob(env.data);
}

export async function getEvaluation(jobId: string): Promise<Evaluation | null> {
  try {
    const env = await request<DocEnvelope<Evaluation>>(
      `/api/finetuning/jobs/${jobId}/evaluation`,
    );
    return env.data;
  } catch (err) {
    if (err instanceof FineTuningApiError && err.status === 404) return null;
    throw err;
  }
}

export async function reEvaluate(jobId: string): Promise<Evaluation> {
  const env = await request<DocEnvelope<Evaluation>>(
    `/api/finetuning/jobs/${jobId}/re-evaluate`,
    { method: 'POST' },
  );
  return env.data;
}

export async function estimateJob(
  projectIds: string[],
  signals: SignalType[],
  provider: Provider,
  baseModel: string,
  epochs: number,
): Promise<EstimateResponse> {
  return request('/api/finetuning/jobs/estimate', {
    method: 'POST',
    body: {
      project_ids: projectIds,
      signals,
      provider,
      base_model: baseModel,
      epochs,
    },
  });
}

// ---- Models -------------------------------------------------------

export async function listModels(projectId?: string): Promise<TunedModel[]> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const env = await request<ListEnvelope<TunedModel>>(`/api/finetuning/models${qs}`);
  return env.data ?? [];
}

export async function deleteModel(id: string): Promise<void> {
  await request(`/api/finetuning/models/${id}`, { method: 'DELETE' });
}

// Resolved assignment shape echoed by the backend so the dashboard
// can render a confirmation without an extra fetch.
export interface UseInProjectResult {
  model_id: string;
  project_id: string;
  provider: Provider;
  base_model: string;
}

// Tuned-model IDs are provider-shaped resource names; Vertex emits
// values like `projects/.../endpoints/...` which contain slashes.
// For THIS endpoint specifically, model_id travels in the JSON body
// so slashes round-trip without any path-segment encoding. Other
// /api/finetuning/models/* surfaces (e.g. DELETE) still take the id
// in the URL path; callers exercising those must encode it.
export async function useModelInProject(modelId: string, projectId: string): Promise<UseInProjectResult> {
  const env = await request<DocEnvelope<UseInProjectResult>>(`/api/finetuning/models/use-in-project`, {
    method: 'POST',
    body: { model_id: modelId, project_id: projectId },
  });
  return env.data;
}

// ---- Providers ----------------------------------------------------

export async function listBaseModels(provider: Provider): Promise<BaseModel[]> {
  const env = await request<ListEnvelope<BaseModel>>(
    `/api/finetuning/providers/${provider}/base-models`,
  );
  return env.data ?? [];
}
