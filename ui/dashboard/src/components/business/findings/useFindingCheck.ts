'use client';

// Asking for a finding to be checked, and reading the verdict back (#519).
//
// This is the one write the business view keeps beyond the reader's own shelf,
// and the reason it exists is the verdict: a reader deciding what to do needs
// to know whether the number held up, and the alternative was leaving the view
// to find out.
//
// WHERE THE VERDICT LIVES. A manual validation job writes its verdict onto the
// finding embedded in its discovery run (`UpdateInsightValidation`). It also
// carries it into the standalone row the list and detail screens read
// (`persistStandaloneVerdict`) — but best-effort, after the authoritative
// write, and in any case the copy THIS page is holding was read before the
// check ran. So the verdict is read from the discovery, exactly as the full
// view's insight page reads it (`getDiscoveryById`), whenever a check has
// finished. Without that the reader would sit on "this has not been checked"
// and could queue the same job again.
//
// WHAT IT WATCHES. The most recent job for this finding, whoever started it —
// so a check asked for in the full view, or in another tab, shows here as in
// progress rather than as an invitation to start a second one.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type InsightValidation, type Scoring, type ValidationJob } from '@/lib/api';
import { errorMessage } from '@/lib/business/findings-api';
import type { FindingKind } from '@/lib/business/finding';

/**
 * How often a running check is asked about. The full view's validation router
 * polls at the same cadence, and the job writes a heartbeat far more often
 * than that.
 */
const POLL_INTERVAL_MS = 2000;

/** Where a finding's check stands. */
export type CheckPhase =
  /** Still finding out — nothing is offered and nothing is claimed. */
  | 'resolving'
  /** There is a verdict. */
  | 'checked'
  /** Nothing has checked it, and nothing is checking it now. */
  | 'unchecked'
  /** A job is queued or running. */
  | 'running'
  /** The last job stopped without producing a verdict. */
  | 'failed'
  /** The check's status could not be read, so nothing about it is claimed. */
  | 'stalled';

export interface FindingCheck {
  phase: CheckPhase;
  /** The verdict, once there is one — read from the run when a check wrote it. */
  validation: InsightValidation | undefined;
  /**
   * The grade that came back with that verdict.
   *
   * A check RE-SCORES the document it validated: the confidence axis is
   * derived from the verdict that just changed, and the priority tier is the
   * matrix over it (`rescoreTargetInsight`, platform). Severity stays frozen,
   * because a validation run moves neither magnitude nor weight. Both land on
   * the copy embedded in the run — the same place the verdict does — so a
   * screen that reads one from there and the other from the document it was
   * given shows "Rejected" beside the Act now the old verdict earned.
   */
  scoring: Scoring | undefined;
  /** True while the enqueue request itself is in flight. */
  starting: boolean;
  /** What the server said when it refused the request, verbatim. */
  error: string | null;
  /** Why the last job stopped, when it said. */
  failure: string | null;
  /** Ask for the check. */
  start: () => void;
  /** Look again, without queueing anything. */
  recheckStatus: () => void;
}

function isTerminal(job: ValidationJob): boolean {
  return job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
}

/**
 * The combined statuses that are a STAMP rather than a verdict: nothing ran.
 * `unverified` is "never checked", and the skipped ones are a run deciding
 * not to — which is the same thing to a reader deciding what to do.
 *
 * The full view draws the same line (`isPanelWorthyValidation`), and the
 * business view's detail screen reads it from here so the badge, the offer
 * and this hook cannot disagree about what counts as checked.
 */
const STAMPS = ['unverified', 'skipped_budget_cap', 'skipped_duplicate', 'validation_disabled'];

/** Whether something actually checked this finding's claims. */
export function hasVerdict(
  validation: InsightValidation | undefined,
  // A type guard, so a caller that has established there IS a verdict can
  // hand the block on without re-proving it to the compiler.
): validation is InsightValidation {
  if (!validation) return false;
  // `status` is the legacy field, and the badge resolves through it
  // (`resolveValidationStatus`) — so ignoring it here would show a verdict
  // and offer to produce one, on the same screen, for the same finding.
  const combined = validation.combined ?? validation.status;
  if (!combined) return Boolean(validation.verifier || validation.refuter);
  return !STAMPS.includes(combined);
}

/**
 * The check state for one finding.
 *
 * [validation] is what the finding's own document carries; when that is
 * already a verdict this hook asks the server nothing at all — the
 * overwhelming case, because a discovery run writes the verdict into the
 * document it denormalises.
 */
export function useFindingCheck({
  kind,
  findingId,
  discoveryId,
  validation,
  enabled = true,
}: {
  kind: FindingKind;
  findingId: string;
  /** The run a check attaches to. Without one there is nothing to ask for. */
  discoveryId: string | undefined;
  validation: InsightValidation | undefined;
  /** False where a check cannot be asked for at all, so nothing is polled. */
  enabled?: boolean;
}): FindingCheck {
  const [fromRun, setFromRun] = useState<InsightValidation | undefined>(undefined);
  const [scoringFromRun, setScoringFromRun] = useState<Scoring | undefined>(undefined);
  const [phase, setPhase] = useState<CheckPhase>('resolving');
  // The phase as the watcher last set it, for the one decision that has to
  // be made between two awaits (a failed job that followed a successful
  // one). Written in the effect, never during render.
  const phaseRef = useRef<CheckPhase>('resolving');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Bumped by a successful enqueue so the watcher re-runs against the job it
  // has just created.
  const [nonce, setNonce] = useState(0);

  // The finding this state belongs to. Previous and Next keep this hook
  // mounted, and the finding before it must not describe the one on screen —
  // so the state is dropped during the render that changes subject, which is
  // React's own answer to a prop a piece of state is derived from.
  const subject = `${discoveryId ?? ''}:${kind}:${findingId}`;
  const [seen, setSeen] = useState(subject);
  if (seen !== subject) {
    setSeen(subject);
    setFromRun(undefined);
    setScoringFromRun(undefined);
    setPhase('resolving');
    setError(null);
    setFailure(null);
    setStarting(false);
  }

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const verdict = fromRun ?? validation;
  // Whether the finding's OWN document already carries a verdict. A boolean
  // rather than the object, because it is a dependency of the watcher below
  // and what matters there is only whether there is one.
  const documentHasVerdict = Boolean(validation);
  // Watched whenever there is a run behind the finding — a verdict already
  // on the document is not the end of the story: a check someone ran since
  // can have changed it, and that one lives on the run. What the verdict
  // does change is how far the watcher goes: see `settled` below.
  const watch = enabled && Boolean(discoveryId);

  useEffect(() => {
    // Nothing is watched where there is a verdict already or no run to have
    // produced one; the phase for those is derived below rather than stored.
    if (!watch || !discoveryId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A read that fails says nothing about the finding. Claiming "nothing has
    // checked this" because a request did not come back invites a second job
    // for a check that may well be running, and claiming "that check did not
    // finish" is a verdict on one that may have succeeded — so a failure is
    // retried, a few times, and then simply left unanswered.
    let failures = 0;
    const MAX_FAILURES = 3;

    /**
     * What a read concluded: 'settled' — it answered; 'again' — try once
     * more; 'unknown' — it gave up, and nothing about the check is claimed.
     * The third is not a detail: a caller that treats an exhausted read as
     * an answer reports a failure it has not established.
     */
    type Outcome = 'settled' | 'again' | 'unknown';

    const failed = (): Outcome => {
      failures += 1;
      if (failures < MAX_FAILURES) return 'again';
      // Given up, and nothing is watching any more — so neither "a verdict
      // is coming" nor "nothing has checked this" is said. The reader is
      // told the status could not be read and can ask again, whether the
      // screen had seen a running job or had not got that far.
      setPhase('stalled');
      return 'unknown';
    };

    // The verdict a check wrote, from the run that holds it.
    const readVerdict = async (): Promise<Outcome> => {
      try {
        const run = await api.getDiscoveryById(discoveryId);
        if (cancelled) return 'settled';
        const docs: { id: string; validation?: InsightValidation; evidence_scoring?: Scoring }[] =
          kind === 'insight' ? (run.insights ?? []) : (run.recommendations ?? []);
        const doc = docs.find((entry) => entry.id === findingId);
        const found = doc?.validation;
        if (hasVerdict(found)) {
          setFromRun(found);
          // Taken from the same record, so the two cannot disagree. Only
          // where the run actually carries one: an older run has no block,
          // and an undefined here would drop the standalone document's.
          if (doc?.evidence_scoring) setScoringFromRun(doc.evidence_scoring);
          // The check is over: without this the card goes on saying it is
          // being checked, beside the verdict it just produced.
          setPhase('checked');
          return 'settled';
        }
        // Nothing in the run either — no check has produced a verdict for
        // this finding. Not dressed up as a result: the reader is told so,
        // and may ask for one.
        setPhase('unchecked');
        return 'settled';
      } catch {
        return cancelled ? 'settled' : failed();
      }
    };

    const look = async (): Promise<Outcome> => {
      try {
        const jobs = await api.listValidationJobs(discoveryId, kind, findingId);
        if (cancelled) return 'settled';
        // Most recent first — what the full view's router relies on too.
        const top = jobs?.[0] ?? null;
        if (!top) {
          // No job on record. For a finding that does not carry a verdict,
          // the run is still asked: terminal jobs are pruned after seven
          // days (the `validation_jobs` TTL index) while the verdict they
          // wrote stays on the run's copy of the finding for ever.
          //
          // For one that DOES, the document is taken at its word. Not
          // because it cannot be stale — a manual recheck more than seven
          // days ago could have changed a verdict that only the run knows
          // about, and its job is gone — but because the run is a whole
          // discovery (up to ~400KB here) and reading it on every detail
          // view, for every reader, to catch that is the wrong trade. The
          // document is also what the lists, the cards and the full view
          // show; a detail screen that quietly disagreed with all of them
          // would be its own defect. The fix is the server writing a manual
          // verdict through to the finding — decisionbox-platform#596.
          if (documentHasVerdict) return 'settled';
          return readVerdict();
        }
        if (!isTerminal(top)) {
          setPhase('running');
          return 'again';
        }
        if (top.status === 'completed') return readVerdict();
        // Stopped or cancelled — but a check that succeeded BEFORE it has
        // already written its verdict onto the run, and the newest job is
        // not evidence that there is none. The run is asked either way, and
        // only a run with nothing in it makes this a failure.
        const afterFailure = await readVerdict();
        // Only once a read has actually answered — not when it ran out of
        // tries. Calling the check failed on an unread run offers a second
        // job for one that may already have produced a verdict.
        if (!cancelled && afterFailure === 'settled' && phaseRef.current !== 'checked') {
          setFailure(top.error ?? null);
          setPhase('failed');
        }
        return afterFailure;
      } catch {
        return cancelled ? 'settled' : failed();
      }
    };

    const stop = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    // One read at a time, scheduled AFTER the previous one settles. A poll
    // slower than the interval would otherwise overlap the next, and the
    // older answer — still saying "running" — would land on top of the
    // verdict the newer one had already applied.
    void (async () => {
      while (!cancelled) {
        const outcome = await look();
        if (outcome === 'settled' || outcome === 'unknown') return;
        if (cancelled) return;
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, POLL_INTERVAL_MS);
        });
      }
    })();

    return () => {
      cancelled = true;
      stop();
    };
  }, [watch, discoveryId, kind, findingId, nonce, documentHasVerdict]);

  const start = useCallback(() => {
    if (!discoveryId) return;
    setStarting(true);
    setError(null);
    setFailure(null);
    const enqueue =
      kind === 'insight' ? api.enqueueValidateInsight : api.enqueueValidateRecommendation;
    enqueue(discoveryId, findingId)
      .then(() => {
        setPhase('running');
        setNonce((n) => n + 1);
      })
      .catch((err: unknown) => {
        setError(errorMessage(err));
        // A refusal can mean a check is already running — another tab, the
        // full view, a colleague. The server's own message says so; this
        // goes and looks rather than leaving the offer up.
        setNonce((n) => n + 1);
      })
      .finally(() => setStarting(false));
  }, [discoveryId, kind, findingId]);

  const recheckStatus = useCallback(() => {
    setPhase('resolving');
    setNonce((n) => n + 1);
  }, []);

  return {
    // A verdict means checked, whatever the watcher is doing — except while
    // a job is running, which the card says so the reader knows an answer is
    // coming. Derived rather than stored, so the one state nothing is
    // watched in (no run to attach a check to) needs no effect to write.
    phase: phase === 'running' || phase === 'stalled'
      ? phase
      : verdict ? 'checked' : watch ? phase : 'unchecked',
    validation: verdict,
    scoring: scoringFromRun,
    starting,
    error,
    failure,
    start,
    recheckStatus,
  };
}
