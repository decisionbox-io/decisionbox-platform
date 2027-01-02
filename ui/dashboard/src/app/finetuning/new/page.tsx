'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Alert, Anchor, Button, Card, Checkbox, Code, Divider, Grid, Group, Loader,
  MultiSelect, NumberInput, Select, Stack, Text, TextInput, Title,
} from '@mantine/core';
import Link from 'next/link';
import {
  IconAlertCircle, IconArrowLeft, IconArrowRight, IconLock, IconRocket,
} from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { api, Project } from '@/lib/api';
import { useRole } from '@/lib/role';
import {
  ALL_SIGNALS, SignalType, JobMethod, Provider,
  BaseModel, EstimateResponse, PreviewResponse,
  ProviderConfigPayload, ProviderSchema,
  previewDataset, estimateJob, listBaseModels, createJob,
  getProviderSchema,
  SIGNAL_MIN_RECOMMENDED,
} from '@/lib/finetuning-api';
import { ProviderConfigForm } from '@/components/finetuning/ProviderConfigForm';
import { FineTuningTabs } from '@/components/finetuning/FineTuningTabs';
import { WizardStepper } from '@/components/finetuning/WizardStepper';
import { AdvancedToggle } from '@/components/finetuning/AdvancedToggle';
import { SignalCard } from '@/components/finetuning/SignalCard';
import { MethodLegend } from '@/components/finetuning/MethodLegend';
import { SignalsPreviewTable } from '@/components/finetuning/SignalsPreviewTable';
import { SamplesTable } from '@/components/finetuning/SamplesTable';
import { resolveSupportedMethods, snapMethod } from '@/components/finetuning/methodSelection';

const breadcrumb = [
  { label: 'Fine-Tuning', href: '/finetuning' },
  { label: 'New job' },
];

// PROVIDER_OPTIONS lists the providers the wizard accepts. Only
// providers that are actually wired end-to-end appear here — adding
// a row to this list is the gate for the wizard surfacing it.
const PROVIDER_OPTIONS: { value: Provider; label: string }[] = [
  { value: 'vertex', label: 'Google Vertex AI (Gemini)' },
];

const METHOD_OPTIONS: { value: JobMethod; label: string }[] = [
  { value: 'supervised', label: 'Supervised (SFT)' },
  { value: 'dpo', label: 'DPO (preference pairs)' },
  { value: 'kto', label: 'KTO (binary feedback)' },
];

// METHOD_LABELS mirrors METHOD_OPTIONS so we can render a single
// method's name in the Select description when only one is supported
// without iterating the list.
// signalWarning returns the inline soft-warning the SignalCard
// renders below a signal's description when it's selected, the
// preview has loaded, and the per-signal count falls below the
// recommended minimum. Returns undefined otherwise (no warning).
//
// Reads preview.stats.by_signal, the true per-signal example count
// the builder stamps (e.g. {"sft_ask": 87}). Earlier versions of
// this code summed preview.stats.by_signal_per_area entries by
// signal prefix, but that field only carries sft_analysis:<area>
// keys — so the warning never fired for sft_ask (the one signal in
// SIGNAL_MIN_RECOMMENDED today). When the preview doesn't carry
// by_signal at all (older builds) we can't attribute, so we don't
// warn — silence is honest, a fake warning isn't.
function signalWarning(
  signal: SignalType,
  selected: SignalType[],
  preview: PreviewResponse | null,
): string | undefined {
  const min = SIGNAL_MIN_RECOMMENDED[signal];
  if (min === undefined) return undefined;
  if (!selected.includes(signal)) return undefined;
  if (!preview?.stats?.by_signal) return undefined;
  const count = preview.stats.by_signal[signal];
  if (count === undefined || count >= min) return undefined;
  return `Only ${count} example${count === 1 ? '' : 's'} available — recommended minimum is ${min}. The fine-tune will still run, but the model may overfit to individual phrasing. Add more projects or wait for more data to improve generalisation.`;
}

const METHOD_LABELS: Record<JobMethod, string> = {
  supervised: 'Supervised (SFT)',
  dpo: 'DPO (preference pairs)',
  kto: 'KTO (binary feedback)',
};

export default function FineTuningWizardPage() {
  const router = useRouter();
  const { isAdmin, loading: roleLoading } = useRole();

  // Step state
  const [step, setStep] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Step 1 — scope
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [name, setName] = useState('');

  // Step 2 — signals
  const [signals, setSignals] = useState<SignalType[]>([...ALL_SIGNALS]);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);

  // Step 3 — provider + base model
  const [provider, setProvider] = useState<Provider>('vertex');
  const [baseModels, setBaseModels] = useState<BaseModel[]>([]);
  const [baseModel, setBaseModel] = useState<string>('');
  const [method, setMethod] = useState<JobMethod>('supervised');
  const [epochs, setEpochs] = useState<number>(3);
  const [lrMultiplier, setLrMultiplier] = useState<number>(1);
  const [batchSize, setBatchSize] = useState<number>(0);
  const [validationSplit, setValidationSplit] = useState<number>(0.05);
  // Step 3 — provider config (schema-driven form)
  const [providerSchema, setProviderSchema] = useState<ProviderSchema | null>(null);
  const [providerSchemaError, setProviderSchemaError] = useState<string | null>(null);
  const [providerConfig, setProviderConfig] = useState<ProviderConfigPayload>({
    fields: {},
    auth_method: '',
  });

  // Step 4 — review
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [privacyAck, setPrivacyAck] = useState(false);

  // Load projects up-front so the scope step has data ready.
  useEffect(() => {
    if (!isAdmin) return;
    api.listProjects().then((p) => setProjects(p ?? [])).catch(() => {});
  }, [isAdmin]);

  // Refresh base-model list whenever the provider changes.
  useEffect(() => {
    if (!isAdmin) return;
    listBaseModels(provider).then((m) => {
      setBaseModels(m);
      if (m.length > 0 && !m.find((x) => x.id === baseModel)) {
        setBaseModel(m[0].id);
      }
      if (m.length === 0) setBaseModel('');
    }).catch(() => {
      setBaseModels([]);
      setBaseModel('');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, isAdmin]);

  // Fetch the provider schema whenever the provider changes — drives
  // the ProviderConfigForm.
  useEffect(() => {
    if (!isAdmin) return;
    setProviderSchema(null);
    setProviderSchemaError(null);
    setProviderConfig({ fields: {}, auth_method: '' });
    getProviderSchema(provider)
      .then((s) => setProviderSchema(s))
      .catch((e: Error) => setProviderSchemaError(e.message));
  }, [provider, isAdmin]);

  // Derive the methods the currently-selected base model supports.
  // Each BaseModel from the backend declares a `methods` array (e.g.
  // Vertex's gemini-2.5-* only declare `["supervised"]`); the wizard
  // surfaces ONLY those entries in the Method dropdown so the user
  // can't pick a combination the backend will reject. Default to
  // `["supervised"]` when no base model is selected yet so the
  // dropdown isn't empty during the initial render.
  const selectedBaseModel = baseModels.find((m) => m.id === baseModel);
  const supportedMethods: JobMethod[] = resolveSupportedMethods(selectedBaseModel);

  // Snap `method` back to a supported value whenever the base model
  // changes — otherwise an earlier selection of dpo/kto would stick
  // even after the user moves to a model that doesn't declare it.
  // The snap rule lives in methodSelection.ts so the Jest tests can
  // assert it without driving the Mantine Select widget in jsdom.
  useEffect(() => {
    const next = snapMethod(method, supportedMethods);
    if (next !== method) setMethod(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseModel, baseModels]);

  // Stale-response guard: rapid checkbox toggles fire overlapping
  // previewDataset() calls and the server can return them out of
  // order. We tag each fire with a monotonic id and only commit the
  // response whose id is the latest at completion time. Same pattern
  // applies to the estimate effect below.
  const previewRequestId = useRef(0);
  const estimateRequestId = useRef(0);

  // Recompute the preview when stepping into Signals (or whenever the
  // selection underneath it changes).
  useEffect(() => {
    if (step !== 1) return;
    if (selectedProjects.length === 0) return;
    const myId = ++previewRequestId.current;
    setPreviewing(true);
    setPreviewError(null);
    previewDataset(selectedProjects, signals, 8)
      .then((r) => {
        if (myId !== previewRequestId.current) return;
        setPreview(r);
      })
      .catch((e: Error) => {
        if (myId !== previewRequestId.current) return;
        setPreviewError(e.message);
      })
      .finally(() => {
        if (myId !== previewRequestId.current) return;
        setPreviewing(false);
      });
  }, [step, selectedProjects, signals]);

  // Recompute the estimate when stepping into Review.
  useEffect(() => {
    if (step !== 3) return;
    if (selectedProjects.length === 0 || !baseModel) return;
    const myId = ++estimateRequestId.current;
    setEstimating(true);
    setEstimateError(null);
    estimateJob(selectedProjects, signals, provider, baseModel, epochs)
      .then((r) => {
        if (myId !== estimateRequestId.current) return;
        setEstimate(r);
      })
      .catch((e: Error) => {
        if (myId !== estimateRequestId.current) return;
        setEstimateError(e.message);
      })
      .finally(() => {
        if (myId !== estimateRequestId.current) return;
        setEstimating(false);
      });
  }, [step, selectedProjects, signals, provider, baseModel, epochs]);

  if (roleLoading) return <Shell breadcrumb={breadcrumb}><Loader /></Shell>;
  if (!isAdmin) {
    return (
      <Shell breadcrumb={breadcrumb}>
        <Alert color="red" icon={<IconLock size={16} />}>Admin role required.</Alert>
      </Shell>
    );
  }

  // providerConfigComplete is true when every required field on the
  // current schema has a value and (when the chosen auth method
  // requires a credential) a credential blob has been supplied. The
  // server runs the canonical version of this check, but mirroring
  // it client-side gates the wizard's Next button so the operator
  // gets immediate feedback.
  const providerConfigComplete = (() => {
    if (!providerSchema) return false;
    if (!providerConfig.auth_method && providerSchema.auth_methods.length > 0) return false;
    for (const f of providerSchema.fields) {
      if (f.required && !providerConfig.fields[f.key]) return false;
    }
    const method = providerSchema.auth_methods.find((m) => m.id === providerConfig.auth_method);
    if (method) {
      for (const f of method.fields) {
        if (f.type === 'credential' && f.required && !providerConfig.credential_blob && !providerConfig.credential_already_stored) {
          return false;
        }
        if (f.type !== 'credential' && f.required && !providerConfig.fields[f.key]) {
          return false;
        }
      }
    }
    return true;
  })();

  const canAdvance = () => {
    if (step === 0) return selectedProjects.length > 0 && name.trim() !== '';
    if (step === 1) return signals.length > 0 && !previewError;
    if (step === 2) return baseModel !== '' && providerConfigComplete;
    return false;
  };

  const handleLaunch = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const j = await createJob({
        name: name.trim(),
        project_ids: selectedProjects,
        provider,
        base_model: baseModel,
        method,
        source_signals: signals,
        hyperparameters: {
          epochs,
          lr_multiplier: lrMultiplier,
          batch_size: batchSize > 0 ? batchSize : undefined,
          validation_split: validationSplit,
        },
        provider_config: providerConfig,
      });
      router.push(`/finetuning/jobs/${j.id}`);
    } catch (e) {
      setSubmitError((e as Error).message);
      setSubmitting(false);
    }
  };

  // The wizard renders at full page width so Step 2 can split into
  // a 2-column layout (signal table + sticky method legend) without
  // crashing the existing 960px content cap. Steps 1 / 3 / 4 hold
  // simple input forms and don't benefit from the extra horizontal
  // space — they're wrapped in `narrowStep` below to stay tidy.
  const narrowStep: React.CSSProperties = { maxWidth: 960, margin: '0 auto', width: '100%' };
  return (
    <Shell breadcrumb={breadcrumb} fullWidth>
      <FineTuningTabs />
      {/* `minWidth: 0` lets the flex/grid descendants shrink below
          their content size so wide table rows / long unbroken
          strings don't push the page wider than the viewport. The
          Ask page uses the same trick at this layer when running
          with Shell fullWidth — see app/projects/[id]/ask/page.tsx. */}
      <Stack gap="md" style={{ minWidth: 0, width: '100%' }}>
        <Title order={3}>New fine-tuning job</Title>
        <WizardStepper active={step} />

        {/* Step 1 — Scope */}
        {step === 0 && (
          <div style={narrowStep}>
          <Card withBorder radius="sm" p="md" data-testid="step-scope-panel">
            <Stack gap="md">
              <Title order={5}>Scope</Title>
              <Text size="sm" c="dimmed">
                Name this fine-tuning job and pick the project(s) whose logged discoveries should
                feed the dataset.
              </Text>
              <TextInput
                label="Job name"
                description="Shown in the Jobs list. Use something that hints at the source data and the goal."
                placeholder="e.g. Gaming-prod-2026-05 / SFT-exploration"
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                required
                data-testid="job-name-input"
              />
              <MultiSelect
                label="Projects"
                placeholder="Pick one or more projects"
                data={projects.map((p) => ({ value: p.id, label: p.name }))}
                value={selectedProjects}
                onChange={setSelectedProjects}
                searchable
                required
                data-testid="projects-select"
              />
            </Stack>
          </Card>
          </div>
        )}

        {/* Step 2 — Signals (full-width, page-level 2-column layout) */}
        {step === 1 && (
          <Grid gutter="md">
            <Grid.Col span={{ base: 12, md: 9 }}>
              <Card withBorder radius="sm" p="md" data-testid="step-signals-panel">
                <Stack gap="md">
                  <Title order={5}>Source signals</Title>
                  <Text size="sm" c="dimmed">
                    Pick which logged signals contribute to the dataset. Every signal you tick
                    adds its training examples to the snapshot.
                  </Text>
                  <Stack gap={8}>
                    {ALL_SIGNALS.map((s) => (
                      <SignalCard
                        key={s}
                        signal={s}
                        checked={signals.includes(s)}
                        onChange={(on) =>
                          setSignals(on ? [...signals, s] : signals.filter((x) => x !== s))
                        }
                        warningText={signalWarning(s, signals, preview)}
                      />
                    ))}
                  </Stack>
                  <Divider />
                  <Title order={6}>Preview</Title>
                  {previewing && <Loader size="sm" />}
                  {previewError && (
                    <Alert color="red" icon={<IconAlertCircle size={16} />}>{previewError}</Alert>
                  )}
                  {preview && !previewing && !previewError && (
                    <Stack gap="md">
                      <SignalsPreviewTable
                        stats={preview.stats}
                        heldOut={preview.held_out_count}
                        scanned={preview.discoveries_scanned}
                        selectedSignals={signals}
                      />
                      {preview.sample_examples?.length > 0 && (
                        <SamplesTable
                          samples={preview.sample_examples}
                          totalCount={
                            preview.stats.sft_count + preview.stats.dpo_count + preview.stats.kto_count
                          }
                        />
                      )}
                    </Stack>
                  )}
                </Stack>
              </Card>
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 3 }}>
              <div style={{ position: 'sticky', top: 16 }}>
                <MethodLegend />
              </div>
            </Grid.Col>
          </Grid>
        )}

        {/* Step 3 — Provider + base model */}
        {step === 2 && (
          <div style={narrowStep}>
          <Card withBorder radius="sm" p="md" data-testid="step-provider-panel">
            <Stack gap="md">
              <Title order={5}>Provider + base model</Title>
              <Select
                label="Provider"
                description="Where the tuning job runs."
                data={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label }))}
                value={provider}
                onChange={(v) => v && setProvider(v as Provider)}
                data-testid="provider-select"
              />
              <Select
                label="Base model"
                placeholder={baseModels.length === 0 ? 'No models available' : 'Pick a base model'}
                data={baseModels.map((m) => ({ value: m.id, label: m.display_name }))}
                value={baseModel || null}
                onChange={(v) => v && setBaseModel(v)}
                disabled={baseModels.length === 0}
                data-testid="base-model-select"
              />
              <Select
                label="Method"
                description={
                  supportedMethods.length === 1
                    ? `Only ${METHOD_LABELS[supportedMethods[0]] ?? supportedMethods[0]} is supported by the chosen base model.`
                    : undefined
                }
                data={METHOD_OPTIONS.filter((o) => supportedMethods.includes(o.value))}
                value={method}
                onChange={(v) => v && setMethod(v as JobMethod)}
                data-testid="method-select"
              />
              <Divider />
              {providerSchemaError && (
                <Alert color="red" icon={<IconAlertCircle size={16} />}>{providerSchemaError}</Alert>
              )}
              {!providerSchema && !providerSchemaError && <Loader size="sm" />}
              {providerSchema && (
                <ProviderConfigForm
                  schema={providerSchema}
                  values={providerConfig.fields}
                  authMethod={providerConfig.auth_method}
                  onChange={setProviderConfig}
                />
              )}
              <Divider />
              <AdvancedToggle testId="advanced-provider">
                <Stack gap="sm">
                  <NumberInput
                    label="Epochs"
                    value={epochs}
                    onChange={(v) => setEpochs(typeof v === 'number' ? v : 3)}
                    min={1}
                    max={20}
                    data-testid="epochs-input"
                  />
                  <NumberInput
                    label="Learning-rate multiplier"
                    value={lrMultiplier}
                    onChange={(v) => setLrMultiplier(typeof v === 'number' ? v : 1)}
                    min={0.1}
                    max={10}
                    step={0.1}
                    data-testid="lr-input"
                  />
                  <NumberInput
                    label="Batch size (0 = provider default)"
                    value={batchSize}
                    onChange={(v) => setBatchSize(typeof v === 'number' ? v : 0)}
                    min={0}
                    max={1024}
                    data-testid="batch-size-input"
                  />
                  <NumberInput
                    label="Validation split"
                    value={validationSplit}
                    onChange={(v) => setValidationSplit(typeof v === 'number' ? v : 0.05)}
                    min={0}
                    max={0.5}
                    step={0.01}
                    data-testid="val-split-input"
                  />
                </Stack>
              </AdvancedToggle>
            </Stack>
          </Card>
          </div>
        )}

        {/* Step 4 — Review */}
        {step === 3 && (
          <div style={narrowStep}>
          <Card withBorder radius="sm" p="md" data-testid="step-review-panel">
            <Stack gap="md">
              <Title order={5}>Review and launch</Title>
              <Grid>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Job name</Text>
                  <Text size="sm" fw={500} data-testid="review-name">{name}</Text>
                </Grid.Col>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Projects</Text>
                  <Text size="sm" data-testid="review-projects">
                    {selectedProjects.map((id) => projects.find((p) => p.id === id)?.name || id).join(', ')}
                  </Text>
                </Grid.Col>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Provider</Text>
                  <Text size="sm">{provider}</Text>
                </Grid.Col>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Base model</Text>
                  <Text size="sm">{baseModel}</Text>
                </Grid.Col>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Method</Text>
                  <Text size="sm">{method}</Text>
                </Grid.Col>
                <Grid.Col span={6}>
                  <Text size="xs" c="dimmed">Signals</Text>
                  <Text size="sm">{signals.join(', ')}</Text>
                </Grid.Col>
              </Grid>

              <Divider />

              {estimating && <Loader size="sm" />}
              {estimateError && (
                <Alert color="red" icon={<IconAlertCircle size={16} />}>{estimateError}</Alert>
              )}
              {estimate && (
                <Card withBorder radius="sm" p="sm" data-testid="estimate-card">
                  <Grid>
                    <Grid.Col span={3}>
                      <Text size="xs" c="dimmed">Content hash</Text>
                      <Code>{estimate.content_hash.slice(0, 12)}…</Code>
                    </Grid.Col>
                    <Grid.Col span={3}>
                      <Text size="xs" c="dimmed">SFT / DPO / KTO</Text>
                      <Text size="sm">
                        {estimate.stats.sft_count} / {estimate.stats.dpo_count} / {estimate.stats.kto_count}
                      </Text>
                    </Grid.Col>
                    <Grid.Col span={3}>
                      <Text size="xs" c="dimmed">Approx tokens (total)</Text>
                      <Text size="sm">{estimate.approx_tokens_total.toLocaleString()}</Text>
                    </Grid.Col>
                    <Grid.Col span={3}>
                      <Text size="xs" c="dimmed">Discoveries scanned</Text>
                      <Text size="sm">{estimate.discoveries_scanned}</Text>
                    </Grid.Col>
                  </Grid>
                </Card>
              )}

              <Alert color="yellow" icon={<IconAlertCircle size={16} />} data-testid="privacy-notice">
                <Text size="sm" fw={600} mb={4}>
                  Privacy notice — free-form text is NOT scrubbed
                </Text>
                <Text size="sm">
                  DecisionBox does not scan LLM prompt or response text before training. Those
                  fields enter the dataset verbatim and may contain user IDs, names, or other
                  data the agent referenced while reasoning. The dataset is only as private as
                  the governance policy was at the time the source discoveries ran. To control
                  what enters future datasets, configure governance{' '}
                  {selectedProjects.length === 1 && (
                    <>
                      (<Anchor
                        component={Link}
                        href={`/projects/${selectedProjects[0]}/governance`}
                      >open governance settings</Anchor>){' '}
                    </>
                  )}
                  to exclude sensitive columns <b>before</b> running discoveries that will feed
                  this dataset.
                </Text>
              </Alert>

              <Checkbox
                label="I understand free-form prompt and response text is not scrubbed."
                checked={privacyAck}
                onChange={(e) => setPrivacyAck(e.currentTarget.checked)}
                data-testid="privacy-ack-checkbox"
              />

              {submitError && (
                <Alert color="red" icon={<IconAlertCircle size={16} />}>{submitError}</Alert>
              )}
            </Stack>
          </Card>
          </div>
        )}

        <Group justify="space-between">
          <Button
            variant="default"
            leftSection={<IconArrowLeft size={14} />}
            disabled={step === 0}
            onClick={() => setStep(step - 1)}
            data-testid="wizard-back"
          >
            Back
          </Button>
          {step < 3 ? (
            <Button
              rightSection={<IconArrowRight size={14} />}
              disabled={!canAdvance()}
              onClick={() => setStep(step + 1)}
              data-testid="wizard-next"
            >
              Next
            </Button>
          ) : (
            <Button
              color="green"
              leftSection={<IconRocket size={14} />}
              disabled={!privacyAck || !baseModel}
              loading={submitting}
              onClick={handleLaunch}
              data-testid="wizard-launch"
            >
              Launch
            </Button>
          )}
        </Group>
      </Stack>
    </Shell>
  );
}

