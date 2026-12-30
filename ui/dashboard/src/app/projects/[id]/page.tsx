'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams } from 'next/navigation';
import {
  Button, Checkbox, Collapse, Group, Loader, Menu, Modal, NumberInput,
  ScrollArea, Stack, Text,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle, IconBulb, IconChartBar, IconCheck,
  IconDatabase, IconPlayerPause, IconPlayerPlay, IconShieldCheck, IconStack2, IconX,
} from '@tabler/icons-react';
import Link from 'next/link';
import Shell from '@/components/layout/AppShell';
import { SchemaIndexPanel } from '@/components/SchemaIndexPanel';
import { RunErrorIndicator } from '@/components/common/RunErrorIndicator';
import PackGenStatusPanel from '@/components/projects/PackGenStatusPanel';
import { UpcomingInvestigation } from '@/components/projects/UpcomingInvestigation';
import { DatasourceBadge } from '@/components/common/UIComponents';
import {
  api, ApiError, DebugLogEntry, DiscoveryResult, DiscoveryRunStatus, Insight, Project, RunStep, SchemaIndexStatus,
  PROJECT_STATE_READY, enabledAnalysisAreas,
} from '@/lib/api';
import { runLabels } from '@/lib/run-labels';
import {
  packGenApi,
  PackGenProjectFields,
  PROJECT_STATE_PACK_GENERATION_PENDING,
  PROJECT_STATE_PACK_GENERATION,
  PROJECT_STATE_PACK_GENERATION_DONE,
} from '@/lib/packgen-api';

type PackGenProject = Project & PackGenProjectFields;

function isPackGenState(state?: string): boolean {
  return state === PROJECT_STATE_PACK_GENERATION_PENDING
    || state === PROJECT_STATE_PACK_GENERATION
    || state === PROJECT_STATE_PACK_GENERATION_DONE;
}

// isReadyState is the one definition of "discovery may run on this project":
// the ready state, or no state at all on a project that predates the field.
// Both the area lookup and the render guard below read it, so they cannot
// disagree about when a project has a playbook to offer.
function isReadyState(state?: string): boolean {
  return !state || state === PROJECT_STATE_READY;
}

// pollQuestionsNudge polls for clarifying questions after a run completes and
// toasts once when some appear. Question generation runs after the status flip
// (bounded by DISCOVERY_QUESTIONS_TIMEOUT), so a single immediate check usually
// races ahead of the insert; poll across the window and stop on the first hit.
async function pollQuestionsNudge(projectId: string) {
  const MAX_ATTEMPTS = 20;
  const DELAY_MS = 10000;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    try {
      const qs = await api.listProjectQuestions(projectId, { status: 'pending' });
      const n = qs?.length || 0;
      if (n > 0) {
        notifications.show({
          title: `${n} question${n > 1 ? 's' : ''} await you`,
          message: runLabels.sharpen,
          color: 'blue',
        });
        return;
      }
    } catch (e) {
      // Community builds have no questions endpoint — a 404 is permanent, so
      // stop rather than retrying for the whole window.
      if (e instanceof ApiError && e.status === 404) return;
    }
    await new Promise((r) => setTimeout(r, DELAY_MS));
  }
}

export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<Project | null>(null);
  const [discoveries, setDiscoveries] = useState<DiscoveryResult[]>([]);
  const [run, setRun] = useState<DiscoveryRunStatus | null>(null);
  // Two counters, because "is this response stale?" has two different
  // answers and one counter kept getting them confused.
  //
  // actionEpoch counts the out-of-band changes to `run` — trigger, cancel,
  // resume, discard. A poll captures it before its request and drops the
  // answer if it moved, because such a response describes the world as it
  // was before the operator acted.
  //
  // pollSeq orders the polls against each other. At a 2s interval they
  // overlap, and the two failures are mirror images: an OLDER answer landing
  // last used to erase a newer run, and then fencing on "anything changed"
  // made a NEWER answer get dropped because the older one had already
  // applied. Neither is fixable by one number. Each poll takes a ticket, and
  // an answer is applied only if no later-issued poll has already applied —
  // last request wins, regardless of arrival order.
  //
  // This exists because a status response is not only stale, it can be
  // actively wrong: an answer computed before the operator started a run says
  // "no run", and applying it hid a live one. Fencing on the run's STATUS was
  // the first attempt and is not enough — a newly triggered run that fails
  // fast is terminal by the time the stale answer lands, so a status test
  // cannot tell it from the run the answer was about. The generation can.
  const actionEpoch = useRef(0);
  const pollTicket = useRef(0);
  const appliedPoll = useRef(0);
  // runRef mirrors `run` for the async paths that have to act on the run as
  // it is NOW rather than as it was when their closure was made. A poll's
  // ticket orders it by when it was ISSUED, which is not the same as how
  // fresh its view of `run` is: a poll issued before an earlier one answered
  // carries the higher ticket and the older closure. Acting on that closure
  // means asking the server about a run that is no longer the installed one.
  const runRef = useRef<DiscoveryRunStatus | null>(null);
  // writeRun is the ONLY way `run` is written, which is what lets the mirror
  // be exact instead of eventual.
  //
  // It was an effect on [run] first, and that is a beat too late: two poll
  // replies can resolve in one microtask drain, so the first queues its
  // setRun while the second reads a mirror that no commit has reached yet.
  // The second then decides against the run BEFORE the replacement — which
  // is the whole class of bug the mirror was added to close, reintroduced
  // one step further along. Assigned here, every reader after a write sees
  // the write.
  const writeRun = useCallback((next: DiscoveryRunStatus | null) => {
    runRef.current = next;
    setRun(next);
  }, []);
  // installRun is how an ACTION writes `run`: it sets and bumps together, so
  // no call site can do one without the other.
  const installRun = useCallback((next: DiscoveryRunStatus | null) => {
    actionEpoch.current += 1;
    writeRun(next);
  }, [writeRun]);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [analysisAreas, setAnalysisAreas] = useState<{ id: string; name: string }[]>([]);
  const [selectedAreas, setSelectedAreas] = useState<string[]>([]);
  const [maxSteps, setMaxSteps] = useState(100);
  // minSteps rejects premature completion from the LLM — important for
  // reasoning models that tend to terminate exploration too early. The
  // value auto-tracks 60% of maxSteps until the user edits it; after that
  // it stays wherever the user put it (minStepsTouched flips to true).
  // Sending `undefined` to the API omits the field so the server applies
  // its own default; sending 0 explicitly disables the floor.
  const [minSteps, setMinSteps] = useState<number>(60);
  const [minStepsTouched, setMinStepsTouched] = useState(false);
  // schemaIndexStatus is refreshed by SchemaIndexPanel's poll loop. When
  // status is not "ready" we disable the Run Discovery button because the
  // agent will 409 anyway (plan §8.4 — discovery is gated on the index).
  const [schemaIndexStatus, setSchemaIndexStatus] = useState<SchemaIndexStatus | null>(null);
  // Dismissing a finished run hides its panel. State rather than a ref
  // because visibility is now a render decision: the run itself is KEPT so
  // polling can carry on, and a dismissal that stopped the poll was the bug —
  // a resume re-enters the same run id, so dismiss a failed run, have someone
  // resume it, and this page showed nothing live until a reload.
  const [dismissedRunId, setDismissedRunId] = useState<string | null>(null);

  // Pulled out as scalars so the area lookup below re-runs on the project's
  // state TRANSITION rather than on every fresh project object.
  const projectLoaded = project !== null;
  const projectState = project?.state;

  useEffect(() => {
    // Use the pack-gen-aware fetch so generate_pack /
    // pack_gen_last_error / pack_gen_request land for projects
    // mid-generation (the community endpoint drops those fields).
    // For ready projects the extra fields are absent in the doc and
    // the cast is a no-op.
    Promise.all([
      packGenApi.getProject<Project>(id).then((p) => {
        setProject(p);
      }).catch(() => api.getProject(id).then(setProject)),
      api.listDiscoveries(id).then((d) => setDiscoveries(d || [])).catch(() => setDiscoveries([])),
    ])
      .catch((e) => notifications.show({ title: 'Error', message: e.message, color: 'red' }))
      .finally(() => setLoading(false));
  }, [id]);

  // The area picker reads the project's OWN playbook, not its domain pack's
  // areas (platform #573). The pack seeds a project's areas once, at creation,
  // and the two diverge from then on — so the pack's list hid every custom
  // area the project had added, and still offered ones it had switched off or
  // deleted. enabledAnalysisAreas keeps the entries a run can execute.
  //
  // Keyed on the project's STATE, and not on its domain and category: pack
  // generation sets those, and it sets them well before there is a playbook to
  // read. A pack-gen project is created with no prompts at all, and AcceptPack
  // writes them as it flips the project to ready — so that transition is what
  // means the areas now exist, and it is also the only state in which this
  // picker renders. Keyed on domain/category instead, accepting a draft never
  // re-ran this: the list stayed as it was at mount, so a regenerated pack's
  // areas were missing and its removed ones still selectable until a reload.
  //
  // This replaces the earlier domain/category trigger, which was there for the
  // same reason — a pack-gen project populating its area menu without a page
  // refresh — and still does that, one transition later.
  useEffect(() => {
    if (!projectLoaded || !isReadyState(projectState)) {
      setAnalysisAreas([]);
      return;
    }
    api.getPrompts(id)
      .then((p) => setAnalysisAreas(enabledAnalysisAreas(p)))
      .catch(() => { /* non-fatal — areas menu shows empty */ });
  }, [id, projectLoaded, projectState]);

  const pollStatus = useCallback(async () => {
    try {
      const epoch = actionEpoch.current;
      pollTicket.current += 1;
      const ticket = pollTicket.current;
      const status = await api.getProjectStatus(id);
      // An ACTION changed `run` while this was in flight, so this answer is
      // about the previous state. Drop it whole rather than reasoning about
      // which parts still apply; the next poll is 2s away.
      if (actionEpoch.current !== epoch) return;
      // A later-issued poll already APPLIED, so this one is behind.
      if (ticket < appliedPoll.current) return;
      // applyPoll writes a poll's result WITHOUT bumping actionEpoch: a poll
      // is not an action, and treating it as one is what let an older answer
      // invalidate a newer request.
      //
      // The watermark moves HERE, at the write, not when the request was
      // issued, because a poll that has written nothing has no claim on
      // being the latest applied. Claimed up front, an empty status answer
      // held the claim while its getRun reconcile was still outstanding, so
      // a newer poll arriving first cancelled that reconcile — and with a
      // lookup slower than the 2s interval, every one of them.
      //
      // Whether that can starve the panel indefinitely I could not
      // demonstrate: the poll holding the claim is always the newest one,
      // and its own reconcile completes when its lookup resolves. So this
      // is the more honest reading of what the watermark means, not a fix
      // for a reproduced hang.
      const applyPoll = (next: DiscoveryRunStatus | null) => {
        if (ticket < appliedPoll.current) return;
        appliedPoll.current = ticket;
        writeRun(next);
      };
      // claimPoll holds the watermark for an answer that was ACTED ON but
      // needed no write — one that confirms what is already installed.
      // Confirming is incorporating: the alternative left the watermark
      // behind a poll whose answer had been accepted, so an older poll's
      // still-pending answer could pass the fence afterwards and act on a
      // view of `run` that the confirmed one had already superseded.
      const claimPoll = () => {
        if (ticket < appliedPoll.current) return;
        appliedPoll.current = ticket;
      };
      // A successful read with no run means the project has none to show —
      // every run discarded, or the last one deleted with its project data.
      // Clearing is the only way the panel goes away: a terminal run is not
      // polled, so a stale one would sit there offering Resume and Discard
      // for ever. Only on a SUCCESSFUL read; a failed one is handled by the
      // catch below, which deliberately keeps what is on screen.
      // Two fences, because there are two different ways an empty answer can
      // be wrong, and each catches what the other cannot:
      //
      //   - the epoch check above: the answer describes an older world,
      //     because `run` changed while the request was in flight. It covers
      //     a run of ANY status, which a status test cannot — one that failed
      //     fast is terminal by the time the stale answer lands.
      //   - this one: the answer contradicts a run we believe is LIVE. That
      //     should not happen (a running run has a document), and the cost of
      //     believing it is high: clearing stops the poll, which is gated on a
      //     live run, so a wrong clear does not heal. A terminal run is
      //     cleared, which is the discarded-panel case this branch exists for.
      if (status && !status.run) {
        // runRef, not the closure's `run`: this branch asks the server about
        // one specific run and then acts on the answer, so it has to name the
        // run that is actually installed. With a closure snapshot it could
        // ask about a run two polls out of date and then install THAT over a
        // live one — a worse outcome than the stranded panel the lookup is
        // here to fix.
        const cached = runRef.current;
        // `paused` counts as believable here alongside the live statuses: a
        // paused run has a document, so a project-level answer of "no run"
        // contradicts it, and clearing on that answer would take away the
        // Resume button with nothing to bring it back — the poll is gated on
        // the run existing. The direct getRun below settles it instead.
        const cachedIsLive = !!cached
          && (cached.status === 'running' || cached.status === 'pending' || cached.status === 'paused');
        if (!cachedIsLive) {
          applyPoll(null);
          return;
        }
        // We believe a run is live and the project reports none. Keeping it
        // unconditionally was the safe half of the trade, but it strands the
        // panel: a run the startup sweep failed and another tab then
        // discarded is legitimately absent here, while this tab's cache still
        // says `running` — so progress and Cancel stay on screen for ever and
        // `isRunning` keeps the trigger disabled. Ask about that run directly
        // rather than guessing from the project-level answer.
        try {
          const fresh = await api.getRun(cached.id);
          // Only the action fence here; applyPoll re-checks the watermark
          // at the moment of the write.
          if (actionEpoch.current !== epoch) return;
          // Gone, or discarded elsewhere: the panel goes. Otherwise adopt
          // what the server says, terminal or not — that is the truth, and a
          // terminal panel is a normal thing to show.
          applyPoll(!fresh || fresh.discarded_at ? null : fresh);
        } catch {
          // No information, so no decision: keep what is on screen. The next
          // poll asks again.
        }
        return;
      }
      if (status?.run) {
        const newRun = status.run as unknown as DiscoveryRunStatus;
        // A dismissed run that is live again is news, not noise: drop the
        // dismissal so the panel comes back and so a LATER finish is shown
        // rather than silently re-hidden. Dismiss means "hide this finished
        // run", not "hide this run id for ever".
        if (newRun.status === 'running' || newRun.status === 'pending') {
          setDismissedRunId((prev) => (prev === newRun.id ? null : prev));
        }
        // Both of the comparisons below are against the run that is
        // INSTALLED, not the one this closure captured. The two diverge
        // exactly when an overlapping poll installed something in between,
        // and then the closure answers the wrong question: "is this
        // different from what I last saw" rather than "is this different
        // from what is on screen".
        //
        // Staleness is not this check's job. The watermark above is the
        // staleness fence — every accepted answer claims it, so a poll that
        // gets this far is the newest one that has been acted on, and its
        // answer is the freshest information available.
        const installed = runRef.current;
        // `paused` is in here because this page WATCHES paused runs (another
        // tab can resume them), so `paused` → `completed` is a transition it
        // really observes. Left out, the completion side-effects below never
        // fire for it: polling then stops, because the run is terminal, and
        // the discovery it just produced is missing from the list until
        // somebody reloads. The slow watcher was added without extending
        // this, which is what made the gap.
        const wasRunning = installed
          && (installed.status === 'running' || installed.status === 'pending' || installed.status === 'paused');
        const nowDone = newRun.status === 'completed' || newRun.status === 'failed';
        // Only replace `run` when something we render actually changed. The
        // status endpoint answers as fast as we ask and `newRun` is freshly
        // parsed JSON — never reference-equal to `run` — so an unconditional
        // setRun would flip `run`'s identity on every response. Because
        // pollStatus used to list `run` as a dependency and an effect below
        // calls pollStatus, that turned every response into re-render → new
        // pollStatus → fetch → setRun → …, an unbounded request loop (#405).
        // It no longer does, so the loop cannot form either way; this stays
        // because re-rendering the panel on every no-op response is waste.
        // `updated_at` is bumped server-side on every write to the run doc,
        // so comparing it (with id/status) keeps the live progress header
        // ticking during a run while skipping the no-op responses.
        // Compared against the installed run, this is also what stops a
        // superseded run staying on screen: two dismissed-run polls both
        // capture A, the first installs a newer failed B, and the second
        // answers A — unchanged against its own closure, so it wrote
        // nothing and left B up. B is terminal and is not the dismissed
        // run, so polling stops and B's Resume and Discard sit there
        // indefinitely, both of them certain to 409 once another tab has
        // discarded it.
        const runChanged = !installed
          || installed.id !== newRun.id
          || installed.status !== newRun.status
          || installed.updated_at !== newRun.updated_at;
        if (runChanged) applyPoll(newRun);
        else claimPoll();
        if (wasRunning && nowDone) {
          api.listDiscoveries(id).then((d) => setDiscoveries(d || [])).catch(() => {});
          // Nudge the analyst if the run left clarifying questions to answer.
          // Generation is a best-effort step that runs AFTER completion (bounded
          // by DISCOVERY_QUESTIONS_TIMEOUT), so poll for a while rather than
          // firing one immediate query that would usually race ahead of the
          // insert and silently show nothing.
          if (newRun.status === 'completed') void pollQuestionsNudge(id);
        }
      }
    } catch { /* ignore */ }
    // No `run` dependency: every read of it in here now goes through runRef,
    // so this callback is stable. That closes #405 at the root rather than
    // by comparison — the loop was re-render → new pollStatus → fetch →
    // setRun → re-render, and a pollStatus that does not change identity
    // when `run` does cannot enter it. The interval effect below still
    // re-arms on `run`, because the cadence depends on its status.
  }, [id, writeRun]);

  // The 2s poll is gated on an in-flight run, plus one case that is not in
  // flight: a run this page has DISMISSED. A resume re-enters the same run id,
  // so a dismissed failed run can come back to life from another tab, another
  // user, or the API — and nothing here would notice, because a terminal run
  // does not poll. Watched at a much slower cadence: the panel is hidden, the
  // tab may sit open for hours, and all this is waiting for is a status flip.
  //
  // The status checks stay inline. isRunning / justFinished are declared
  // further down, so naming them in the dependency array below would evaluate
  // them during render before their initialisers have run.
  useEffect(() => {
    if (!run) return;
    const live = run.status === 'running' || run.status === 'pending';
    const watchingDismissed = dismissedRunId === run.id && !live;
    // A PAUSED run is watched on the slow cadence too, for a sharper version
    // of the dismissed-run reason above: it is the state a run sits in
    // longest, and the one most likely to be acted on from somewhere else —
    // another tab, another operator, or the API. Without this the panel would
    // show Resume and Cancel for a run that had already been resumed
    // elsewhere, indefinitely, because a non-live run does not poll and
    // nothing would bring it back.
    const watchingPaused = run.status === 'paused';
    if (!live && !watchingDismissed && !watchingPaused) return;
    const interval = setInterval(pollStatus, live ? 2000 : 15000);
    return () => clearInterval(interval);
  }, [run, pollStatus, dismissedRunId]);

  // Fetch the current run once per project on load. Keying this on `id` (not
  // pollStatus's identity) is what makes it fire once per project: pollStatus
  // is recreated whenever `run` changes, so the old `[pollStatus]` re-ran this
  // on every response and drove the loop above (#405). pollStatus is
  // deliberately omitted from the deps here.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { pollStatus(); }, [id]);

  const handleTrigger = async (areas?: string[]) => {
    setTriggering(true);
    try {
      const opts: { areas?: string[]; max_steps?: number; min_steps?: number } = {};
      if (areas && areas.length > 0) opts.areas = areas;
      if (maxSteps !== 100) opts.max_steps = maxSteps;
      // Only send min_steps when the user actively touched the field. If
      // untouched, the server computes the 60%-of-max_steps default — so
      // the default stays in one place and bumping max_steps on the server
      // automatically adjusts the floor for untouched clients.
      if (minStepsTouched) opts.min_steps = minSteps;
      const result = await api.triggerDiscovery(id, Object.keys(opts).length > 0 ? opts : undefined);
      if (result.run_id) {
        const newRun = await api.getRun(result.run_id);
        installRun(newRun);
      }
      const floor = minStepsTouched ? minSteps : Math.floor(maxSteps * 0.6);
      notifications.show({
        title: runLabels.started,
        message: `${maxSteps} steps (min ${floor})`,
        color: 'blue',
      });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setTriggering(false);
      setSelectedAreas([]);
    }
  };

  if (loading) return <Shell><Loader /></Shell>;
  if (!project) return <Shell><Text>Project not found</Text></Shell>;

  // Pack-gen-managed states render the lifecycle panel (polling +
  // draft preview + section regeneration + accept / retry). The
  // panel calls back here on every state transition so the parent
  // re-renders to discovery once the user accepts the pack.
  if (isPackGenState(project.state)) {
    const breadcrumbPg = [
      { label: 'Projects', href: '/' },
      { label: project.name },
    ];
    return (
      <Shell breadcrumb={breadcrumbPg}>
        <PackGenStatusPanel
          project={project as PackGenProject}
          onProjectChanged={(next) => setProject(next)}
        />
      </Shell>
    );
  }

  // Any other non-"ready" plugin-managed state hides discovery with
  // a generic placeholder. A different plugin's overlay can replace
  // this whole page with its own implementation.
  const projectReady = isReadyState(project.state);
  if (!projectReady) {
    const breadcrumbPg = [
      { label: 'Projects', href: '/' },
      { label: project.name },
    ];
    return (
      <Shell breadcrumb={breadcrumbPg}>
        <Text>This project is in state &quot;{project.state}&quot; — managed by an installed plugin. Discovery is unavailable until the plugin transitions the project to &quot;ready&quot;.</Text>
      </Shell>
    );
  }

  const isRunning = run && (run.status === 'running' || run.status === 'pending');
  // A paused run is neither live nor finished, so it needs naming separately:
  // it keeps its panel (that is where Resume lives), gets no Dismiss and no
  // Discard, and does not block the next run — the server does not count it as
  // active either.
  const isPaused = run && run.status === 'paused';
  // Schema index must be "ready" (or legacy ready-by-default with a
  // warehouse configured) before discovery can proceed. Block the Run
  // button otherwise so users see the gate reason in the banner instead
  // of a 409 toast.
  const schemaReady = schemaIndexStatus
    ? schemaIndexStatus.status === 'ready'
    : (project.schema_index_status === 'ready' || project.schema_index_status === undefined);
  const triggerDisabled = !!isRunning || !schemaReady;
  // Whether SchemaIndexPanel actually renders anything. It returns null in
  // two cases under hideWhenReady — before the first poll lands, and once
  // the status is 'ready' — and this mirrors both. Deliberately NOT derived
  // from schemaReady: that one falls back to project.schema_index_status
  // when the poll has not landed, which is the right answer for gating the
  // Run button and the wrong one for "is the panel on screen".
  const schemaPanelVisible = !!schemaIndexStatus && schemaIndexStatus.status !== 'ready';
  const justFinished = run && (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled');
  // Hidden while dismissed AND still finished. The moment the run is live
  // again — a resume re-enters the same id — justFinished goes false and the
  // panel returns on its own, which is the whole point of keeping the run in
  // state instead of nulling it.
  const hiddenByDismissal = !!run && dismissedRunId === run.id && !!justFinished;
  // isPaused is in here because a paused run is the one case where the panel
  // must stay up for a run that is NOT live and NOT finished — it is where
  // Resume lives, and without this the panel (and the button) vanish the
  // moment the agent honours a pause.
  const showRunPanel = (isRunning || isPaused || justFinished) && !hiddenByDismissal;

  // Aggregate stats
  const totalRuns = discoveries.length;
  const totalInsights = discoveries.reduce((sum, d) => sum + (d.summary?.total_insights || 0), 0);
  const totalRecs = discoveries.reduce((sum, d) => sum + (d.summary?.total_recommendations || 0), 0);
  // The findings worth acting on now, across every run of the project.
  //
  // By the priority tier, which folds the severity band together with whether
  // the claim held up -- and falling back to the severity word on a run from
  // before the derivation, `critical` included. Reading only the word would
  // report zero on every current run; reading only the tier would report zero
  // on every older one.
  const criticalCount = discoveries.reduce((sum, d) =>
    sum + (d.insights?.filter(isActNow).length || 0), 0);
  const latestAgo = discoveries.length > 0
    ? formatTimeAgo(new Date(discoveries[0].discovery_date))
    : null;

  const breadcrumb = [
    { label: 'Projects', href: '/' },
    { label: project.name },
  ];

  // One button starts a learning session over every area, as "Run All Areas"
  // did. The step budget and the choice of areas are still there, behind
  // "Advanced", for the admin who wants them.
  const topBarActions = (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
      {/* A project can have dozens of analysis areas. The size middleware caps
          the dropdown at the space left below the link, so the area list
          scrolls inside it and "Run selected" stays on screen. */}
      <Menu shadow="md" width={280} disabled={triggerDisabled} position="bottom-end"
        middlewares={{ flip: true, shift: true, size: { padding: 12 } }}>
        <Menu.Target>
          <button type="button" data-testid="run-advanced" style={{
            background: 'none', border: 'none', padding: '6px 2px',
            color: 'var(--db-text-secondary)', fontSize: 13, fontWeight: 500,
            fontFamily: 'inherit', textDecoration: 'underline', textUnderlineOffset: 3,
            cursor: triggerDisabled ? 'default' : 'pointer', opacity: triggerDisabled ? 0.5 : 1,
          }}>
            {runLabels.pickerTrigger}
          </button>
        </Menu.Target>
        <Menu.Dropdown style={{ display: 'flex', flexDirection: 'column', overflowY: 'auto' }}>
          <Menu.Label>Exploration steps</Menu.Label>
          <div style={{ padding: '4px 12px 8px' }}>
            <NumberInput size="xs" value={maxSteps}
              onChange={(v) => {
                const next = Number(v) || 100;
                setMaxSteps(next);
                // Auto-track 60% of max_steps until the user customises the floor.
                if (!minStepsTouched) setMinSteps(Math.floor(next * 0.6));
              }}
              min={5} max={500} step={5} description="More steps go deeper" />
          </div>
          <Menu.Label>Minimum steps</Menu.Label>
          <div style={{ padding: '4px 12px 8px' }}>
            <NumberInput size="xs" value={minSteps}
              onChange={(v) => {
                const next = Number(v);
                setMinSteps(Number.isFinite(next) && next >= 0 ? next : 0);
                setMinStepsTouched(true);
              }}
              min={0} max={maxSteps} step={5}
              error={minSteps > maxSteps ? `Cannot exceed ${maxSteps}` : undefined}
              description={minStepsTouched
                ? 'Stops the session ending early. 0 turns it off.'
                : `Default: 60% of the maximum (${Math.floor(maxSteps * 0.6)})`} />
          </div>
          <Menu.Item onClick={() => handleTrigger()}>Run All Areas</Menu.Item>
          <Menu.Divider />
          <Menu.Label>Select areas</Menu.Label>
          <div data-testid="run-discovery-area-list"
            style={{ flex: '1 1 auto', minHeight: 120, overflowY: 'auto' }}>
            {analysisAreas.map((area) => (
              <Menu.Item key={area.id} closeMenuOnClick={false}>
                <Checkbox label={area.name} checked={selectedAreas.includes(area.id)}
                  onChange={(e) => {
                    if (e.currentTarget.checked) setSelectedAreas([...selectedAreas, area.id]);
                    else setSelectedAreas(selectedAreas.filter((a) => a !== area.id));
                  }} />
              </Menu.Item>
            ))}
          </div>
          {selectedAreas.length > 0 && (
            <>
              <Menu.Divider />
              <Menu.Item color="blue" onClick={() => handleTrigger(selectedAreas)}>
                Run Selected ({selectedAreas.length})
              </Menu.Item>
            </>
          )}
        </Menu.Dropdown>
      </Menu>
      <button type="button" data-testid="start-learning-session"
        disabled={triggerDisabled}
        onClick={() => handleTrigger()}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          background: 'var(--db-text-primary)', color: '#fff',
          border: 'none', borderRadius: 6, padding: '6px 14px',
          fontSize: 13, fontWeight: 500, cursor: triggerDisabled ? 'default' : 'pointer',
          fontFamily: 'inherit', opacity: triggerDisabled ? 0.5 : 1,
          transition: 'background 120ms ease',
        }}
        onMouseEnter={e => { if (!triggerDisabled) e.currentTarget.style.background = '#333'; }}
        onMouseLeave={e => { e.currentTarget.style.background = 'var(--db-text-primary)'; }}
        title={!schemaReady ? 'The schema index is not ready yet. See the banner above.' : undefined}
      >
        <IconPlayerPlay size={14} />
        {isRunning ? runLabels.inFlight : !schemaReady ? 'Waiting for schema index...' : runLabels.start}
      </button>
    </div>
  );

  return (
    <Shell breadcrumb={breadcrumb} actions={topBarActions}>
      {/* Schema-index status banner — polls every 2s while indexing.
          hideWhenReady keeps the banner invisible on the discovery
          steady state (status=ready), since the panel only adds value
          when there's something to act on (indexing in flight,
          needs_reindex after Settings → Clear cache, failed /
          cancelled recovery). The Re-index entry point on the panel
          re-appears the moment status flips back to non-ready. */}
      {/* The panel stays mounted even when it renders nothing: it owns the
          poll that feeds onStatusChange, so rendering the wrapper
          conditionally would unmount the only thing that can report a
          status change and the panel could never come back. Only the
          margin is conditional, or the empty wrapper keeps spending 16px
          above the stats row in the steady state. */}
      <div style={{ marginBottom: schemaPanelVisible ? 16 : 0 }}>
        <SchemaIndexPanel projectId={id} onStatusChange={setSchemaIndexStatus} hideWhenReady />
      </div>

      {/* Aggregate Stats Row */}
      {totalRuns > 0 && (
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gap: 12,
          marginBottom: 24,
        }}>
          <StatCard label="Total Runs" value={totalRuns} subtitle={latestAgo ? `Latest: ${latestAgo}` : undefined} />
          <StatCard label="Total Insights" value={totalInsights} subtitle={criticalCount > 0 ? `${criticalCount} to act on now` : undefined} />
          <StatCard label="Recommendations" value={totalRecs} valueColor="var(--db-green-text)" />
          <StatCard label="Queries Executed" value={discoveries.reduce((sum, d) => sum + (d.summary?.queries_executed || 0), 0)} />
        </div>
      )}

      {/* What's next — a compact preview of the open ledger threads +
          pending playbook changes carried into the next run. Renders
          nothing when the ledger is empty or the feature is off. */}
      <UpcomingInvestigation
        projectId={id}
        // A run that has just finished is about to change the ledger, and the
        // card may have loaded while it was running: look again then.
        refreshKey={run && run.status === 'completed' ? run.id : ''}
      />

      {/* Live Run Panel — keyed on run.id so a new run cleanly remounts
          the panel (fresh steps state + cursor) instead of needing an
          in-component reset effect. */}
      {showRunPanel && run && (
        <LiveRunPanel key={`${run.id}:${run.attempt ?? 1}`} run={run} onDismiss={() => {
          // Per-tab hide of a finished run, not a server call. The run stays
          // in state so the poll below can keep watching it — a resume
          // elsewhere brings the panel back — and hiddenByDismissal is what
          // takes it off screen.
          //
          // Split out of onCancel, which used to do both jobs depending on
          // the run's status. Once Cancel grew a confirmation dialog that
          // overloading would have put one in front of a local no-op.
          setDismissedRunId(run.id);
        }} onPause={async () => {
          try {
            const res = await api.pauseRun(run.id);
            // Optimistically stamp the request so the panel says "Pausing…"
            // on the next frame rather than after the 2s poll. The run stays
            // `running`, which is also what the server did: an agent is alive
            // and finishing its step, so the poll must keep running — it is
            // what will show the flip to `paused` when the agent lands it.
            installRun({
              ...run,
              pause_requested_at: new Date().toISOString(),
              pause_deadline_at: res.pause_deadline_at,
            });
            notifications.show({
              title: 'Pausing',
              message: 'The run will stop after the step it is on, keeping its progress. Resume it when you are ready.',
              color: 'blue',
            });
          } catch (e: unknown) {
            // A 409 is a real answer — the run is past the point where
            // stopping is free, it already has a pause pending, or it
            // finished while the click was in flight — so show what the
            // server said rather than a generic failure.
            notifications.show({ title: 'Cannot pause', message: (e as Error).message, color: 'red' });
            // And re-read, because every refusal means the server knows
            // something this tab does not. Same guards as the resume path:
            // never install an empty response over a live run, and never
            // install this run over a different one that started meanwhile.
            try {
              const fresh = await api.getRun(run.id);
              if (fresh && runRef.current?.id === run.id) installRun(fresh);
            } catch {
              // The real error is already on screen.
            }
          }
        }} onCancel={async () => {
          try {
            await api.cancelRun(run.id);
            installRun({ ...run, status: 'cancelled' });
            notifications.show({ title: 'Cancelled', message: runLabels.cancelled, color: 'orange' });
          } catch (e: unknown) {
            notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
          }
        }} onResume={async () => {
          try {
            const res = await api.resumeRun(run.id);
            // Optimistically flip to running so the 2s poll re-arms
            // immediately — it is gated on the run being live, and waiting
            // for the next status response would leave the panel looking
            // dead for a beat after the click.
            installRun({ ...run, status: 'running', error: '', attempt: res.attempt });
            notifications.show({
              title: 'Resuming',
              message: `Attempt ${res.attempt} — replaying the steps already executed`,
              color: 'blue',
            });
          } catch (e: unknown) {
            // A 409 here is a real answer (the checkpoint expired, or
            // another request got there first), so show what the server
            // said rather than a generic failure.
            notifications.show({ title: 'Cannot resume', message: (e as Error).message, color: 'red' });
            // Then re-read the run, because every refusal means the server
            // knows something this tab does not — most sharply when another
            // tab or user won the race and the run is ALREADY running. A
            // terminal run does not poll, so without this the panel would go
            // on offering Resume for an active run until someone reloaded.
            try {
              const fresh = await api.getRun(run.id);
              // Two conditions, and the second is the one that is easy to
              // miss. The read must have returned a run — replacing state
              // with an empty response would blank the panel, a worse
              // outcome than the stale view this refresh exists to fix. And
              // the run on screen must still be THIS run: a refusal is a
              // round-trip, which is plenty of time for a different run to
              // be started, and installing the old failed one over a live
              // one would hide its progress and its Cancel button until
              // somebody reloaded, because a terminal run does not poll.
              // Same check the discard handler makes, for the same reason.
              //
              // The case this refresh exists for still works: when another
              // tab won the race the run id is unchanged and only its status
              // is stale, so the guard passes.
              if (fresh && runRef.current?.id === run.id) installRun(fresh);
            } catch {
              // The real error is already on screen; a failed refresh adds
              // nothing to it.
            }
          }
        }} onDiscard={async () => {
          try {
            await api.discardRun(run.id);
            notifications.show({
              title: 'Discarded',
              message: 'This run no longer represents the project and cannot be resumed. Its history stays readable.',
              color: 'gray',
            });
            // Drop the local run and re-read rather than guessing what takes
            // its place: the server decides which run (if any) represents the
            // project now, and it is no longer this one. Clearing the
            // dismissal too, so the replacement is not hidden by a stale one.
            setDismissedRunId(null);
            // Only this run. Another discovery can have started while the
            // request was in flight, and clearing that one would hide a live
            // run's progress and Cancel with nothing to bring them back.
            // The mirror is written synchronously with every setRun, so it
            // already holds what a functional update would have been handed
            // — and reading it keeps `run` to a single writer. The epoch
            // bumps either way: the discard landed, so an in-flight poll's
            // answer describes a world that no longer exists whether or not
            // this tab's panel is the run that went.
            const current = runRef.current;
            actionEpoch.current += 1;
            if (current && current.id === run.id) writeRun(null);
            void pollStatus();
          } catch (e: unknown) {
            // 409 is a real answer here — the run went active again, or
            // another tab discarded it first — so show what the server said
            // and re-read, because the refusal means it knows something this
            // tab does not.
            notifications.show({ title: 'Cannot discard', message: (e as Error).message, color: 'red' });
            void pollStatus();
          }
        }} />
      )}

      {/* Discovery Runs Section */}
      {discoveries.length > 0 && (
        <>
          <SectionHeader title={runLabels.runs} count={discoveries.length} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {discoveries.map((d) => (
              <DiscoveryRunCard key={d.id} discovery={d} projectId={id} />
            ))}
          </div>
        </>
      )}

      {/* Empty State */}
      {!discoveries.length && !isRunning && (
        <div style={{
          background: 'var(--db-bg-white)',
          border: '2px dashed var(--db-border-strong)',
          borderRadius: 'var(--db-radius-lg)',
          padding: 48,
          textAlign: 'center',
        }}>
          <IconChartBar size={32} style={{ opacity: 0.3, marginBottom: 8 }} />
          <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--db-text-secondary)', marginBottom: 4 }}>
            {runLabels.none}
          </div>
          <div style={{ fontSize: 13, color: 'var(--db-text-tertiary)', marginBottom: 16 }}>
            {!schemaReady
              ? runLabels.waitingHint
              : runLabels.firstHint}
          </div>
          <PrimaryButton onClick={() => handleTrigger()} disabled={triggerDisabled}>
            {!schemaReady ? 'Waiting for schema index...' : runLabels.first}
          </PrimaryButton>
        </div>
      )}
    </Shell>
  );
}

/* ========== Stat Card ========== */

function StatCard({ label, value, subtitle, valueColor }: {
  label: string; value: number | string; subtitle?: string; valueColor?: string;
}) {
  return (
    <div style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      padding: 16,
    }}>
      <div style={{
        fontSize: 11, fontWeight: 500, textTransform: 'uppercase',
        letterSpacing: '0.5px', color: 'var(--db-text-tertiary)', marginBottom: 4,
      }}>{label}</div>
      <div style={{
        fontSize: 22, fontWeight: 500, fontVariantNumeric: 'tabular-nums',
        color: valueColor || 'var(--db-text-primary)', lineHeight: 1.3,
      }}>{typeof value === 'number' ? value.toLocaleString() : value}</div>
      {subtitle && (
        <div style={{ fontSize: 12, color: 'var(--db-text-tertiary)', marginTop: 2 }}>{subtitle}</div>
      )}
    </div>
  );
}

/* ========== Section Header ========== */

function SectionHeader({ title, count }: { title: string; count?: number }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      marginBottom: 12, marginTop: 8,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 15, fontWeight: 500, color: 'var(--db-text-primary)' }}>{title}</span>
        {count !== undefined && (
          <span style={{ fontSize: 13, color: 'var(--db-text-tertiary)' }}>{count}</span>
        )}
      </div>
    </div>
  );
}

// isActNow is the top priority tier, with a legacy `critical` severity still
// counted.
//
// The two vocabularies have to meet here, because this page spans a project's
// whole history: `critical` was the top severity word before severity was
// derived and is the top priority tier now, so a count that read only one of
// them would be silently wrong on half the runs.
//
// Mirrors the community page this file overlays. The overlay replaces that
// file wholesale in the image build, so a change there that is not made here
// is a change the built dashboard does not have.
function isActNow(insight: Insight): boolean {
  if (insight.evidence_scoring?.priority_tier) {
    return insight.evidence_scoring.priority_tier === 'critical';
  }
  return insight.severity === 'critical' || insight.severity === 'high';
}

/* ========== Discovery Run Card ========== */

function DiscoveryRunCard({ discovery: d, projectId }: { discovery: DiscoveryResult; projectId: string }) {
  const insights = d.insights || [];
  const criticalCount = insights.filter(isActNow).length;
  // The investigate TIER, not severity `high`. A confirmed high-severity
  // finding is in the critical tier, so counting the severity word here put
  // the same finding in both counters.
  const highCount = insights.filter(
    i => i.evidence_scoring?.priority_tier === 'investigate',
  ).length;
  const topInsights = insights.slice(0, 3);

  return (
    <Link href={`/projects/${projectId}/discoveries/${d.id}`} style={{ textDecoration: 'none', color: 'inherit' }}>
      <div style={{
        background: 'var(--db-bg-white)',
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        padding: '16px 20px',
        cursor: 'pointer',
        transition: 'border-color 120ms ease, box-shadow 120ms ease',
      }}
      onMouseEnter={e => {
        e.currentTarget.style.borderColor = 'var(--db-border-strong)';
        e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.04)';
      }}
      onMouseLeave={e => {
        e.currentTarget.style.borderColor = 'var(--db-border-default)';
        e.currentTarget.style.boxShadow = 'none';
      }}
      >
        {/* Row 1: Date + badges */}
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500 }}>
              {new Date(d.discovery_date).toLocaleDateString('en-US', {
                month: 'long', day: 'numeric', year: 'numeric',
              })} · {new Date(d.discovery_date).toLocaleTimeString('en-US', {
                hour: 'numeric', minute: '2-digit',
              })}
            </div>
            <div style={{ display: 'flex', gap: 4, marginTop: 4, alignItems: 'center', flexWrap: 'wrap' }}>
              <StatusBadge status={d.run_type === 'failed' ? 'Failed' : d.run_type === 'partial' ? 'Partial' : 'Complete'} />
              {d.areas_requested?.map(a => <AreaBadge key={a} area={a} />)}
              <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>
                {d.total_steps} queries · {d.duration || '—'}
              </span>
            </div>
          </div>
        </div>

        {/* Row 2: Stats */}
        <div style={{ display: 'flex', gap: 24, fontSize: 12, color: 'var(--db-text-secondary)' }}>
          <StatDot color="var(--db-blue-text)" text={`${d.summary?.total_insights || 0} insights`} />
          {criticalCount > 0 && <StatDot color="var(--db-red-text)" text={`${criticalCount} to act on now`} />}
          {highCount > 0 && <StatDot color="var(--db-severity-high-text)" text={`${highCount} to investigate`} />}
          <StatDot color="var(--db-purple-text)" text={`${d.summary?.total_recommendations || 0} recommendations`} />
        </div>

        {/* Row 3: Preview */}
        {topInsights.length > 0 && (
          <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--db-border-default)' }}>
            {topInsights.map((insight, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0', fontSize: 12, color: 'var(--db-text-secondary)' }}>
                <SeverityDot severity={insight.severity} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{insight.name}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Link>
  );
}

/* ========== Live Run Panel ========== */

function LiveRunPanel({ run, onPause, onCancel, onDismiss, onResume, onDiscard }: { run: DiscoveryRunStatus; onPause: () => void; onCancel: () => void; onDismiss: () => void; onResume: () => void; onDiscard: () => void }) {
  // Per-step rows are no longer embedded in the run doc — they live in
  // discovery_run_steps and are streamed via api.listRunSteps with an
  // opaque ObjectID cursor (the last `id` we have). We poll while the
  // run is live and stop after it terminates. Polling is self-scheduling
  // (await-then-schedule) rather than setInterval, so a slow network
  // can never overlap two `since`-equal requests and produce duplicate
  // rows.
  const [steps, setSteps] = useState<RunStep[]>([]);
  const lastIDRef = useRef<string>('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUp = useRef(false);
  const prevStepCount = useRef(0);

  // The parent renders <LiveRunPanel key={`${run.id}:${run.attempt}`}> so a
  // new run — and a new ATTEMPT of the same run — remounts this component
  // with fresh `steps` / `lastIDRef` state automatically. No in-component
  // reset effect needed (which the react-hooks/set-state-in-effect lint rule
  // rightly flags as a cascading-render anti-pattern).
  //
  // The attempt has to be in that key. A resume re-enters the SAME run id,
  // so keying on the id alone kept this component mounted across it: the
  // rendered rows and the `since` cursor both survived. The feed is scoped
  // to the run's current attempt server-side, and the resume re-emits the
  // replayed prefix under the new attempt — appended to rows this component
  // was still showing from the old one, the operator would see the prefix
  // twice. Remounting rebuilds the list from the head of the new attempt's
  // stream, which is exactly one copy.

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    // `paused` counts as settled here even though it is not terminal: there is
    // no agent behind a paused run, so there are no new rows to poll for. The
    // parent re-arms the status poll when a resume flips it back to running.
    const isTerminal = (s: string) =>
      s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'paused';
    const tick = async () => {
      try {
        const next = await api.listRunSteps(run.id, lastIDRef.current || undefined);
        if (cancelled) return;
        if (next.length) {
          lastIDRef.current = next[next.length - 1].id;
          setSteps(prev => prev.concat(next));
        }
      } catch {
        // Network blips are tolerable — the next tick will retry.
      }
      if (cancelled) return;
      // Self-scheduling: only arm the next poll AFTER this one
      // resolves, so we never have two listRunSteps calls in flight
      // sharing the same cursor.
      if (!isTerminal(run.status)) {
        timer = window.setTimeout(tick, 1500);
      }
    };
    tick();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [run.id, run.status]);

  useEffect(() => {
    if (steps.length > prevStepCount.current && !userScrolledUp.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
    prevStepCount.current = steps.length;
  }, [steps.length]);

  const isDone = run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
  // Paused is its own state, and deliberately not folded into isDone: the run
  // is not finished, so it gets no Dismiss and no Discard — only Resume and
  // Cancel, the two things that can actually end it.
  const isPaused = run.status === 'paused';
  // Draining: the operator has asked, and the agent stops at its next
  // checkpointed seam. Gated on the run still being live, because a request
  // can outlive the run — one stamped a second before the agent's terminal
  // write stays on a `completed` document, and "Pausing…" on a finished run
  // would be a lie.
  const pauseRequested = !isDone && !isPaused && !!run.pause_requested_at;
  // A request past its deadline has LAPSED: the agent ignores it, so the UI
  // must stop claiming the run is pausing and say what happened instead.
  // Without a deadline the deployment disabled the lapse, so the request
  // stands indefinitely.
  //
  // Held as state and armed by a timer rather than compared against the clock
  // during render, for two reasons. Reading Date.now() in a render body is
  // impure (react-hooks/purity), and the honest behaviour needs a timer
  // anyway: a lapsed request has to become visible WHEN it lapses, and the
  // status poll cannot be relied on to notice — a wedged agent, which is the
  // case the deadline exists for, stops writing to the run entirely.
  //
  // The state stores the deadline it lapsed against, so a fresh request with
  // a new deadline resets it by comparison instead of needing a setState in
  // an effect body.
  const [lapsedDeadline, setLapsedDeadline] = useState<string | null>(null);
  useEffect(() => {
    const deadline = run.pause_deadline_at;
    if (!run.pause_requested_at || !deadline) return;
    const ms = new Date(deadline).getTime() - Date.now();
    // Max(0) so a deadline that is already past arms on the next tick rather
    // than never — the setState stays in the timer callback either way.
    const t = setTimeout(() => setLapsedDeadline(deadline), Math.max(0, ms));
    return () => clearTimeout(t);
  }, [run.pause_requested_at, run.pause_deadline_at]);
  const pauseLapsed = pauseRequested && !!run.pause_deadline_at
    && lapsedDeadline === run.pause_deadline_at;
  const pausing = pauseRequested && !pauseLapsed;
  const phaseLabel: Record<string, string> = {
    init: 'Initializing', schema_discovery: 'schema_discovery',
    exploration: 'exploration', analysis: 'analysis',
    validation: 'validation', recommendations: 'recommendations',
    saving: 'saving', complete: 'complete',
  };

  // Elapsed time has three cases once a run can be resumed, and the naive
  // answer is wrong for two of them.
  //
  // `active_ms` is cumulative ACTIVE compute, booked by each attempt at its
  // terminal write. So for a run that has FINISHED it is the whole answer, and
  // using wall-clock instead would count the hours a failed run sat waiting to
  // be noticed as work.
  //
  // But for an attempt still RUNNING, its own time is not in there yet — so
  // `active_ms` alone would freeze the label at the previous attempts' total
  // while the run visibly progresses. For those, add the time since this
  // attempt started: prior attempts plus this one, excluding the downtime
  // between them.
  const elapsed = (() => {
    const priorActive = run.active_ms && run.active_ms > 0 ? Math.round(run.active_ms / 1000) : 0;
    // `paused` belongs with the terminal statuses for this calculation, and
    // leaving it out is a visible bug rather than a nicety: a paused attempt
    // books its compute into active_ms on the way out, so the
    // since(last_resumed_at) branch below would add that same stretch a
    // second time and the panel would keep counting up for a run that has
    // stopped.
    const isTerminal = run.status === 'completed' || run.status === 'failed'
      || run.status === 'cancelled' || run.status === 'paused';
    const since = (from: string) =>
      Math.max(0, Math.round((new Date(run.updated_at || from).getTime() - new Date(from).getTime()) / 1000));

    // A finished run that booked its time: active_ms is the whole answer.
    //
    // It undercounts one case, deliberately: a resumed attempt that was hard
    // killed before its terminal write books nothing, so a run whose EARLIER
    // attempt did book shows only that earlier time. Adding the wall-clock
    // since last_resumed_at here would fix it — and would double-count every
    // resumed attempt that finished normally, because active_ms already
    // includes those. Nothing on the document distinguishes the two without
    // inferring it from the lifecycle log, which is a coupling the display
    // layer should not carry for a bounded, one-attempt discrepancy.
    if (isTerminal && priorActive > 0) return priorActive;

    // Anything else about a resumed run measures from THIS attempt, never
    // from started_at. That holds for a live attempt (whose own time is not
    // booked yet) and for one that reached a terminal state without booking
    // any — an OOM, a pod eviction, a startup failure right after the
    // resume. Falling back to started_at there would report all the downtime
    // before the resume as work.
    if (run.last_resumed_at) return priorActive + since(run.last_resumed_at);

    if (priorActive > 0) return priorActive;
    return run.started_at ? since(run.started_at) : 0;
  })();

  // Resume is offered for a FAILED or PAUSED run that actually has a
  // checkpoint to resume from. A cancelled run is a deliberate hard kill and
  // stays terminal; a completed one has nothing left; a failed run that died
  // before its first checkpoint can only be started over.
  //
  // A paused run always has a checkpoint — the agent refuses to pause before
  // one lands, precisely so `paused` is never a dead end — but the same
  // condition is applied to it anyway, because its checkpoints can still
  // EXPIRE while it sits paused, and the server then refuses the resume. The
  // marker is what the server clears when it does.
  const canResume = (run.status === 'failed' || isPaused) && (run.last_checkpoint_step ?? 0) > 0;

  // ...but naming the step is only honest while the run is still IN
  // exploration, which is a different question from whether it can resume.
  //
  // last_checkpoint_step is an EXPLORATION-step counter — its writers are the
  // per-step marker, the pause that stamps its own, completion (zero) and
  // discard — and nothing in the analysis or recommendation phases advances
  // it. Those phases checkpoint into their own collections. So a run that
  // stopped later was offered "Resume from step 43" for a step the resume
  // skips outright: it restores the exploration summary, the completed areas
  // and the recommendation checkpoint, and re-enters where it stopped.
  //
  // That is not cosmetic. It misinforms the one decision this panel exists to
  // support — an operator reading "from step 43" on a run that has already
  // generated its recommendations may conclude a resume re-runs 43 steps and
  // cancel a run that was minutes from finishing.
  //
  // An allow-list of the EARLY phases rather than a list of late ones, so a
  // phase this build has never heard of falls through to the plain label. The
  // fail-safe direction is to claim nothing: a missing number costs an
  // operator nothing, a wrong one costs them the run. `''` is in the list
  // because that is what a run that has not stamped a phase yet actually
  // sends — the same entry the API's own pausable-phase set carries.
  //
  // No `?? ''` guard: `phase` is a required string on DiscoveryRunStatus, so
  // the fallback was a branch no test could reach. Were one ever absent at
  // runtime, `includes(undefined)` is false and the label goes plain, which
  // is the direction this already fails in.
  //
  // Kept byte-identical to the community copy this file replaces, so the
  // composed dashboard suite exercises the same logic it tests upstream.
  const resumeKnowsItsStep = ['', 'init', 'schema_discovery', 'exploration'].includes(run.phase);

  // Pause is offered while the run is live and no request is already pending.
  // Hidden once a request is in flight — the panel says "Pausing…" instead, so
  // a second click cannot look like it will make it stop any sooner. Offered
  // again if the request lapses, which is the only thing that makes the
  // deadline actionable rather than informational.
  const canPause = !isDone && !isPaused && !pausing;

  // Discard is offered for a terminal run that produced nothing. A completed
  // run is excluded because its discovery is the project's history — the
  // server refuses that too, and offering a button that 409s is worse than
  // offering none.
  //
  // Red and modal-confirmed, which is this dashboard's destructive tier
  // (Delete project, Delete list, Remove column). The ghost tier its
  // neighbours use is for the reversible actions, and Dismiss — sitting right
  // beside it, looking identical — is a per-tab no-op, which is exactly the
  // confusion colour is there to prevent. Weight matched to consequence: a
  // plain Cancel/Discard confirm, not Delete project's type-the-name, because
  // discard destroys resumability rather than data.
  // !run.discovery_id, not just "not completed": the agent stamps a
  // discovery on a run that saved a partial result before failing, and
  // discarding that would orphan it. The server refuses it either way; this
  // keeps the button from offering a guaranteed 409.
  // !run.discarded_at as well: after another tab discards this run, the
  // resume-refusal path refreshes through getRun and gets the archived
  // document back — still `failed`, still without a discovery — so without
  // this the button reappears offering a guaranteed 409.
  const canDiscard = isDone && !run.discovery_id && !run.discarded_at
    && (run.status === 'failed' || run.status === 'cancelled');
  const [discardOpen, { open: openDiscard, close: closeDiscard }] = useDisclosure(false);
  const [cancelOpen, { open: openCancel, close: closeCancel }] = useDisclosure(false);

  return (
    <>
    <div style={{
      background: 'var(--db-bg-white)',
      border: '1px solid var(--db-border-default)',
      borderRadius: 'var(--db-radius-lg)',
      overflow: 'hidden',
      marginBottom: 20,
    }}>
      {/* Header */}
      <div style={{ padding: '16px 20px 0' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!isDone && !isPaused && (
              <span style={{
                width: 8, height: 8, borderRadius: '50%',
                // Amber while draining: the run is still working, but on its
                // way to a stop the operator asked for.
                background: pausing ? 'var(--db-amber-text)' : 'var(--db-green-text)',
                animation: 'pulse-dot 1.5s ease-in-out infinite',
              }} />
            )}
            {isDone && run.status === 'completed' && <IconCheck size={16} color="var(--db-green-text)" />}
            {isDone && run.status === 'failed' && <IconX size={16} color="var(--db-red-text)" />}
            {isDone && run.status === 'cancelled' && <IconAlertTriangle size={16} color="var(--db-amber-text)" />}
            {isPaused && <IconPlayerPause size={16} color="var(--db-amber-text)" />}
            <span style={{ fontSize: 14, fontWeight: 500 }}>
              {isDone
                ? (run.status === 'completed' ? runLabels.complete : run.status === 'failed' ? runLabels.failed : runLabels.cancelled)
                : isPaused ? runLabels.paused
                : pausing ? 'Pausing — finishing the current step'
                : pauseLapsed ? 'Pause request timed out — the run is still going'
                : runLabels.running}
            </span>
            <span style={{
              fontSize: 11, fontWeight: 500, padding: '2px 8px',
              borderRadius: 'var(--db-radius)',
              background: isDone
                ? (run.status === 'completed' ? 'var(--db-green-bg)' : 'var(--db-red-bg)')
                : 'var(--db-green-bg)',
              color: isDone
                ? (run.status === 'completed' ? 'var(--db-green-text)' : 'var(--db-red-text)')
                : 'var(--db-green-text)',
            }}>
              {phaseLabel[run.phase] || run.phase}
            </span>
            {/* Errored run: collapse the raw error to a compact warning icon
                next to the status. Clicking it expands the full text; the icon
                itself stays put and survives refresh (it is derived from
                run.error, which the backend keeps on the run). */}
            <RunErrorIndicator errors={run.error} label={runLabels.runError} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>{run.progress}%</span>
            {canPause && <GhostButton onClick={onPause} small>Pause</GhostButton>}
            {canResume && (
              <GhostButton onClick={onResume} small>
                {resumeKnowsItsStep ? `Resume from step ${run.last_checkpoint_step}` : 'Resume'}
              </GhostButton>
            )}
            {/* Cancel is red and modal-confirmed, which is the whole point of
                putting it next to Pause: the two now look as different as they
                are. Pause keeps the run's checkpoints and can be undone by
                resuming; cancel deletes them and cannot be undone at all.
                Before Pause existed, Cancel was the only stop and a ghost
                button was fair; beside a reversible neighbour it is not. */}
            {(!isDone || isPaused) && (
              <GhostButton small danger onClick={openCancel}>Cancel</GhostButton>
            )}
            {/* Dismiss is a per-tab hide of a finished run — a local no-op, not
                a server call — so it keeps the ghost tier and gets no dialog. */}
            {isDone && <GhostButton onClick={onDismiss} small>Dismiss</GhostButton>}
            {canDiscard && (
              <GhostButton small danger onClick={openDiscard}>Discard</GhostButton>
            )}
          </div>
        </div>

        {/* Progress bar */}
        <div style={{
          height: 3, background: 'var(--db-bg-muted)', borderRadius: 2,
          marginTop: 10, overflow: 'hidden',
        }}>
          <div style={{
            height: '100%', borderRadius: 2,
            width: `${run.progress}%`,
            background: isDone
              ? (run.status === 'completed' ? 'var(--db-green-text)' : 'var(--db-red-text)')
              : 'var(--db-green-text)',
            transition: 'width 0.5s ease',
          }} />
        </div>

        {/* Stats row */}
        <div style={{
          display: 'flex', gap: 20, fontSize: 12, color: 'var(--db-text-secondary)',
          padding: '10px 0 14px', flexWrap: 'wrap',
        }}>
          <span>{run.total_queries} queries</span>
          <span>{run.insights_found} insights</span>
          <span>{formatElapsed(elapsed)}</span>
          {(run.attempt ?? 0) > 1 && <span>attempt {run.attempt}</span>}
          <span style={{ color: 'var(--db-text-tertiary)' }}>
            Started: {new Date(run.started_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
          </span>
          {run.updated_at && (
            <span style={{ color: 'var(--db-text-tertiary)' }}>
              Updated: {new Date(run.updated_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
          {isDone && run.completed_at && (
            <span style={{ color: 'var(--db-text-tertiary)' }}>
              Completed: {new Date(run.completed_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
        </div>
      </div>

      {/* Step list */}
      {steps.length > 0 && (
        <div style={{ borderTop: '1px solid var(--db-border-default)' }}>
          <ScrollArea h={400} type="auto" viewportRef={(el) => { scrollRef.current = el; }}
            onScrollPositionChange={() => {
              const el = scrollRef.current;
              if (!el) return;
              userScrolledUp.current = el.scrollHeight - el.scrollTop - el.clientHeight > 40;
            }}>
            {steps.map((step, idx) => (
              <StepRow key={idx} step={step} index={idx + 1} isLast={idx === steps.length - 1}
                // !isPaused as well as !isDone: a paused run is deliberately
                // not folded into isDone (it still gets Resume, so the panel
                // has to stay), and without this the last step keeps its
                // spinner and its "Querying data warehouse…" caption for as
                // long as the run sits paused — telling the operator the step
                // is running when the agent has exited.
                isActive={!isDone && !isPaused && idx === steps.length - 1} />
            ))}
          </ScrollArea>
        </div>
      )}

      {/* Debug log tail — rendered only when the per-project preference is
          on (set under Project Settings → Advanced). The high-level step
          list above only advances when the agent finishes a macro step,
          which can be minutes apart during schema discovery; this panel
          tails every LLM call and SQL execution in near-real time. */}
      {/* isDone || isPaused, not isDone: the tail polls every two seconds
          while a run is live, and a paused run has no agent writing anything.
          The panel cannot be dismissed either, so a tab left open on a paused
          run would query the API and Mongo indefinitely for rows that cannot
          arrive. The button state deliberately stays separate — a paused run
          is not "done" for anything the operator can press. */}
      <DebugLogsPanel projectId={run.project_id} runId={run.id} isDone={isDone || isPaused} />
    </div>

    {/* Says what discard actually costs, which a button label cannot. The
        distinction that matters to the operator is that the run's history
        survives — people hesitate over Discard because they read it as
        Delete. */}
    <Modal
      opened={discardOpen}
      onClose={closeDiscard}
      title={<Text fw={600} c="red">Discard this run?</Text>}
      centered
    >
      <Stack gap="sm">
        <Text size="sm">
          This run will stop representing the project and can no longer be resumed
          {canResume && resumeKnowsItsStep ? ` from step ${run.last_checkpoint_step}` : ''}. Its status, error and
          step history stay readable.
        </Text>
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={closeDiscard}>Cancel</Button>
          <Button color="red" onClick={() => { closeDiscard(); onDiscard(); }}>Discard</Button>
        </Group>
      </Stack>
    </Modal>

    {/* Says what cancel costs, which matters far more now that Pause sits
        beside it. The two are one click apart and read almost the same, and
        only one of them throws away the exploration the run has already paid
        for — so the dialog leads with the checkpoints rather than with the
        run. */}
    <Modal
      opened={cancelOpen}
      onClose={closeCancel}
      title={<Text fw={600} c="red">Stop this run and discard its progress?</Text>}
      centered
    >
      <Stack gap="sm">
        <Text size="sm">
          Cancelling stops the agent immediately and deletes this run&apos;s exploration
          checkpoints, so it cannot be resumed. The warehouse queries and model calls it
          has already paid for are lost.
        </Text>
        {!isPaused && (
          <Text size="sm">
            To stop it and keep that work, use <b>Pause</b> instead — the run finishes its
            current step and can be resumed later.
          </Text>
        )}
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={closeCancel}>Keep running</Button>
          <Button color="red" onClick={() => { closeCancel(); onCancel(); }}>Cancel run</Button>
        </Group>
      </Stack>
    </Modal>
    </>
  );
}

/* ========== Debug Logs Panel ========== */

// localStorage key for the per-project "show debug logs" preference. The
// toggle UI lives in Project Settings → Advanced; this panel just reads
// the value. Keyed by project ID so different projects can keep different
// defaults (e.g. the one you're debugging has it on, production is off).
export const debugLogsVisibleKey = (projectId: string) => `db:showDebugLogs:${projectId}`;

function DebugLogsPanel({ projectId, runId, isDone }: { projectId: string; runId: string; isDone: boolean }) {
  // Read the preference fresh on mount. If it flips while the panel is
  // open (user toggled it in another tab), the `storage` event below
  // picks it up.
  const [visible, setVisible] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(debugLogsVisibleKey(projectId)) === '1';
  });
  const [entries, setEntries] = useState<DebugLogEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Polling uses the newest rendered `created_at` as the `since` cursor
  // on each request. We read it through a ref instead of including
  // `entries` in the effect deps — otherwise every successful poll
  // updates `entries`, which would re-run the effect, tear down the old
  // interval, and fire a fresh immediate poll, doubling the effective
  // rate.
  const sinceRef = useRef<string | undefined>(undefined);
  // Cap retained entries to keep the DOM small on long runs.
  const MAX_ENTRIES = 500;

  // Re-read the preference when the Settings tab (in a different browser
  // tab, or same tab after navigation) updates it. `storage` fires on
  // OTHER tabs; within the same tab we poll the key on focus.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === debugLogsVisibleKey(projectId)) {
        setVisible(e.newValue === '1');
        if (e.newValue !== '1') { setEntries([]); setError(null); sinceRef.current = undefined; }
      }
    };
    const onFocus = () => {
      const next = window.localStorage.getItem(debugLogsVisibleKey(projectId)) === '1';
      setVisible((prev) => {
        if (prev !== next) {
          if (!next) { setEntries([]); setError(null); sinceRef.current = undefined; }
        }
        return next;
      });
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocus);
    };
  }, [projectId]);

  useEffect(() => {
    if (!visible) {
      sinceRef.current = undefined;
      return;
    }
    let cancelled = false;

    const poll = async () => {
      // The server filters with $gt on created_at, so passing the newest
      // timestamp we already rendered gives us only what's new since the
      // last tick — safe to repeat as often as we like.
      try {
        const next = await api.getDebugLogs(runId, sinceRef.current, 200);
        if (cancelled) return;
        if (next && next.length > 0) {
          sinceRef.current = next[next.length - 1].created_at;
          setEntries((prev) => {
            const merged = [...prev, ...next];
            return merged.length > MAX_ENTRIES ? merged.slice(merged.length - MAX_ENTRIES) : merged;
          });
        }
        setError(null);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    };

    poll();
    // Stop polling once the run is terminal — no new events will arrive,
    // and a live run panel is typically dismissed soon after. Still allow
    // one final fetch above to pick up any trailing entries.
    if (isDone) return () => { cancelled = true; };

    const timer = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [visible, runId, isDone]);

  // Auto-scroll to latest unless the user scrolled up.
  const userScrolledUp = useRef(false);
  useEffect(() => {
    if (!visible) return;
    const el = scrollRef.current;
    if (el && !userScrolledUp.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries, visible]);

  if (!visible) return null;

  return (
    <div style={{ borderTop: '1px solid var(--db-border-default)', padding: '10px 20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--db-text-secondary)' }}>
          Debug logs
          <span style={{ color: 'var(--db-text-tertiary)', fontWeight: 400, marginLeft: 6 }}>
            (LLM calls + SQL executions, refreshes every 2s)
          </span>
        </span>
        <Link href={`/projects/${projectId}/settings#advanced`}
          style={{ fontSize: 11, color: 'var(--db-text-tertiary)', textDecoration: 'none' }}>
          Hide in settings
        </Link>
      </div>
      {error && (
        <div style={{ fontSize: 12, color: 'var(--db-red-text)', marginBottom: 6 }}>
          Failed to load debug logs: {error}
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          userScrolledUp.current = el.scrollHeight - el.scrollTop - el.clientHeight > 40;
        }}
        style={{
          maxHeight: 480,
          overflowY: 'auto',
          background: 'var(--db-bg-muted)',
          border: '1px solid var(--db-border-default)',
          borderRadius: 'var(--db-radius)',
          fontFamily: 'var(--db-font-mono, ui-monospace, SFMono-Regular, monospace)',
          fontSize: 11,
          lineHeight: 1.5,
        }}
      >
        {entries.length === 0 ? (
          <div style={{ padding: '10px 12px', color: 'var(--db-text-tertiary)' }}>
            {isDone ? 'No debug entries recorded for this run.' : 'Waiting for first event...'}
          </div>
        ) : (
          entries.map((d) => <DebugLogRow key={d.id} entry={d} />)
        )}
      </div>
    </div>
  );
}

function DebugLogRow({ entry }: { entry: DebugLogEntry }) {
  const [expanded, setExpanded] = useState(false);

  const ts = new Date(entry.created_at).toLocaleTimeString('en-US', {
    hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const err = entry.query_error || entry.error_message;
  const ok = entry.success && !err;
  const statusColor = ok ? 'var(--db-green-text)' : 'var(--db-red-text)';

  // Headline summary — one line, no wrap. Expanding reveals full text.
  const summary = (() => {
    if (err) return err;
    if (entry.operation === 'execute_query') {
      return entry.query_purpose || shortSQL(entry.sql_query) || '(query)';
    }
    if (entry.operation === 'create_message') {
      const tokens = entry.llm_input_tokens || entry.llm_output_tokens
        ? `${entry.llm_input_tokens || 0}→${entry.llm_output_tokens || 0} tok`
        : '';
      const preview = firstLine(entry.llm_response);
      const model = entry.llm_model ? shortModel(entry.llm_model) : '';
      return [model, tokens, preview].filter(Boolean).join(' · ');
    }
    return `${entry.component || ''}${entry.phase ? ' / ' + entry.phase : ''}`;
  })();

  const hasDetails =
    (entry.llm_response && entry.llm_response.length > 0)
    || (entry.sql_query && entry.sql_query.length > 0)
    || (entry.sql_query_fixed && entry.sql_query_fixed.length > 0)
    || (err && err.length > 200);

  return (
    <div style={{ borderBottom: '1px solid var(--db-border-default)' }}>
      <div
        onClick={() => hasDetails && setExpanded((x) => !x)}
        style={{
          padding: '3px 12px',
          display: 'grid',
          gridTemplateColumns: 'auto 10px 14px auto auto 1fr auto',
          gap: 8,
          alignItems: 'baseline',
          cursor: hasDetails ? 'pointer' : 'default',
        }}
      >
        <span style={{ color: 'var(--db-text-tertiary)' }}>{ts}</span>
        <span style={{ color: 'var(--db-text-tertiary)', fontSize: 9 }}>
          {hasDetails ? (expanded ? '▾' : '▸') : ''}
        </span>
        <span style={{ color: statusColor }}>{ok ? '✓' : '✗'}</span>
        <span style={{ color: 'var(--db-text-secondary)', fontWeight: 500 }}>{entry.operation}</span>
        {entry.duration_ms !== undefined && entry.duration_ms > 0 ? (
          <span style={{ color: 'var(--db-text-tertiary)' }}>{entry.duration_ms}ms</span>
        ) : <span />}
        <span style={{
          color: err ? 'var(--db-red-text)' : 'var(--db-text-primary)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {summary}
        </span>
        {entry.row_count && entry.row_count > 0 ? (
          <span style={{ color: 'var(--db-text-tertiary)' }}>{entry.row_count} rows</span>
        ) : <span />}
      </div>
      {expanded && (
        <div style={{
          padding: '4px 12px 10px 34px',
          color: 'var(--db-text-secondary)',
          fontSize: 11,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}>
          {entry.sql_query && (
            <details open style={{ marginBottom: 6 }}>
              <summary style={{ cursor: 'pointer', color: 'var(--db-text-tertiary)', fontSize: 10, marginBottom: 2 }}>
                {entry.sql_query_fixed ? 'Query — original (rewritten on retry)' : 'Query'}
              </summary>
              <div style={{ background: 'var(--db-bg-white)', padding: 6, borderRadius: 3, border: '1px solid var(--db-border-default)' }}>
                {entry.sql_query}
              </div>
            </details>
          )}
          {entry.sql_query_fixed && (
            <details open style={{ marginBottom: 6 }}>
              <summary style={{ cursor: 'pointer', color: 'var(--db-text-tertiary)', fontSize: 10, marginBottom: 2 }}>
                SQL — executed (after fix{entry.fix_attempts ? `, ${entry.fix_attempts} attempt${entry.fix_attempts === 1 ? '' : 's'}` : ''})
              </summary>
              <div style={{ background: 'var(--db-bg-white)', padding: 6, borderRadius: 3, border: '1px solid var(--db-border-default)' }}>
                {entry.sql_query_fixed}
              </div>
            </details>
          )}
          {entry.llm_response && (
            <details open>
              <summary style={{ cursor: 'pointer', color: 'var(--db-text-tertiary)', fontSize: 10, marginBottom: 2 }}>
                LLM response{entry.llm_model ? ` · ${entry.llm_model}` : ''}
              </summary>
              <div style={{ background: 'var(--db-bg-white)', padding: 6, borderRadius: 3, border: '1px solid var(--db-border-default)' }}>
                {entry.llm_response}
              </div>
            </details>
          )}
          {err && err.length > 200 && (
            <details open>
              <summary style={{ cursor: 'pointer', color: 'var(--db-red-text)', fontSize: 10, marginBottom: 2 }}>Error</summary>
              <div style={{ background: 'var(--db-red-bg)', padding: 6, borderRadius: 3, color: 'var(--db-red-text)' }}>
                {err}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

// firstLine returns the first non-empty line of a string, trimmed and
// length-capped so it fits in a single row. We show it next to create_message
// entries so users can see what the LLM said without expanding every row.
function firstLine(s?: string): string {
  if (!s) return '';
  const line = s.split('\n').map(l => l.trim()).find(Boolean) || '';
  return line.length > 200 ? line.slice(0, 200) + '…' : line;
}

// shortSQL compresses whitespace to fit the SQL into one row when a purpose
// field isn't available. Full SQL is still shown when the row is expanded.
function shortSQL(s?: string): string {
  if (!s) return '';
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}

// shortModel strips the provider-specific version prefix so model IDs like
// `global.anthropic.claude-opus-4-6-v1` render as just `claude-opus-4-6`.
function shortModel(m: string): string {
  const parts = m.split(/[.\/]/);
  return parts[parts.length - 1].replace(/-v\d+$/, '');
}

/* ========== Step Row ========== */

function StepRow({ step, index, isLast, isActive }: {
  step: RunStep; index: number; isLast: boolean; isActive: boolean;
}) {
  const [opened, { toggle }] = useDisclosure(false);
  const isDone = !isActive;
  const hasDetails = isDone && (step.query || (step.llm_thinking && step.llm_thinking.length > 40));

  const stepTypeIcon = () => {
    if (step.type === 'insight') return <IconStack2 size={16} color="var(--db-green-text)" />;
    if (step.type === 'analysis') return <IconChartBar size={16} color="var(--db-blue-text)" />;
    if (step.type === 'recommendation') return <IconBulb size={16} color="var(--db-amber-text)" />;
    if (step.type === 'validation') return <IconShieldCheck size={16} color="var(--db-blue-text)" />;
    return <IconDatabase size={16} color="var(--db-blue-text)" />;
  };

  // Number circle colors
  const circleStyle = isActive
    ? { background: 'var(--db-blue-bg)', color: 'var(--db-blue-text)' }
    : isDone
      ? { background: 'var(--db-green-bg)', color: 'var(--db-green-text)' }
      : { background: 'var(--db-bg-muted)', color: 'var(--db-text-tertiary)' };

  const thinking = step.llm_thinking || '';
  const stepText = step.type === 'insight'
    ? (step.insight_name || step.message)
    : (thinking.length > 120 ? thinking.slice(0, 120) + '...' : thinking || step.message);

  return (
    <div style={{ borderBottom: isLast ? 'none' : '1px solid var(--db-border-default)' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '10px 20px', minHeight: 42,
        cursor: hasDetails ? 'pointer' : 'default',
        transition: 'background 120ms ease',
      }}
      onClick={hasDetails ? toggle : undefined}
      onMouseEnter={e => { if (hasDetails) e.currentTarget.style.background = 'var(--db-bg-muted)'; }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
      >
        {/* Expand arrow */}
        {hasDetails ? (
          <span style={{
            fontSize: 10, color: 'var(--db-text-tertiary)', width: 16, textAlign: 'center',
            transform: opened ? 'rotate(90deg)' : 'none', transition: 'transform 150ms',
            display: 'inline-block',
          }}>▶</span>
        ) : (
          <span style={{ width: 16 }} />
        )}

        {/* Number circle */}
        <span style={{
          width: 20, height: 20, borderRadius: '50%',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 11, fontWeight: 600, flexShrink: 0,
          ...circleStyle,
        }}>{index}</span>

        {/* Type icon */}
        <span style={{ flexShrink: 0, display: 'flex' }}>{stepTypeIcon()}</span>

        {/* Step text */}
        <span style={{
          flex: 1, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          color: isActive ? 'var(--db-text-primary)' : 'var(--db-text-secondary)',
          fontWeight: isActive ? 500 : 400,
        }}>
          {stepText}
        </span>

        {/* Right badges */}
        <div style={{ display: 'flex', gap: 4, marginLeft: 'auto', flexShrink: 0, alignItems: 'center' }}>
          {/* Datasource this step ran against (multi-warehouse; hidden for the primary). */}
          <DatasourceBadge warehouseId={step.warehouse_id} />
          {isActive && <ResultBadge type="running">Running…</ResultBadge>}
          {isDone && step.row_count > 0 && <ResultBadge type="rows">{step.row_count} rows</ResultBadge>}
          {isDone && step.query_time_ms > 0 && <ResultBadge type="duration">{(step.query_time_ms / 1000).toFixed(2)}s</ResultBadge>}
          {isDone && ((step.input_tokens ?? 0) > 0 || (step.output_tokens ?? 0) > 0) && (
            <ResultBadge type="duration">
              In {step.input_tokens ?? 0} · Out {step.output_tokens ?? 0}
            </ResultBadge>
          )}
          {isDone && step.type === 'insight' && step.insight_severity && (
            <ResultBadge type="insight">{step.insight_severity}</ResultBadge>
          )}
          {step.error && <ResultBadge type="error">Error</ResultBadge>}
        </div>
      </div>

      {/* Active step indicator */}
      {isActive && (
        <div style={{ padding: '0 20px 14px 66px', display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ display: 'flex', gap: 2 }}>
            {[0, 1, 2].map(i => (
              <span key={i} style={{
                width: 4, height: 4, borderRadius: '50%',
                background: 'var(--db-text-tertiary)',
                animation: `typing 1.2s infinite ${i * 0.2}s`,
              }} />
            ))}
          </span>
          <span style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
            {step.type === 'recommendation' ? 'Generating recommendations…' : 'Querying data warehouse…'}
          </span>
        </div>
      )}

      {/* Expanded detail */}
      {hasDetails && (
        <Collapse in={opened}>
          <div style={{ padding: '0 20px 14px 66px', fontSize: 13, lineHeight: 1.6, color: 'var(--db-text-secondary)' }}>
            {/* Step metadata */}
            <div style={{ display: 'flex', gap: 16, fontSize: 11, color: 'var(--db-text-tertiary)', marginBottom: 6 }}>
              {step.timestamp && (
                <span>At: {new Date(step.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
              )}
              {step.query_time_ms > 0 && <span>Query: {step.query_time_ms}ms</span>}
              {step.row_count > 0 && <span>Rows: {step.row_count}</span>}
              {step.query_fixed && <span style={{ color: 'var(--db-amber-text)' }}>Auto-fixed</span>}
            </div>
            {thinking.length > 40 && (
              <div style={{ fontStyle: 'italic', color: 'var(--db-text-tertiary)', marginBottom: 6 }}>{thinking}</div>
            )}
            {step.query && (
              <div style={{
                background: 'var(--db-bg-muted)', borderRadius: 6, padding: '10px 12px',
                fontFamily: 'SF Mono, Fira Code, monospace', fontSize: 12,
                whiteSpace: 'pre-wrap', wordBreak: 'break-all', marginTop: 6,
                maxHeight: 200, overflow: 'auto',
              }}>
                {step.query}
              </div>
            )}
            {step.query_result && (
              <div style={{ marginTop: 8, fontSize: 12 }}>{step.query_result}</div>
            )}
          </div>
        </Collapse>
      )}
    </div>
  );
}

/* ========== Small UI Components ========== */

function ResultBadge({ type, children }: { type: 'rows' | 'duration' | 'insight' | 'running' | 'error'; children: React.ReactNode }) {
  const styles: Record<string, { bg: string; color: string }> = {
    rows: { bg: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)' },
    duration: { bg: 'var(--db-bg-muted)', color: 'var(--db-text-tertiary)' },
    insight: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
    running: { bg: 'var(--db-blue-bg)', color: 'var(--db-blue-text)' },
    error: { bg: 'var(--db-red-bg)', color: 'var(--db-red-text)' },
  };
  const s = styles[type];
  return (
    <span style={{
      fontSize: 10, fontWeight: 500, padding: '2px 7px', borderRadius: 4,
      background: s.bg, color: s.color, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
    }}>{children}</span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { bg: string; color: string }> = {
    Complete: { bg: 'var(--db-green-bg)', color: 'var(--db-green-text)' },
    Partial: { bg: 'var(--db-amber-bg)', color: 'var(--db-amber-text)' },
    Failed: { bg: 'var(--db-red-bg)', color: 'var(--db-red-text)' },
  };
  const s = map[status] || map.Complete;
  return (
    <span style={{
      fontSize: 11, fontWeight: 500, padding: '1px 7px',
      borderRadius: 'var(--db-radius)', background: s.bg, color: s.color,
    }}>{status}</span>
  );
}

function AreaBadge({ area }: { area: string }) {
  return (
    <span style={{
      fontSize: 11, padding: '1px 7px', borderRadius: 'var(--db-radius)',
      background: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)',
    }}>{area}</span>
  );
}

function StatDot({ color, text }: { color: string; text: string }) {
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0 }} />
      {text}
    </span>
  );
}

function SeverityDot({ severity }: { severity: string }) {
  // `critical` is kept for documents written before severity was derived; the
  // three bands below are what a current run writes.
  const colors: Record<string, string> = {
    critical: 'var(--db-severity-critical-text)',
    high: 'var(--db-severity-high-text)',
    medium: 'var(--db-severity-medium-text)',
    low: 'var(--db-severity-low-text)',
  };
  return (
    <span style={{
      width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
      background: colors[severity] || 'var(--db-text-tertiary)',
    }} />
  );
}

function PrimaryButton({ onClick, children, disabled }: { onClick: () => void; children: React.ReactNode; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      background: 'var(--db-text-primary)', color: '#fff',
      border: 'none', borderRadius: 6, padding: '6px 14px',
      fontSize: 13, fontWeight: 500, cursor: disabled ? 'default' : 'pointer',
      fontFamily: 'inherit', opacity: disabled ? 0.5 : 1,
      transition: 'background 120ms ease',
    }}
    onMouseEnter={e => { if (!disabled) e.currentTarget.style.background = '#333'; }}
    onMouseLeave={e => { e.currentTarget.style.background = 'var(--db-text-primary)'; }}
    >
      {children}
    </button>
  );
}

// danger is the destructive variant: same geometry as its neighbours, so a
// compact toolbar of ghost buttons stays coherent, but carrying the red the
// rest of the dashboard reserves for actions that cannot be undone. The
// tokens are the ones this panel already uses for a failed run.
function GhostButton({ onClick, children, small, danger }: { onClick: () => void; children: React.ReactNode; small?: boolean; danger?: boolean }) {
  return (
    <button onClick={onClick} style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      background: 'transparent', color: danger ? 'var(--db-red-text)' : 'var(--db-text-secondary)',
      border: `1px solid ${danger ? 'var(--db-red-text)' : 'var(--db-border-strong)'}`, borderRadius: 6,
      padding: small ? '4px 10px' : '6px 14px',
      fontSize: small ? 12 : 13, fontWeight: 500, cursor: 'pointer',
      fontFamily: 'inherit', transition: 'all 120ms ease',
    }}
    onMouseEnter={e => {
      e.currentTarget.style.background = danger ? 'var(--db-red-bg)' : 'var(--db-bg-muted)';
      e.currentTarget.style.color = danger ? 'var(--db-red-text)' : 'var(--db-text-primary)';
    }}
    onMouseLeave={e => {
      e.currentTarget.style.background = 'transparent';
      // Back to the variant's own colour, not the neutral one: a danger
      // button that lost its red after the first hover would read as safe.
      e.currentTarget.style.color = danger ? 'var(--db-red-text)' : 'var(--db-text-secondary)';
    }}
    >
      {children}
    </button>
  );
}

/* ========== Helpers ========== */

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s elapsed`;
  const min = Math.floor(seconds / 60);
  const sec = seconds % 60;
  if (min < 60) return `${min}m ${sec}s elapsed`;
  const hr = Math.floor(min / 60);
  const remainMin = min % 60;
  return `${hr}h ${remainMin}m elapsed`;
}

function formatTimeAgo(date: Date): string {
  const diff = Date.now() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
