'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Alert, Badge, Button, Card, Group, Loader, Stack, Text, Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconCircleDashed, IconWand } from '@tabler/icons-react';
import {
  api, DomainPack, Project, SchemaIndexStatus,
} from '@/lib/api';
import {
  packGenApi,
  PROJECT_STATE_PACK_GENERATION,
  PROJECT_STATE_PACK_GENERATION_DONE,
  PROJECT_STATE_PACK_GENERATION_PENDING,
  PackGenProjectFields,
  PackRiskConfigEdit,
  withRiskConfigHash,
} from '@/lib/packgen-api';
import { useLatestPackReader } from '@/lib/use-latest-pack';
import { useCategoryWeightOverrides } from '@/lib/insight-scoring-api';
import { SchemaIndexPanel } from '../SchemaIndexPanel';
import PackDraftReview from './PackDraftReview';

// Pack-gen-aware view of Project — community ships Project without
// generate_pack / pack_gen_last_error / pack_gen_request, so we cast
// at the boundary.
type PackGenProject = Project & PackGenProjectFields;

export interface PackGenStatusPanelProps {
  project: PackGenProject;
  onProjectChanged: (next: PackGenProject) => void;
}

// PackGenStatusPanel renders the lifecycle UI for a project that is in
// any pack_generation_* state. It owns its own polling loop while the
// agent is generating, and surfaces a draft-pack preview + regenerate-
// section affordance once the agent finishes. The parent project page
// hides its discovery UI while this panel is visible.
export default function PackGenStatusPanel({ project, onProjectChanged }: PackGenStatusPanelProps) {
  const router = useRouter();
  const [pack, setPack] = useState<DomainPack | null>(null);
  const [packError, setPackError] = useState<string | null>(null);
  // Every re-read of the draft pack goes through this: a regeneration's read
  // and a risk save's read can overlap, and the one that resolves last wins
  // regardless of which document it holds.
  const { read: readPack, stale: packStale } = useLatestPackReader(setPack);
  // The weights that win over the pack's declared ones on this project: its
  // own, which a new project has none of. Re-read on every state change, so
  // the review shows the weights as they stand when the draft reaches it
  // rather than when generation started.
  const categoryWeights = useCategoryWeightOverrides(project.id, project.state);
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [lastFeedback, setLastFeedback] = useState<Record<string, string>>({});
  const [regenerating, setRegenerating] = useState<ReadonlySet<string>>(new Set());
  // The risk-configuration edit, which is saved rather than regenerated. Held
  // here for the reason the feedback map is: PackDraftReview is state-free so
  // this panel and the per-datasource modal share one review UI.
  const [risk, setRisk] = useState<PackRiskConfigEdit>({});
  const [riskSaving, setRiskSaving] = useState(false);
  const [riskError, setRiskError] = useState<string | null>(null);
  const [riskSaved, setRiskSaved] = useState(false);
  const [starting, setStarting] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // Schema-index status drives the "Step 1 / Step 2" progression in the
  // running-state UI. The agent builds the schema index first (which
  // can take many minutes on ERP-scale warehouses), then synthesises
  // the pack. We track the same per-project status the discovery page
  // does — by handing SchemaIndexPanel an onStatusChange callback.
  const [indexStatus, setIndexStatus] = useState<SchemaIndexStatus | null>(null);

  // Poll project state every 3s while the agent is generating. We push
  // the project up on any change to either `state` or
  // `pack_gen_last_error` — the orchestrator can record a failure
  // without flipping state (the failure surfaces in
  // pack_gen_last_error first; the state revert lands on the next
  // successful Mongo write). Done / failed transitions out of
  // pack_generation eventually unmount the poller.
  //
  // We ALSO poll during pack_generation_pending when there is no
  // recorded error — the wizard's "Generate pack" button transitions
  // the project from pending → pack_generation via the orchestrator,
  // and without this branch the project page would sit on the
  // pending UI until the user hit refresh.
  useEffect(() => {
    const polling =
      project.state === PROJECT_STATE_PACK_GENERATION ||
      (project.state === PROJECT_STATE_PACK_GENERATION_PENDING && !project.pack_gen_last_error);
    if (!polling) return;
    const interval = setInterval(async () => {
      try {
        // Use the pack-gen-aware endpoint — the community
        // GET /api/v1/projects/{id} drops generate_pack /
        // pack_gen_last_error / pack_gen_request because
        // community's Project struct no longer carries them.
        const next = await packGenApi.getProject<PackGenProject>(project.id);
        if (next.state !== project.state || next.pack_gen_last_error !== project.pack_gen_last_error) {
          onProjectChanged(next);
        }
      } catch { /* ignore poll errors */ }
    }, 3000);
    return () => clearInterval(interval);
  }, [project.id, project.state, project.pack_gen_last_error, onProjectChanged]);

  // Load the draft pack when generation finishes so we can show the
  // user what the agent produced before they commit to discovery.
  useEffect(() => {
    if (project.state !== PROJECT_STATE_PACK_GENERATION_DONE) return;
    const slug = project.domain || project.generate_pack?.pack_slug;
    if (!slug) return;
    readPack(slug).catch((e) => setPackError((e as Error).message));
  }, [project.state, project.domain, project.generate_pack?.pack_slug, readPack]);

  // The risk editor is editable only when nothing is in flight that can change
  // the pack or the project, AND the pack on screen is known to be current.
  //
  // Derived once, here, rather than assembled at the point of use: four review
  // rounds found four different operations missing from that condition — a
  // regeneration of another section, this project's acceptance, a refresh that
  // was superseded, a refresh that failed. A conjunction spread across
  // components grows a hole every time an operation is added, so each
  // operation now contributes the flag it already sets and nothing has to
  // remember to join a list.
  const riskBusy = packStale || riskSaving || starting || cancelling || regenerating.size > 0;

  const handleRegenerate = async (section: string) => {
    const fb = (feedback[section] || '').trim();
    if (!fb) {
      notifications.show({ title: 'Add feedback', message: 'Tell the agent what to change.', color: 'orange' });
      return;
    }
    setRegenerating((prev) => new Set(prev).add(section));
    try {
      await packGenApi.regenerateSection(project.id, { section, feedback: fb });
      const slug = project.domain || project.generate_pack?.pack_slug;
      if (slug) await readPack(slug);
      setLastFeedback((prev) => ({ ...prev, [section]: fb }));
      setFeedback((prev) => ({ ...prev, [section]: '' }));
      notifications.show({ title: 'Section regenerated', message: section, color: 'green' });
    } catch (e: unknown) {
      // Failed regenerate keeps the user's feedback in the textarea so
      // they can adjust and retry without retyping.
      notifications.show({ title: 'Could not regenerate', message: (e as Error).message, color: 'red' });
    } finally {
      setRegenerating((prev) => {
        const next = new Set(prev);
        next.delete(section);
        return next;
      });
    }
  };

  const handleRiskSave = async () => {
    setRiskSaving(true);
    setRiskError(null);
    setRiskSaved(false);
    try {
      // The edit carries the fingerprint it was stamped with when it was
      // first touched; this call only supplies one for an edit that was never
      // touched, where there is nothing stale to pair it with.
      await packGenApi.setRiskConfig(project.id, withRiskConfigHash(risk, pack?.risk_config_hash));
    } catch (e: unknown) {
      // Kept in the editor so the reviewer can correct a rejected weight
      // without re-entering the rest.
      setRiskError((e as Error).message);
      setRiskSaving(false);
      return;
    }

    // The write landed, so the submitted edit IS the stored configuration now.
    // Retiring it is not optional: a copy kept past this point would shadow
    // the next read that carries someone else's newer weight, and the next
    // whole-entry edit would send the shadowed value back.
    setRisk({});
    setRiskSaved(true);

    // Re-read so the editor shows what was actually stored rather than what
    // was submitted: the server normalises a cleared override to an absent
    // field, and a screen still showing the submitted value cannot be told
    // from one that saved nothing.
    //
    // A failure HERE is not a failed save, and saying so would be a lie about
    // the server's state. It leaves the pack on screen older than the
    // server's, which keeps the editor frozen with no way back except a
    // reload — so that is what it says.
    try {
      const slug = project.domain || project.generate_pack?.pack_slug;
      if (slug) await readPack(slug);
    } catch (e: unknown) {
      notifications.show({
        title: 'Saved, but could not reload the pack',
        message: `${(e as Error).message} — reload the page to see the stored settings.`,
        color: 'orange',
      });
    } finally {
      setRiskSaving(false);
    }
  };

  const handleStartDiscovery = async () => {
    setStarting(true);
    try {
      // Community's PUT /projects/{id} silently drops state writes;
      // the dedicated plugin endpoint is the only legitimate path
      // for the pack_generation_done → ready transition.
      await packGenApi.accept(project.id);
      const refreshed = await packGenApi.getProject<PackGenProject>(project.id);
      onProjectChanged(refreshed);
      notifications.show({ title: 'Pack accepted', message: 'You can run discovery now.', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    setCancelling(true);
    try {
      // Cancel covers both code paths transparently:
      //   - In-process goroutine running on the API pod that
      //     receives this request → cancel ctx → orchestrator's
      //     revertOnError writes pack_generation_pending +
      //     "cancelled by user".
      //   - Stuck marker (the API process was killed mid-run,
      //     leaving no goroutine) → safety-net FinalizePackGen
      //     IfStuck writes the same terminal state.
      // Both paths use the same runID-scoped predicate, so the
      // user-facing message is consistent regardless.
      const refreshed = await packGenApi.cancel(project.id) as PackGenProject;
      onProjectChanged(refreshed);
      notifications.show({
        title: 'Pack generation cancelled',
        message: 'You can adjust the configuration and try again from the wizard.',
        color: 'orange',
      });
    } catch (e: unknown) {
      notifications.show({ title: 'Could not cancel', message: (e as Error).message, color: 'red' });
    } finally {
      setCancelling(false);
    }
  };

  if (project.state === PROJECT_STATE_PACK_GENERATION_PENDING) {
    // While the project is still in pack_generation_pending the operator
    // can have already kicked off schema indexing from the wizard's
    // "Build schema index" button — indexing runs as a separate worker,
    // doesn't transition the project state, and may take many minutes
    // on ERP-scale warehouses. The home page is the natural progress-
    // monitoring surface for that worker so the operator doesn't have
    // to go back into the wizard's final step to watch progress.
    const indexInFlight = indexStatus?.status === 'indexing' || indexStatus?.status === 'pending_indexing';
    const indexReady = indexStatus?.status === 'ready';
    const indexFailed = indexStatus?.status === 'failed';
    const indexCancelled = indexStatus?.status === 'cancelled';
    const indexNeedsReindex = indexStatus?.status === 'needs_reindex';

    const badge = project.pack_gen_last_error
      ? { color: 'red', label: 'Last attempt failed' }
      : indexFailed
        ? { color: 'red', label: 'Indexing failed' }
        : indexCancelled
          ? { color: 'orange', label: 'Indexing cancelled' }
          : indexNeedsReindex
            ? { color: 'orange', label: 'Re-index required' }
            : indexInFlight
              ? { color: 'blue', label: 'Indexing schema (step 1 of 2)' }
              : indexReady
                // Green-but-emphatic that the pack itself is NOT yet
                // generated — "step 1 of 2" is the disambiguator
                // operators read at-a-glance, before they parse the
                // helper copy below.
                ? { color: 'green', label: 'Schema indexed — step 1 of 2' }
                : { color: 'gray', label: 'Pending' };

    const helperCopy = indexInFlight
      ? 'Step 1 of 2 — schema indexing is running. You can leave this page; the panel below updates automatically. When it is ready, open the wizard to launch step 2 — pack synthesis.'
      : indexFailed
        ? 'Schema indexing did not finish. Open the wizard to retry with the same configuration or adjust your warehouse / blurb model.'
        : indexCancelled
          ? 'Schema indexing was cancelled. Open the wizard to re-run it.'
          : indexNeedsReindex
            ? 'Schema cache was cleared. Open the wizard to rebuild the index before continuing.'
            : indexReady
              // The previous copy ("Schema index is ready. Continue
              // in the wizard…") read as "the pack is done" to
              // operators who stopped at the green badge. Spell out
              // that pack synthesis is a separate, still-pending step
              // — operators were getting stuck here because nothing
              // on the home page told them another click was required.
              // The button below now launches synthesis directly when
              // the project is ready (no wizard round-trip), so the
              // copy points at the button rather than the wizard.
              ? 'Step 1 of 2 done — schema is indexed. Pack synthesis (step 2) has not started yet: click Launch pack generation below to start it. The agent then reads your knowledge sources + indexed schema and synthesises the pack.'
              : 'Pick up where you left off in the wizard: upload knowledge sources, connect your warehouse, then launch the agent.';

    const buttonLabel = project.pack_gen_last_error
      ? 'Retry in wizard'
      : indexFailed || indexCancelled || indexNeedsReindex
        ? 'Open wizard to retry'
        : indexReady
          // The "ready" branch is the dwell point operators were
          // stuck at — naming the next verb on the button makes the
          // missing step obvious without forcing the operator to
          // read the helper copy. "Continue setup" stays the right
          // label for the truly-fresh-draft case below.
          ? 'Open wizard to launch pack'
          : 'Continue setup';

    // Gate the SchemaIndexPanel render on either (a) the project
    // already having a fully-configured warehouse (provider AND at
    // least one dataset — the agent's `index-schema` mode rejects
    // with "no datasets configured in project" without datasets,
    // and the wizard treats the warehouse step as incomplete until
    // both are set), or (b) a schema-index run already being
    // in-flight or terminal so there IS something to monitor. A
    // fresh pack-generation draft with no warehouse used to expose
    // the panel's "Build schema index" action button on the home
    // page, which `reindexSchema` would happily enqueue against the
    // unconfigured warehouse and fail far from the surface that
    // caused it. The gate keeps the home page a clean "open the
    // wizard" prompt for fresh drafts; the panel mounts the moment
    // a complete warehouse config exists OR the wizard kicks off
    // indexing.
    const indexEverStarted = indexStatus !== null && indexStatus.status !== '';
    const warehouseConfigured =
      !!project.warehouse?.provider && (project.warehouse?.datasets?.length ?? 0) > 0;
    const showIndexPanel = warehouseConfigured || indexEverStarted;

    // One-click pack-generation launch from the home page.
    // Pre-conditions match the backend:
    //   - pack_generation_pending state (this whole branch).
    //   - project.generate_pack populated + enabled — set the moment
    //     the wizard's create step lands the project, so any project
    //     that reached the schema-index step has it.
    //   - schema index is ready (the indexReady gate below).
    //   - no pack_gen_last_error from a prior attempt — if there is
    //     one, the operator needs to revisit knowledge sources / pack
    //     description in the wizard before retrying, so the button
    //     keeps routing there.
    // If any pre-condition fails we fall back to the wizard so the
    // user can fix the missing input in context.
    const packReadyForLaunch =
      indexReady &&
      !!project.generate_pack?.enabled &&
      !!project.generate_pack?.pack_name &&
      !!project.generate_pack?.pack_slug &&
      !project.pack_gen_last_error;

    const handleLaunchPack = async () => {
      setLaunching(true);
      try {
        await packGenApi.generate(project.id);
        notifications.show({
          title: 'Pack generation launched',
          message: 'The agent is synthesising the pack — this page will update automatically.',
          color: 'blue',
        });
        // Refresh the project so the home page flips to the
        // pack_generation two-step view immediately, rather than
        // waiting up to 3s for the next poll tick.
        try {
          const next = await api.getProject(project.id);
          onProjectChanged(next);
        } catch { /* polling will catch up on the next tick */ }
      } catch (e: unknown) {
        const msg = (e as Error).message;
        // 409 = state moved on (race), 400 = pack metadata missing,
        // 404 = no provider on this deployment. For 404 / 400 the
        // wizard is the only recovery surface; for 409 the next
        // poll tick will reconcile. We notify regardless so the
        // operator sees what happened.
        notifications.show({ title: 'Could not launch pack generation', message: msg, color: 'red' });
        if (msg.includes('no pending pack-generation request') || msg.includes('not available on this deployment')) {
          router.push(`/projects/${project.id}/generate`);
        }
      } finally {
        setLaunching(false);
      }
    };

    return (
      <Card withBorder p="lg">
        <Stack>
          <Group gap={8}>
            <IconWand size={18} />
            <Title order={5}>Pack generation — draft</Title>
            <Badge color={badge.color}>{badge.label}</Badge>
          </Group>
          {project.pack_gen_last_error && (
            <Alert color="red" icon={<IconAlertCircle size={16} />} title="Pack generation failed">
              <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>{project.pack_gen_last_error}</Text>
              <Text size="xs" c="dimmed" mt={6}>
                Adjust your knowledge sources or pack description in the wizard, then retry.
              </Text>
            </Alert>
          )}
          <Text size="sm" c="dimmed">{helperCopy}</Text>
          {showIndexPanel && (
            // hideWhenReady on the pack-gen-pending surface: the badge
            // ("Schema indexed — step 1 of 2") and the helper copy
            // already convey "ready", so the verbose
            // "Schema index: Ready · last built X" banner is
            // duplicative noise in steady state. The panel still polls
            // and re-appears the moment status changes
            // (needs_reindex / indexing / failed / cancelled) so the
            // operator never loses sight of in-flight or recovery
            // states. The pack_generation two-step view below keeps
            // the default (panel always visible) — there "Ready"
            // means "Step 1 done, Step 2 running" and the panel IS
            // the step-1 progress display.
            <SchemaIndexPanel projectId={project.id} onStatusChange={setIndexStatus} hideWhenReady />
          )}
          <Group justify="flex-end">
            {packReadyForLaunch ? (
              <Button onClick={handleLaunchPack} loading={launching}>
                Launch pack generation
              </Button>
            ) : (
              <Button onClick={() => router.push(`/projects/${project.id}/generate`)}>
                {buttonLabel}
              </Button>
            )}
          </Group>
        </Stack>
      </Card>
    );
  }

  if (project.state === PROJECT_STATE_PACK_GENERATION) {
    // Two-step progression. The agent runs schema indexing first (long
    // pole on ERP-scale warehouses — minutes to tens of minutes); pack
    // synthesis runs only after the index is ready.
    //   - schema_index_status indexing/pending_indexing → step 1 active
    //   - schema_index_status ready                     → step 1 done,
    //                                                     step 2 active
    //   - schema_index_status cancelled / failed        → recovery banner;
    //                                                     user has to flip
    //                                                     state back to
    //                                                     pack_generation_pending
    //                                                     to re-enter the
    //                                                     wizard.
    // Once the orchestrator finishes synth, project.state moves to
    // pack_generation_done and this branch unmounts entirely.
    const indexReady = indexStatus?.status === 'ready';
    const indexFailed = indexStatus?.status === 'failed';
    const indexCancelled = indexStatus?.status === 'cancelled';
    const indexHalted = indexFailed || indexCancelled;
    return (
      <Card withBorder p="lg">
        <Stack>
          <Group justify="space-between" align="center">
            <Group gap={8}>
              {indexHalted ? <IconAlertCircle size={18} color="var(--mantine-color-red-6)" />
                : <Loader size="xs" />}
              <Title order={5}>Generating pack</Title>
              <Badge color={indexFailed ? 'red' : indexCancelled ? 'orange' : 'blue'}>
                {indexFailed ? 'Indexing failed' : indexCancelled ? 'Cancelled' : indexReady ? 'Synthesising' : 'Indexing'}
              </Badge>
            </Group>
            {/* Cancel works against both the in-process goroutine
                and a stuck marker from a killed process — see
                handleCancel comment. Hidden once indexing halts
                (the recovery path below is "Back to wizard"). */}
            {!indexHalted && (
              <Button
                size="xs"
                variant="default"
                color="orange"
                loading={cancelling}
                onClick={handleCancel}
              >
                Cancel
              </Button>
            )}
          </Group>

          {indexHalted ? (
            <Alert
              color={indexFailed ? 'red' : 'orange'}
              icon={<IconAlertCircle size={16} />}
              title={indexFailed ? 'Schema indexing failed' : 'Schema indexing was cancelled'}
            >
              <Text size="sm">
                Pack generation can&apos;t proceed without a fresh schema index. Click <b>Back to wizard</b> to adjust your blurb model / sources / warehouse and re-run, or use <b>Retry indexing</b> in the panel below to rebuild with the same configuration.
              </Text>
              <Group justify="flex-end" mt="sm">
                <Button
                  size="xs"
                  loading={resetting}
                  onClick={() => {
                    // Project is already in pack_generation_pending
                    // (the indexing failure branch fires only inside
                    // that state); no state write needed — just
                    // navigate back to the wizard to retry.
                    setResetting(true);
                    router.push(`/projects/${project.id}/generate`);
                  }}
                >
                  Back to wizard
                </Button>
              </Group>
            </Alert>
          ) : (
            <Text size="sm" c="dimmed">
              The agent reads your warehouse schema and knowledge sources, then synthesises the pack. This usually takes a few minutes; you can leave this page and come back — we&apos;ll update automatically when it&apos;s done.
            </Text>
          )}

          <Stack gap={6}>
            <Text size="sm" fw={500}>Step 1 of 2 — Indexing schema</Text>
            <SchemaIndexPanel
              projectId={project.id}
              title="Schema index"
              onStatusChange={setIndexStatus}
            />
          </Stack>

          <Stack gap={6}>
            <Group gap={6} align="center">
              {project.pack_gen_last_error
                ? <IconAlertCircle size={14} color="var(--mantine-color-red-6)" />
                : indexReady
                  ? <Loader size="xs" />
                  : <IconCircleDashed size={14} color="var(--mantine-color-gray-5)" />}
              <Text size="sm" fw={500}>Step 2 of 2 — Synthesising pack</Text>
              {project.pack_gen_last_error
                ? <Badge size="xs" color="red">Failed</Badge>
                : indexReady
                  ? <Badge size="xs" color="blue">Running</Badge>
                  : null}
            </Group>
            {project.pack_gen_last_error ? (
              <Alert color="red" icon={<IconAlertCircle size={16} />} title="Pack synthesis failed">
                <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>{project.pack_gen_last_error}</Text>
                <Text size="xs" c="dimmed" mt={6}>
                  The agent retried 3 times before giving up. Common causes: HTTP timeout on a slow LLM, the model rejecting the prompt, or invalid pack JSON. <b>Back to wizard</b> takes you back to the configuration steps so you can adjust and retry.
                </Text>
                <Group justify="flex-end" mt="sm">
                  <Button
                    size="xs"
                    color="red"
                    loading={resetting}
                    onClick={() => {
                      // The 3-retry exhaustion path lands the project
                      // back in pack_generation_pending via the
                      // orchestrator's revert closure; no client-side
                      // state write needed — just navigate back to
                      // the wizard.
                      setResetting(true);
                      router.push(`/projects/${project.id}/generate`);
                    }}
                  >
                    Back to wizard
                  </Button>
                </Group>
              </Alert>
            ) : (
              <Text size="xs" c="dimmed">
                {indexReady
                  ? 'The agent is now feeding the indexed schema + your knowledge sources to the LLM. The retry loop validates the output up to 3 times before giving up.'
                  : indexHalted
                    ? 'Skipped — schema indexing did not finish.'
                    : 'Waits for schema indexing to finish.'}
              </Text>
            )}
          </Stack>
        </Stack>
      </Card>
    );
  }

  // PROJECT_STATE_PACK_GENERATION_DONE
  return (
    <Card withBorder p="lg">
      <Stack>
        <Group gap={8} justify="space-between">
          <Group gap={8}>
            <IconWand size={18} />
            <Title order={5}>Draft pack saved</Title>
            <Badge color="green">Saved</Badge>
          </Group>
          {/* Blocked while a risk save is in flight. Accepting snapshots the
              project's prompts from the pack as it is NOW, so an accept that
              overtakes the save would seed the pre-edit weights and the save
              would then land on a pack the project has already copied — the
              reviewer's numbers silently absent from the one place they
              matter. */}
          <Button
            onClick={handleStartDiscovery}
            loading={starting}
            disabled={riskSaving}
            title={riskSaving ? 'Saving risk settings…' : undefined}
          >
            Continue to discovery
          </Button>
        </Group>
        <Text size="sm" c="dimmed">
          The pack is saved. Use the per-section <b>Regenerate</b> buttons below to iterate (each rewrite saves inline — no manual save needed), or click <b>Continue to discovery</b> to unlock the discovery view. You can always come back to edit individual prompts later from <b>Configure → Playbook</b>.
        </Text>

        {packError && (
          <Alert color="red" icon={<IconAlertCircle size={16} />}>{packError}</Alert>
        )}

        {!pack && !packError && (
          <Group gap={8}><Loader size="xs" /><Text size="sm" c="dimmed">Loading draft…</Text></Group>
        )}

        {pack && (
          <PackDraftReview
            pack={pack}
            feedback={feedback}
            lastFeedback={lastFeedback}
            regenerating={regenerating}
            onFeedbackChange={(section, v) => setFeedback((p) => ({ ...p, [section]: v }))}
            onRegenerate={handleRegenerate}
            risk={risk}
            onRiskChange={(next) => {
              // Stamped here, against the pack the reviewer is looking at: a
              // pending edit survives a pack refresh, and the fingerprint has
              // to describe what the edit was built on rather than whatever
              // arrived since.
              setRisk(withRiskConfigHash(next, pack?.risk_config_hash));
              setRiskSaved(false);
            }}
            onRiskSave={handleRiskSave}
            riskBusy={riskBusy}
            riskError={riskError}
            riskSaved={riskSaved}
            categoryWeights={categoryWeights}
          />
        )}
      </Stack>
    </Card>
  );
}
