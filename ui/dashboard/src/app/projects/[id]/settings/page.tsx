'use client';

// ENTERPRISE OVERLAY of the community project settings page.
//
// It exists for TWO additions: the Advanced tab's links to Insight Scoring
// and to Web tools, each gated on a capability the community dashboard has no
// provider for (useFeatureEnabled is an enterprise file), so the links cannot
// live in the community page at all.
//
// Everything else here is the community file verbatim. Keep it that way. When
// the community settings page changes, this copy has to be re-synced or the
// change ships dark on every enterprise and cloud deployment -- no merge
// conflict, no build error. `ui/overlaydrift` catches a community route or
// component this copy stops reaching; it cannot catch a new toggle inside a
// panel that is already here. The diff a sync has to read is the two blocks
// below, marked ENTERPRISE.

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import {
  ActionIcon, Alert, Anchor, Button, Checkbox, CloseButton, Divider, Group, Loader, Modal, MultiSelect,
  NumberInput, Select, Stack, Switch, Tabs, Text, TextInput, Textarea,
} from '@mantine/core';
import Link from 'next/link';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconPlus, IconScale, IconWorld } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import WarehouseConfigPanel from '@/components/projects/WarehouseConfigPanel';
import ProvidersPanel from '@/components/projects/ProvidersPanel';
import { LLMProvidersPanel } from '@/components/projects/LLMProvidersPanel';
import { LLMSaveBlockedAlert } from '@/components/projects/LLMSaveBlockedAlert';
import { DEFAULT_LAYER } from '@/components/projects/LayerModelsPanel';
import { LayerModelsPanel } from '@/components/projects/LayerModelsPanel';
import { useLLMConfig } from '@/components/projects/useLLMConfig';
import { api, Project } from '@/lib/api';
import { DEFAULT_LANGUAGE, languageOptionsFor } from '@/lib/languages';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';


// Validation verdicts that can qualify an insight for recommendation
// generation (Advanced → Recommendation eligibility). Values mirror the
// Go-side validation.Status per-claim taxonomy; the default is
// {confirmed, supported} = the historical recommender filter.
const RECOMMENDATION_VERDICT_DEFAULT = ['confirmed', 'supported'];
const RECOMMENDATION_VERDICT_OPTIONS = [
  { value: 'confirmed', label: 'Confirmed — evidence directly equals the claim' },
  { value: 'supported', label: 'Supported — evidence consistent with the claim (default positive)' },
  { value: 'partial', label: 'Partial — some claims covered, or coverage incomplete' },
  { value: 'unverifiable', label: 'Unverifiable — verifier could not produce evidence (caution)' },
  { value: 'rejected', label: 'Rejected — evidence contradicts the claim (caution)' },
];

export default function ProjectSettingsPage() {
  const { id } = useParams<{ id: string }>();

  // The per-layer LLM configuration is one state owner shared by the two tabs
  // that show it: a layer row referencing an entry that has not been saved is
  // a write the API refuses, so the halves cannot save independently.
  const llmConfig = useLLMConfig(id);

  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // When the deployment routes inference through a managed gateway, the
  // AI/Embedding + Blurb config is preset and immutable server-side, so we
  // hide those tabs. Default false (self-hosted / full provider choice);
  // the flag is fetched alongside the project and the whole Tabs block is
  // gated on `loading`, so there is no flash either way.
  const [aiConfigManaged, setAiConfigManaged] = useState(false);

  // General tab state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  // Output language for narrative fields (insight names/descriptions,
  // recommendation titles, /ask answers). Default "English" maps to the
  // legacy behavior — empty Project.Language on the wire.
  const [language, setLanguage] = useState<string>(DEFAULT_LANGUAGE);
  const [savingGeneral, setSavingGeneral] = useState(false);

  // Profile tab state
  const [profile, setProfile] = useState<Record<string, Record<string, unknown>>>({});
  const [profileSchema, setProfileSchema] = useState<Record<string, unknown> | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  // Advanced — local-only preference, not on the project document.
  const [debugLogsEnabled, setDebugLogsEnabled] = useState(false);

  // Advanced — Validation toggle (lives on the project document).
  // Defaults to true for legacy projects (validation_enabled === undefined).
  const [validationEnabled, setValidationEnabled] = useState(true);
  const [savingValidation, setSavingValidation] = useState(false);

  // Advanced — Smart overflow toggle (lives on the project document).
  // Defaults to true (smart_overflow_enabled === undefined).
  const [smartOverflowEnabled, setSmartOverflowEnabled] = useState(true);
  const [savingSmartOverflow, setSavingSmartOverflow] = useState(false);

  // Advanced — Clarifying questions toggle (lives on the project document).
  // Defaults to true (clarifying_questions_enabled === undefined) — opt-out.
  const [clarifyingQuestionsEnabled, setClarifyingQuestionsEnabled] = useState(true);
  const [savingClarifyingQuestions, setSavingClarifyingQuestions] = useState(false);

  // Advanced — Reflection / Discovery Ledger toggle (lives on the project
  // document). Defaults to true (reflection_enabled === undefined) — opt-out.
  const [reflectionEnabled, setReflectionEnabled] = useState(true);
  const [savingReflection, setSavingReflection] = useState(false);


  // Advanced — Prompt caching (lives on the project document). Defaults to
  // true — opt-out, like validation and the ledger.

  // Advanced — Suggested questions toggle (lives on the project document).
  // Defaults to true (ask_suggestions_enabled === undefined) — opt-out; it
  // makes automatic LLM calls on insight / recommendation pages.
  const [askSuggestionsEnabled, setAskSuggestionsEnabled] = useState(true);
  const [savingAskSuggestions, setSavingAskSuggestions] = useState(false);

  // Advanced — Recommendation eligibility verdicts (lives on the project
  // document). Which validation verdicts qualify an insight for recommendation
  // generation. Empty / undefined → default {confirmed, supported}.
  const [recommendationVerdicts, setRecommendationVerdicts] = useState<string[]>(
    RECOMMENDATION_VERDICT_DEFAULT,
  );
  const [savingVerdicts, setSavingVerdicts] = useState(false);

  // Tab routing — honor `location.hash` so deep-links like
  // `/projects/:id/settings#advanced` open the right tab. The AI/Blurb
  // tabs drop out of the valid set in managed mode.
  const validTabs = [
    'general', 'warehouse',
    // `blurb` is kept as an accepted hash: links to #blurb predate the
    // rename and still land on the models tab.
    ...(aiConfigManaged ? [] : ['ai', 'models', 'blurb']),
    'profile', 'advanced',
  ];
  const [activeTab, setActiveTab] = useState<string>('general');
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const applyHash = () => {
      const h = window.location.hash.replace(/^#/, '');
      // #blurb predates the rename to #models and still has to land
      // somewhere sensible — the models tab is where that setting moved.
      const tab = h === 'blurb' ? 'models' : h;
      if (tab && validTabs.includes(tab)) setActiveTab(tab);
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
    // validTabs is stable (literal); exhaustive-deps is noisy here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !id) return;
    setDebugLogsEnabled(window.localStorage.getItem(`db:showDebugLogs:${id}`) === '1');
  }, [id]);

  useEffect(() => {
    Promise.all([
      api.getProject(id),
      // Never let the capability probe break the settings page: managed
      // mode and this endpoint ship together, so a failure means an older
      // API without it — treat that as unmanaged (show config).
      api.getAppConfig().catch(() => ({ ai_config_managed: false })),
    ])
      .then(([proj, appConfig]) => {
        setProject(proj);
        setAiConfigManaged(appConfig.ai_config_managed);
        setName(proj.name);
        setDescription(proj.description || '');
        setLanguage(proj.language || DEFAULT_LANGUAGE);
        setValidationEnabled(proj.validation_enabled !== false);
        setSmartOverflowEnabled(proj.smart_overflow_enabled !== false);
        setClarifyingQuestionsEnabled(proj.clarifying_questions_enabled !== false);
        setReflectionEnabled(proj.reflection_enabled !== false);
        setAskSuggestionsEnabled(proj.ask_suggestions_enabled !== false);
        setRecommendationVerdicts(
          proj.recommendation_verdicts && proj.recommendation_verdicts.length > 0
            ? proj.recommendation_verdicts
            : RECOMMENDATION_VERDICT_DEFAULT,
        );
        setProfile((proj.profile || {}) as Record<string, Record<string, unknown>>);
        if (proj.domain) {
          api.getProfileSchema(proj.domain, proj.category)
            .then(setProfileSchema)
            .catch(() => {});
        }
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, [id]);

  const refreshProject = useCallback(async () => {
    try {
      const proj = await api.getProject(id);
      setProject(proj);
    } catch {
      // Refresh failures are non-fatal — the panel that just saved
      // already updated its own local state.
    }
  }, [id]);

  const breadcrumb = project
    ? [{ label: 'Projects', href: '/' }, { label: project.name, href: `/projects/${id}` }, { label: 'Settings' }]
    : [{ label: 'Settings' }];

  if (loading) return <Shell><Loader /></Shell>;

  // Nothing the LLM editors show means anything until the configuration has
  // loaded. On a failed load the hook keeps empty providers and rows and
  // reports the reason in `error` — but the tabs rendered that as a project
  // with nothing configured, and the obvious response to THAT is to type the
  // configuration in again and save, writing it over the real one with its
  // secondary entries and per-layer overrides.
  const llmConfigUnavailable = llmConfig.loading
    ? <Loader />
    : llmConfig.error
      ? (
        <Alert color="red" icon={<IconAlertCircle size={16} />}>
          Could not load this project&apos;s LLM configuration: {llmConfig.error}
        </Alert>
      )
      : null;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  const saveGeneral = async () => {
    setSavingGeneral(true);
    try {
      // Only send language when it actually differs from what's
      // currently stored. The server treats empty Language as "preserve
      // existing" (see projects.go merge), so omitting it leaves legacy
      // projects on their empty-Language => EffectiveLanguage()=English
      // path instead of rewriting them with an explicit value. We
      // compare against the displayed language (project.language ||
      // 'English') so a user reverting an explicit Turkish project back
      // to English does send 'English' and overwrites the stored value.
      const displayed = project.language || DEFAULT_LANGUAGE;
      const payload: { name: string; description: string; language?: string } = { name, description };
      if (language !== displayed) {
        payload.language = language;
      }
      const saved = await api.updateProject(id, payload);
      setProject(saved);
      notifications.show({ title: 'Saved', message: 'General settings updated', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingGeneral(false);
    }
  };

  // Save the validation toggle. Optimistic update + rollback on failure
  // so the switch never lies about persisted state.
  const saveValidationEnabled = async (next: boolean) => {
    const prev = validationEnabled;
    setValidationEnabled(next);
    setSavingValidation(true);
    try {
      const saved = await api.updateProject(id, { validation_enabled: next });
      setProject(saved);
      setValidationEnabled(saved.validation_enabled !== false);
      notifications.show({
        title: 'Saved',
        message: next ? 'Validation enabled' : 'Validation disabled',
        color: 'green',
      });
    } catch (e: unknown) {
      setValidationEnabled(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingValidation(false);
    }
  };

  // Save the smart-overflow toggle. Optimistic update + rollback on failure.
  const saveSmartOverflowEnabled = async (next: boolean) => {
    const prev = smartOverflowEnabled;
    setSmartOverflowEnabled(next);
    setSavingSmartOverflow(true);
    try {
      const saved = await api.updateProject(id, { smart_overflow_enabled: next });
      setProject(saved);
      setSmartOverflowEnabled(saved.smart_overflow_enabled !== false);
      notifications.show({
        title: 'Saved',
        message: next ? 'Smart overflow enabled' : 'Smart overflow disabled',
        color: 'green',
      });
    } catch (e: unknown) {
      setSmartOverflowEnabled(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingSmartOverflow(false);
    }
  };

  // Save the clarifying-questions toggle. Optimistic update + rollback on failure.
  const saveClarifyingQuestionsEnabled = async (next: boolean) => {
    const prev = clarifyingQuestionsEnabled;
    setClarifyingQuestionsEnabled(next);
    setSavingClarifyingQuestions(true);
    try {
      const saved = await api.updateProject(id, { clarifying_questions_enabled: next });
      setProject(saved);
      setClarifyingQuestionsEnabled(saved.clarifying_questions_enabled !== false);
      notifications.show({
        title: 'Saved',
        message: next ? 'Clarifying questions enabled' : 'Clarifying questions disabled',
        color: 'green',
      });
    } catch (e: unknown) {
      setClarifyingQuestionsEnabled(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingClarifyingQuestions(false);
    }
  };

  // Save the reflection / Discovery Ledger toggle. Optimistic + rollback.
  const saveReflectionEnabled = async (next: boolean) => {
    const prev = reflectionEnabled;
    setReflectionEnabled(next);
    setSavingReflection(true);
    try {
      const saved = await api.updateProject(id, { reflection_enabled: next });
      setProject(saved);
      setReflectionEnabled(saved.reflection_enabled !== false);
      notifications.show({
        title: 'Saved',
        message: next ? 'Discovery Ledger enabled' : 'Discovery Ledger disabled',
        color: 'green',
      });
    } catch (e: unknown) {
      setReflectionEnabled(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingReflection(false);
    }
  };

  // Save the suggested-questions toggle. Optimistic update + rollback on failure.
  const saveAskSuggestionsEnabled = async (next: boolean) => {
    const prev = askSuggestionsEnabled;
    setAskSuggestionsEnabled(next);
    setSavingAskSuggestions(true);
    try {
      const saved = await api.updateProject(id, { ask_suggestions_enabled: next });
      setProject(saved);
      setAskSuggestionsEnabled(saved.ask_suggestions_enabled !== false);
      notifications.show({
        title: 'Saved',
        message: next ? 'Suggested questions enabled' : 'Suggested questions disabled',
        color: 'green',
      });
    } catch (e: unknown) {
      setAskSuggestionsEnabled(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingAskSuggestions(false);
    }
  };

  // Save the recommendation-eligibility verdicts. Optimistic update + rollback.
  // An empty selection is persisted as-is; the backend resolves empty back to
  // the default {confirmed, supported}, so deselecting all is not a footgun.
  const saveRecommendationVerdicts = async (next: string[]) => {
    const prev = recommendationVerdicts;
    setRecommendationVerdicts(next);
    setSavingVerdicts(true);
    try {
      const saved = await api.updateProject(id, { recommendation_verdicts: next });
      setProject(saved);
      setRecommendationVerdicts(
        saved.recommendation_verdicts && saved.recommendation_verdicts.length > 0
          ? saved.recommendation_verdicts
          : RECOMMENDATION_VERDICT_DEFAULT,
      );
      notifications.show({ title: 'Saved', message: 'Recommendation eligibility updated', color: 'green' });
    } catch (e: unknown) {
      setRecommendationVerdicts(prev);
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingVerdicts(false);
    }
  };

  const saveProfile = async () => {
    setSavingProfile(true);
    try {
      const saved = await api.updateProject(id, { profile });
      setProject(saved);
      notifications.show({ title: 'Saved', message: 'Profile updated', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSavingProfile(false);
    }
  };

  return (
    <Shell breadcrumb={breadcrumb}>
      <Tabs
        value={validTabs.includes(activeTab) ? activeTab : 'general'}
        onChange={(v) => { if (v) setActiveTab(v); }}
        styles={{
          tab: { fontSize: 13, fontWeight: 500, padding: '8px 16px' },
          panel: { paddingTop: 20 },
        }}
      >
        <Tabs.List>
          <Tabs.Tab value="general">General</Tabs.Tab>
          <Tabs.Tab value="warehouse">Data Warehouse</Tabs.Tab>
          {!aiConfigManaged && <Tabs.Tab value="ai">LLM Providers</Tabs.Tab>}
          {/*
            * The value stays "models" so a ?tab=models link keeps working;
            * only the label moves, because this tab no longer owns the
            * default pair.
            */}
          {!aiConfigManaged && <Tabs.Tab value="models">Per-layer models</Tabs.Tab>}
          {profileSchema && <Tabs.Tab value="profile">Profile</Tabs.Tab>}
          <Tabs.Tab value="advanced">Advanced</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="general">
          <SettingsSection>
            <TextInput label="Project Name" required value={name} onChange={(e) => setName(e.target.value)} />
            <Textarea label="Description" value={description} onChange={(e) => setDescription(e.target.value)} />
            <Group>
              <TextInput label="Domain" value={project.domain} disabled style={{ flex: 1 }} />
              <TextInput label="Category" value={project.category} disabled style={{ flex: 1 }} />
            </Group>
            <Select
              label="Output language"
              description="Language used for insight names, recommendations, summaries, and /ask answers. SQL, identifiers, and JSON keys stay in English regardless of choice."
              value={language}
              onChange={(v) => setLanguage(v || DEFAULT_LANGUAGE)}
              data={languageOptionsFor(language)}
              allowDeselect={false}
              searchable
            />
            <Group justify="flex-end">
              <Button onClick={saveGeneral} loading={savingGeneral}>Save general</Button>
            </Group>
          </SettingsSection>
        </Tabs.Panel>

        <Tabs.Panel value="warehouse">
          <WarehouseConfigPanel projectId={id} variant="page" onSaved={() => { void refreshProject(); }} />
        </Tabs.Panel>

        {!aiConfigManaged && (
        <Tabs.Panel value="ai">
          <Stack gap="md">
            <SettingsSection>
              {llmConfigUnavailable ?? <>
              {llmConfig.seeded && (
                <Alert color="blue" icon={<IconAlertCircle size={16} />} mb="sm">
                  These values come from this project&apos;s current setup and
                  are not saved yet. Review the connection and the default
                  model below, then save.
                </Alert>
              )}
              <LLMProvidersPanel
                projectId={id}
                providers={llmConfig.providers}
                value={llmConfig.entryForms}
                onChange={llmConfig.setEntryForms}
                secrets={llmConfig.secrets}
                layersByProviderId={llmConfig.layersByProviderId}
                savedIds={llmConfig.savedIds}
                savedEntries={llmConfig.savedEntries}
                onModelsDiscovered={llmConfig.reportDiscoveredModels}
                credentialsPending={llmConfig.credentialsPending}
                credentialGeneration={llmConfig.credentialGeneration}
                defaultModel={llmConfig.layerModels[DEFAULT_LAYER] ?? {}}
                onDefaultModelChange={(next) => llmConfig.setLayerModels({
                  ...llmConfig.layerModels, [DEFAULT_LAYER]: next,
                })}
                live={llmConfig.liveModels}
              />
              {llmConfig.validationError && (
                <LLMSaveBlockedAlert
                  message={llmConfig.validationError}
                  owner={llmConfig.validationTab}
                  current="providers"
                  onGo={(tab) => setActiveTab(tab === 'models' ? 'models' : 'ai')}
                />
              )}
              <Group justify="flex-end" mt="sm">
                {/*
                  * This tab holds the connections AND the default pair, so
                  * its save writes a complete runnable configuration: the
                  * entries, the layer rows and the typed credentials, in one
                  * request. Which is what makes a credential typed here
                  * storable at all.
                  */}
                {/*
                  * Disabled while EITHER tab is saving. Both carry the same
                  * revision, so a second save sent before the first comes
                  * back would be refused against a revision its own pending
                  * save is about to move — and the message would tell the
                  * user to reload because of something they did a moment ago.
                  */}
                <Button
                  onClick={() => { void llmConfig.save().then((ok) => { if (ok) refreshProject(); }); }}
                  loading={llmConfig.saving}
                  disabled={!!llmConfig.validationError || llmConfig.savingModels}
                >
                  Save LLM configuration
                </Button>
              </Group>
              </>}
            </SettingsSection>
            <ProvidersPanel projectId={id} variant="page" onSaved={() => { void refreshProject(); }} />
          </Stack>
        </Tabs.Panel>
        )}

        {!aiConfigManaged && (
        <Tabs.Panel value="models">
          <SettingsSection>
            {llmConfigUnavailable ?? <>
            <LayerModelsPanel
              projectId={id}
              entries={llmConfig.entries}
              savedEntries={llmConfig.savedEntries}
              savedGeneration={llmConfig.savedGeneration}
              discoveredModels={llmConfig.discoveredModels}
              providers={llmConfig.providers}
              value={llmConfig.layerModels}
              onChange={llmConfig.setLayerModels}
              liveModels={llmConfig.liveModels}
              savedLayerRows={llmConfig.savedLayerModels}
              onEditDefault={() => setActiveTab('ai')}
              awaitingDefault={!llmConfig.hasStoredDefaultModel}
            />
            {llmConfig.validationError && llmConfig.hasStoredDefaultModel && (
              <LLMSaveBlockedAlert
                message={llmConfig.validationError}
                owner={llmConfig.validationTab}
                current="models"
                onGo={(tab) => setActiveTab(tab === 'models' ? 'models' : 'ai')}
              />
            )}
            {/*
              * An unsaved connection change blocks this tab for a reason the
              * user cannot see from here: a row written now would be judged
              * against the connection the server still has, so it could name
              * a model that connection does not serve. Said plainly, with
              * the way across — a silent refusal would read as a broken
              * button, which is the bug this whole screen is about.
              */}
            {!llmConfig.validationError
              && llmConfig.hasStoredDefaultModel
              && llmConfig.modelsTabBlocked && (
              <LLMSaveBlockedAlert
                message={(() => {
                  if (llmConfig.entryForms.some((f) => Boolean(f.apiKey))) {
                    return 'A credential has been typed but not saved. The pickers here are showing what that key can reach, so a layer saved now could name a model the stored credential cannot — save it on LLM Providers first.';
                  }
                  if (llmConfig.credentialsPending.length > 0) {
                    return 'A credential has not been stored yet. The connection is saved but its key is not, so a layer here would be stored against something the server cannot reach — press Save on LLM Providers again.';
                  }
                  if (llmConfig.providersTabDirty) {
                    return 'There are unsaved changes to the connection or the default model. Save the configuration first, so a layer here cannot be stored against something the server does not have yet.';
                  }
                  return 'A connection carries settings — a token cap or a wire override — that only the whole-configuration save can move onto the layers. Save it once there, then edit them here.';
                })()}
                owner="providers"
                current="models"
                onGo={(tab) => setActiveTab(tab === 'models' ? 'models' : 'ai')}
              />
            )}
            {/*
              * No save control at all until the project has a stored default
              * pair: this tab writes layer_models alone, and an override of a
              * pair nobody has saved is an override of nothing. The panel
              * says where to start instead.
              */}
            {llmConfig.hasStoredDefaultModel && (
              <Group justify="flex-end" mt="sm">
                <Button
                  onClick={() => { void llmConfig.saveModels().then((ok) => { if (ok) refreshProject(); }); }}
                  loading={llmConfig.savingModels}
                  disabled={!!llmConfig.validationError || llmConfig.modelsTabBlocked || llmConfig.saving}
                >
                  Save per-layer models
                </Button>
              </Group>
            )}
            </>}
          </SettingsSection>
        </Tabs.Panel>
        )}

        {profileSchema && (
          <Tabs.Panel value="profile">
            <SettingsSection>
              <Text size="xs" c="dimmed" mb="md">
                Help the AI understand your domain. This context improves insight quality.
              </Text>
              <ProfileEditor schema={profileSchema} profile={profile} onChange={setProfile} />
              <Group justify="flex-end">
                <Button onClick={saveProfile} loading={savingProfile}>Save profile</Button>
              </Group>
            </SettingsSection>
          </Tabs.Panel>
        )}

        <Tabs.Panel value="advanced">
          <SettingsSection>
            <Stack gap="sm">
              <Text size="sm" fw={500}>Validation</Text>
              <Switch
                label="Run validation on insights and recommendations"
                description="When on, every discovery runs the verifier + refuter pair against each insight and recommendation, surfacing per-claim evidence in the dashboard. When off, future discoveries skip validation and stamp each item as 'Disabled' — individual items can still be validated manually from their detail pages."
                checked={validationEnabled}
                disabled={savingValidation}
                onChange={(e) => saveValidationEnabled(e.currentTarget.checked)}
              />
              <Switch
                label="Smart overflow handling for large evidence"
                description="When the evidence selected for an analysis area exceeds the model's context budget, keep more of it by de-duplicating near-identical queries, tightening per-step detail, and leaving a short note of what was examined but not shown — instead of simply dropping the lowest-scored steps. Only affects runs that would otherwise overflow, so it has no effect on large-context models. Recommended on."
                checked={smartOverflowEnabled}
                disabled={savingSmartOverflow}
                onChange={(e) => saveSmartOverflowEnabled(e.currentTarget.checked)}
              />
              <Switch
                label="Clarifying questions"
                description="When on, after a discovery run the agent asks you a short list of questions about anything it was uncertain about (opaque codes, ambiguous columns, findings it couldn't verify). Your answers are saved as notes and fed into the next run, so the analysis keeps improving. Grounded questions only — a clean, confident run asks nothing. On by default."
                checked={clarifyingQuestionsEnabled}
                disabled={savingClarifyingQuestions}
                onChange={(e) => saveClarifyingQuestionsEnabled(e.currentTarget.checked)}
              />
              <Switch
                label="Discovery Ledger (compounding discovery)"
                description="When on, after each run the agent consolidates it into a persistent per-project ledger — coverage of what's been explored, findings kept with their metric and SQL and a status, and a queue of what to investigate next — and the next run builds on that instead of starting fresh. Off by default at the deployment level; where enabled, this opts an individual project in or out. On by default."
                checked={reflectionEnabled}
                disabled={savingReflection}
                onChange={(e) => saveReflectionEnabled(e.currentTarget.checked)}
              />
              <Switch
                label="Suggested questions"
                description="When on, opening an insight or recommendation shows a few AI-generated starter questions you can ask about it. This makes an automatic LLM call the first time each item is opened (results are cached), so turn it off to avoid the extra requests. On by default."
                checked={askSuggestionsEnabled}
                disabled={savingAskSuggestions}
                onChange={(e) => saveAskSuggestionsEnabled(e.currentTarget.checked)}
              />
              <MultiSelect
                label="Recommendation eligibility"
                description="Which validation verdicts qualify an insight for recommendation generation. Default is Confirmed + Supported (only positively-validated insights). Add Partial / Unverifiable when the warehouse can't self-verify (e.g. no temp-table permission) but you trust the analysis. Rejected means the evidence contradicts the insight — include with caution. Insights whose validation didn't run stay eligible regardless. Clearing the selection reverts to the default."
                data={RECOMMENDATION_VERDICT_OPTIONS}
                value={recommendationVerdicts}
                disabled={savingVerdicts}
                onChange={saveRecommendationVerdicts}
                clearable
              />
              <Divider my="xs" />
              <Text size="sm" fw={500}>Debugging</Text>
              <Switch
                label="Show debug logs during discovery and indexing"
                description="Adds a verbose per-query + per-LLM-call tail to the live discovery panel, and a live agent-stderr tail to the schema-index panel on this project's page."
                checked={debugLogsEnabled}
                onChange={(e) => {
                  const next = e.currentTarget.checked;
                  setDebugLogsEnabled(next);
                  if (typeof window !== 'undefined' && id) {
                    window.localStorage.setItem(`db:showDebugLogs:${id}`, next ? '1' : '0');
                  }
                }}
              />
              <Text size="xs" c="dimmed">
                Local-browser preference — not shared with other users and not saved on the project.
              </Text>
              <Divider my="xs" />
              <Text size="sm" fw={500}>Schema cache</Text>
              <Text size="xs" c="dimmed">
                The agent caches the discovered warehouse schema so re-runs skip the full catalog pass. Clearing the cache also drops the Qdrant index and resets the project to <strong>needs indexing</strong> — discovery will be blocked until a fresh reindex completes.
              </Text>
              {id && <ClearSchemaCacheButton projectId={id} />}
              {/* ENTERPRISE: the only addition to this overlaid page. Its
                  own section -- heading, description and control -- because
                  every other block on this tab has one, and a bare link
                  trailing the control above it reads as a footnote to THAT
                  section rather than as a destination of its own. It renders
                  its own Divider and heading so the whole section disappears
                  together when the feature is unavailable; a heading outside
                  the gate would leave an empty "Insight scoring" on a
                  deployment that has none. */}
              {id && <InsightScoringSection projectId={id} />}
              {id && <WebToolsSection projectId={id} />}
              <Divider my="md" />
              <Text size="sm" fw={500} c="red">Danger zone</Text>
              <Text size="xs" c="dimmed">
                Deleting a project removes everything tied to it. <strong>This cannot be undone.</strong>
              </Text>
              {id && project && (
                <DeleteProjectButton projectId={id} projectName={project.name || id} />
              )}
            </Stack>
          </SettingsSection>
        </Tabs.Panel>
      </Tabs>
    </Shell>
  );
}

function formatRelativeTime(rfc3339: string): string {
  const t = new Date(rfc3339).getTime();
  if (Number.isNaN(t)) return rfc3339;
  const seconds = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  const months = Math.floor(days / 30);
  return `${months} ${months === 1 ? 'month' : 'months'} ago`;
}

function formatAbsoluteTime(rfc3339: string): string {
  const d = new Date(rfc3339);
  if (Number.isNaN(d.getTime())) return rfc3339;
  return d.toLocaleString();
}

function ClearSchemaCacheButton({ projectId }: { projectId: string }) {
  const [opened, setOpened] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [info, setInfo] = useState<{ cached: boolean; last?: string } | null>(null);
  const [manualEdits, setManualEdits] = useState(0);

  const refreshInfo = useCallback(async () => {
    try {
      const res = await api.getSchemaCacheInfo(projectId);
      setInfo({ cached: res.cached, last: res.last_cached_at });
    } catch {
      setInfo({ cached: false });
    }
    // Manual-edit count is best-effort — a failure just hides the warning.
    // Clearing the cache re-discovers from the warehouse, so it discards every
    // manual edit made since the last indexing run — the same set a re-index
    // discards (edits are ephemeral under Model B).
    try {
      const edits = await api.listSchemaEdits(projectId);
      setManualEdits(edits.since_last_index || 0);
    } catch {
      setManualEdits(0);
    }
  }, [projectId]);

  useEffect(() => { void refreshInfo(); }, [refreshInfo]);

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      await api.invalidateSchemaCache(projectId);
      notifications.show({
        title: 'Schema cache cleared',
        message: 'Project marked as needs_reindex. Click Re-index now on the project page when you\'re ready.',
        color: 'green',
      });
      setOpened(false);
      void refreshInfo();
    } catch (e: unknown) {
      notifications.show({ title: 'Could not clear schema cache', message: (e as Error).message, color: 'red' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Group align="center">
        <Button variant="default" color="orange" onClick={() => setOpened(true)}>
          Clear schema cache
        </Button>
        <Text size="xs" c="dimmed">
          {info === null
            ? 'Loading cache info…'
            : info.cached && info.last
              ? `Last cached: ${formatRelativeTime(info.last)} (${formatAbsoluteTime(info.last)})`
              : 'No cache yet — next indexing run will discover schemas from the warehouse.'}
        </Text>
      </Group>
      <Modal
        opened={opened}
        onClose={() => { if (!submitting) setOpened(false); }}
        title="Clear schema cache?"
        centered
      >
        <Stack gap="sm">
          <Text size="sm">This resets the project&apos;s schema-discovery state:</Text>
          <ul style={{ margin: 0, paddingLeft: 20, fontSize: 14 }}>
            <li>Cached warehouse schema is deleted.</li>
            <li>The vector index in Qdrant is dropped.</li>
            <li>Project status is set to <strong>needs_reindex</strong>.</li>
          </ul>
          {manualEdits > 0 && (
            <Alert color="yellow" variant="light" icon={<IconAlertCircle size={16} />}>
              {manualEdits} manual schema {manualEdits === 1 ? 'edit' : 'edits'} since the last index will be lost.{' '}
              <Anchor component={Link} href={`/projects/${projectId}/settings/schema-editor`}>
                Review them in the schema editor
              </Anchor>{' '}
              first — the edit history keeps a copy so you can re-apply {manualEdits === 1 ? 'it' : 'them'}.
            </Alert>
          )}
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={() => setOpened(false)} disabled={submitting}>
              Cancel
            </Button>
            <Button color="orange" onClick={handleConfirm} loading={submitting}>
              Yes, clear cache
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}

// ENTERPRISE: the Insight Scoring section, and the whole reason this page is
// overlaid. Rendered only when the feature is available, so a deployment
// without it sees nothing rather than a link to an upgrade page -- the route
// itself gates again, which is what makes this a convenience rather than the
// gate.
//
// It carries its own Divider and heading rather than taking them from the
// page, so that the gate removes the whole section. It was first built as a
// bare dimmed link after the schema-cache control, which put a scoring tool
// inside the "Schema cache" section and at a size that read as a footnote to
// the button above it.
function InsightScoringSection({ projectId }: { projectId: string }) {
  const { enabled, loading } = useFeatureEnabled('insight-scoring');
  if (loading || !enabled) return null;
  return (
    <>
      <Divider my="md" />
      <Text size="sm" fw={500}>Insight scoring</Text>
      {/* What this section is for and what acting on it costs -- NOT how the
          scorer works. Three review rounds each found another branch of the
          magnitude rule this blurb elided (the area multiplier, the baseline,
          then which figures are eligible at all), because two sentences on a
          settings tab cannot carry a branchy model and every fix added a
          clause. The mechanics belong on the page this links to, which has
          room and already states the rest of them. */}
      <Text size="xs" c="dimmed">
        What each business-risk category is worth to this project. Weights apply from the
        next run, and the page previews what would move before you save.
      </Text>
      <Group>
        <Button
          component={Link}
          href={`/projects/${projectId}/settings/insight-scoring`}
          variant="default"
          leftSection={<IconScale size={16} />}
          data-testid="insight-scoring-link"
        >
          Open scoring weights
        </Button>
      </Group>
    </>
  );
}

// ENTERPRISE: the Web tools section. Rendered only when the deployment offers
// web tools (switched on with a search backend), so an air-gapped install
// sees nothing; the route gates again.
function WebToolsSection({ projectId }: { projectId: string }) {
  const { enabled, loading } = useFeatureEnabled('web-tools');
  if (loading || !enabled) return null;
  return (
    <>
      <Divider my="md" />
      <Text size="sm" fw={500}>Web tools</Text>
      <Text size="xs" c="dimmed">
        Let the agent search the web and read pages for outside facts — markets, rates, weather,
        regulation — in Ask, bots and discovery. Off until an admin switches it on.
      </Text>
      <Group>
        <Button
          component={Link}
          href={`/projects/${projectId}/settings/web-tools`}
          variant="default"
          leftSection={<IconWorld size={16} />}
          data-testid="web-tools-link"
        >
          Open web tools
        </Button>
      </Group>
    </>
  );
}

function DeleteProjectButton({ projectId, projectName }: { projectId: string; projectName: string }) {
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmText, setConfirmText] = useState('');

  const matches = confirmText === projectName;

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      const res = await api.deleteProject(projectId);
      notifications.show({
        title: 'Project deleted',
        message: `"${projectName}" and all related data have been removed.`,
        color: 'green',
      });
      if (res.secrets_skipped) {
        notifications.show({
          title: 'Action required',
          message: 'Warehouse and AI credentials are stored in an external secret manager. Remove them from your cloud console.',
          color: 'yellow',
          autoClose: 12000,
        });
      }
      router.push('/projects');
    } catch (e: unknown) {
      notifications.show({ title: 'Could not delete project', message: (e as Error).message, color: 'red', autoClose: 8000 });
      setSubmitting(false);
    }
  };

  return (
    <>
      <Group>
        <Button color="red" onClick={() => { setConfirmText(''); setOpened(true); }}>
          Delete project
        </Button>
      </Group>
      <Modal
        opened={opened}
        onClose={() => { if (!submitting) setOpened(false); }}
        title={<Text fw={600} c="red">Delete project?</Text>}
        centered
      >
        <Stack gap="sm">
          <Text size="sm">
            This permanently removes <strong>{projectName}</strong> and everything tied to it.
          </Text>
          <TextInput
            label={<>Type <strong>{projectName}</strong> to confirm</>}
            value={confirmText}
            onChange={(e) => setConfirmText(e.currentTarget.value)}
            placeholder={projectName}
            disabled={submitting}
            data-autofocus
          />
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={() => setOpened(false)} disabled={submitting}>
              Cancel
            </Button>
            <Button color="red" onClick={handleConfirm} loading={submitting} disabled={!matches}>
              Delete project
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}

function SettingsSection({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      padding: '20px',
      maxWidth: 640,
    }}>
      <Stack gap="md">{children}</Stack>
    </div>
  );
}

function ProfileEditor({ schema, profile, onChange }: {
  schema: Record<string, unknown>;
  profile: Record<string, Record<string, unknown>>;
  onChange: (profile: Record<string, Record<string, unknown>>) => void;
}) {
  const properties = (schema as { properties?: Record<string, unknown> }).properties || {};

  const updateField = (section: string, field: string, value: unknown) => {
    onChange({
      ...profile,
      [section]: { ...(profile[section] || {}), [field]: value },
    });
  };

  const updateSection = (section: string, value: unknown) => {
    onChange({ ...profile, [section]: value as Record<string, unknown> });
  };

  return (
    <Stack gap="md">
      {Object.entries(properties).map(([sectionKey, sectionSchema]) => {
        const sec = sectionSchema as {
          title?: string; type?: string;
          properties?: Record<string, unknown>;
          items?: Record<string, unknown>;
        };

        if (sec.type === 'array' && sec.items && (sec.items as Record<string, unknown>).type === 'object') {
          const items = (Array.isArray(profile[sectionKey]) ? profile[sectionKey] : []) as Record<string, unknown>[];
          const itemSchema = sec.items as { properties?: Record<string, unknown> };
          return (
            <ArrayOfObjectsEditor key={sectionKey} title={sec.title || sectionKey}
              itemSchema={itemSchema} items={items}
              onChange={(newItems) => updateSection(sectionKey, newItems)} />
          );
        }

        if (sec.type === 'array') {
          const items = (Array.isArray(profile[sectionKey]) ? profile[sectionKey] : []) as string[];
          return (
            <div key={sectionKey}>
              <Text size="sm" fw={600} mb="xs">{sec.title || sectionKey}</Text>
              <TextInput size="xs" description="Comma-separated values"
                value={items.join(', ')}
                onChange={(e) => updateSection(sectionKey, e.target.value.split(',').map(s => s.trim()).filter(Boolean))} />
            </div>
          );
        }

        if (!sec.properties) return null;
        return (
          <div key={sectionKey}>
            <Text size="sm" fw={600} mb="xs">{sec.title || sectionKey}</Text>
            <Stack gap="xs">
              {Object.entries(sec.properties).map(([fieldKey, fieldSchema]) => (
                <SchemaField key={fieldKey} fieldKey={fieldKey} fieldSchema={fieldSchema}
                  value={(profile[sectionKey] || {})[fieldKey]}
                  onChange={(v) => updateField(sectionKey, fieldKey, v)} />
              ))}
            </Stack>
          </div>
        );
      })}
    </Stack>
  );
}

function SchemaField({ fieldKey, fieldSchema, value, onChange }: {
  fieldKey: string; fieldSchema: unknown; value: unknown;
  onChange: (v: unknown) => void;
}) {
  const fs = fieldSchema as {
    type?: string; title?: string; description?: string;
    enum?: string[]; items?: { type?: string; enum?: string[]; properties?: Record<string, unknown> };
  };

  if (fs.type === 'string' && fs.enum) {
    return (
      <Select label={fs.title || fieldKey} description={fs.description}
        data={fs.enum} value={(value as string) || null} clearable size="xs"
        onChange={(v) => onChange(v || '')} />
    );
  }
  if (fs.type === 'array' && fs.items?.enum) {
    return (
      <MultiSelect label={fs.title || fieldKey} description={fs.description}
        data={fs.items.enum} value={(value as string[]) || []} size="xs"
        onChange={(v) => onChange(v)} />
    );
  }
  if (fs.type === 'array' && fs.items?.type === 'string') {
    const items = (Array.isArray(value) ? value : []) as string[];
    return (
      <TextInput label={fs.title || fieldKey} description={fs.description || 'Comma-separated'}
        value={items.join(', ')} size="xs"
        onChange={(e) => onChange(e.target.value.split(',').map(s => s.trim()).filter(Boolean))} />
    );
  }
  if (fs.type === 'array' && fs.items?.type === 'object') {
    const itemSchema = fs.items as { properties?: Record<string, unknown> };
    const items = (Array.isArray(value) ? value : []) as Record<string, unknown>[];
    return (
      <InlineArrayEditor title={fs.title || fieldKey} itemSchema={itemSchema}
        items={items} onChange={onChange} />
    );
  }
  if (fs.type === 'boolean') {
    return (
      <Checkbox label={fs.title || fieldKey} description={fs.description}
        checked={!!value} size="xs"
        onChange={(e) => onChange(e.currentTarget.checked)} />
    );
  }
  if (fs.type === 'number' || fs.type === 'integer') {
    return (
      <NumberInput label={fs.title || fieldKey} description={fs.description}
        value={(value as number) ?? ''} size="xs"
        onChange={(v) => onChange(v)} />
    );
  }
  return (
    <TextInput label={fs.title || fieldKey} description={fs.description}
      value={(value as string) || ''} size="xs"
      onChange={(e) => onChange(e.target.value)} />
  );
}

function ArrayOfObjectsEditor({ title, itemSchema, items, onChange }: {
  title: string;
  itemSchema: { properties?: Record<string, unknown> };
  items: Record<string, unknown>[];
  onChange: (items: Record<string, unknown>[]) => void;
}) {
  const addItem = () => onChange([...items, {}]);
  const removeItem = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const updateItem = (idx: number, field: string, value: unknown) => {
    const updated = [...items];
    updated[idx] = { ...updated[idx], [field]: value };
    onChange(updated);
  };

  const fields = itemSchema.properties || {};

  return (
    <div>
      <Group justify="space-between" mb="xs">
        <Text size="sm" fw={600}>{title} ({items.length})</Text>
        <ActionIcon variant="light" size="sm" onClick={addItem}>
          <IconPlus size={14} />
        </ActionIcon>
      </Group>
      <Stack gap="sm">
        {items.map((item, idx) => (
          <div key={idx} style={{
            border: '1px solid var(--db-border-default)',
            borderRadius: 'var(--db-radius-lg)',
            padding: 16, background: 'var(--db-bg-muted)',
          }}>
            <Group justify="space-between" mb={8}>
              <Text size="xs" fw={500} c="dimmed">#{idx + 1}</Text>
              <CloseButton size="xs" onClick={() => removeItem(idx)} />
            </Group>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, 1fr)',
              gap: 12,
            }}>
              {Object.entries(fields).map(([fieldKey, fieldSchema]) => {
                const fs = fieldSchema as { type?: string; title?: string };
                const isWide = fs.type === 'array' || fieldKey === 'description' || fieldKey === 'name';
                return (
                  <div key={fieldKey} style={{ gridColumn: isWide ? '1 / -1' : undefined }}>
                    <SchemaField fieldKey={fieldKey} fieldSchema={fieldSchema}
                      value={item[fieldKey]}
                      onChange={(v) => updateItem(idx, fieldKey, v)} />
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {items.length === 0 && (
          <div style={{
            border: '2px dashed var(--db-border-strong)',
            borderRadius: 'var(--db-radius)',
            padding: '20px', textAlign: 'center',
          }}>
            <Text size="xs" c="dimmed">No items yet. Click + to add.</Text>
          </div>
        )}
      </Stack>
    </div>
  );
}

function InlineArrayEditor({ title, itemSchema, items, onChange }: {
  title: string;
  itemSchema: { properties?: Record<string, unknown> };
  items: Record<string, unknown>[];
  onChange: (items: unknown) => void;
}) {
  const fields = itemSchema.properties || {};
  const fieldEntries = Object.entries(fields);
  const addItem = () => onChange([...items, {}]);
  const removeItem = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const updateItem = (idx: number, field: string, value: unknown) => {
    const updated = [...items];
    updated[idx] = { ...updated[idx], [field]: value };
    onChange(updated);
  };

  return (
    <div>
      <Group justify="space-between" mb={6}>
        <Text size="xs" fw={600}>{title}</Text>
        <ActionIcon variant="subtle" size="xs" onClick={addItem}>
          <IconPlus size={12} />
        </ActionIcon>
      </Group>

      {items.length > 0 && (
        <Group gap={8} mb={4} wrap="nowrap" style={{ paddingRight: 28 }}>
          {fieldEntries.map(([fk, fs]) => {
            const f = fs as { title?: string; type?: string };
            const isNumber = f.type === 'integer' || f.type === 'number';
            return (
              <Text key={fk} size="xs" c="dimmed" fw={500}
                style={{ flex: isNumber ? 1 : 2, fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.3px' }}>
                {f.title || fk}
              </Text>
            );
          })}
        </Group>
      )}

      <Stack gap={6}>
        {items.map((item, idx) => (
          <Group key={idx} gap={8} wrap="nowrap" align="center">
            {fieldEntries.map(([fk, fs]) => {
              const f = fs as { type?: string; title?: string };
              if (f.type === 'integer' || f.type === 'number') {
                return (
                  <NumberInput key={fk} placeholder={f.title || fk} size="xs"
                    value={(item[fk] as number) ?? ''} style={{ flex: 1 }}
                    onChange={(v) => updateItem(idx, fk, v)} />
                );
              }
              return (
                <TextInput key={fk} placeholder={f.title || fk} size="xs"
                  value={(item[fk] as string) || ''} style={{ flex: 2 }}
                  onChange={(e) => updateItem(idx, fk, e.target.value)} />
              );
            })}
            <CloseButton size="xs" onClick={() => removeItem(idx)} />
          </Group>
        ))}
      </Stack>

      {items.length === 0 && (
        <Text size="xs" c="dimmed" ta="center" py="xs">No items. Click + to add.</Text>
      )}
    </div>
  );
}
