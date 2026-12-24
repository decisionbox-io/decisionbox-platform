package discovery

// Resume support for the orchestrator: checkpoint wiring, the
// skip-exploration branch, and the idempotent tail.
//
// Kept out of orchestrator.go, which is already 3 000 lines, so the feature
// reads as one thing rather than as a scatter of conditionals.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"
)

// explorationCheckpointStore is the slice of
// *database.DiscoveryCheckpointRepository the orchestrator actually calls.
// An interface so a unit test can inject a fake without MongoDB, and so a
// nil store cleanly disables checkpointing.
type explorationCheckpointStore interface {
	SaveStep(ctx context.Context, in database.CheckpointStepInput) error
	SaveExplorationSummary(ctx context.Context, in database.CheckpointSummaryInput) error
	DeleteByRun(ctx context.Context, runID string) (int64, error)
	TouchByRun(ctx context.Context, runID string) (int64, error)
}

// ResumeState is what a resumed run is handed at construction: how far the
// previous attempts got, and how much compute they already spent.
type ResumeState struct {
	// Attempt is this attempt's 1-based number (2 for the first resume).
	Attempt int
	// PriorActiveMs is the cumulative active compute time of the attempts
	// before this one, so the result reports total work rather than this
	// process's slice of it.
	PriorActiveMs int64
	// Checkpoints is the replayable prefix plus, when exploration had
	// already finished, its summary.
	Checkpoints *database.CheckpointSet
}

// active reports whether this run is a resume at all. Safe on nil — an
// ordinary run is handed no ResumeState, which is what keeps every
// resume-only behaviour off the path it always took.
func (r *ResumeState) active() bool { return r != nil }

// prefixLen reports how many steps will be replayed. Safe on nil.
func (r *ResumeState) prefixLen() int {
	if r == nil {
		return 0
	}
	return r.Checkpoints.Len()
}

// explorationComplete reports whether a previous attempt finished exploration,
// in which case this run skips Phase 3 entirely. Safe on nil.
func (r *ResumeState) explorationComplete() bool {
	return r != nil && r.Checkpoints.ExplorationComplete()
}

// AttemptNumber is the attempt this run is, 1 when it is not a resume.
//
// Exported because the attempt is the fence every write against the run
// document is filtered on, and agentserver makes one of those writes too — the
// failure record for an error raised before the orchestrator reaches its own
// terminal write. One rule in one place: a second copy of "nil or zero means
// attempt 1" in another package is a fence that can drift out of agreement
// with this one without anything failing.
func (r *ResumeState) AttemptNumber() int {
	if r == nil || r.Attempt <= 0 {
		return 1
	}
	return r.Attempt
}

// replayableSteps is the already-executed prefix, for the callers that need
// the steps themselves rather than the engine's view of them. Safe on nil.
func (r *ResumeState) replayableSteps() []models.ExplorationCheckpoint {
	if r == nil || r.Checkpoints == nil {
		return nil
	}
	return r.Checkpoints.Steps
}

// engineResume converts the loaded checkpoints into what the exploration
// engine replays. Nil when there is nothing to replay, which is what makes a
// non-resumed run take exactly the path it always did.
func (r *ResumeState) engineResume() *ai.ResumeState {
	if r.prefixLen() == 0 {
		return nil
	}
	return &ai.ResumeState{Steps: r.Checkpoints.Steps}
}

// checkpointStep is the engine's PersistStep hook.
//
// It owns the one transformation the checkpoint applies to a step: reducing
// the full result set to the bounded row sample the verifier's evidence
// bundle is rebuilt from. The sample is cut by verifier.CheckpointSample —
// the same function the live bundle path uses — so the two cannot drift, and
// the caps come from this run's own validation config rather than from a
// constant that would silently disagree with it.
//
// Also stamps last_checkpoint_step on the run document, which is what the
// dashboard reads to offer Resume. Stamped from HERE rather than from the
// live-status step hook on purpose: the field must mean "a checkpoint exists
// for this step", and the two seams disagree exactly when a checkpoint write
// fails — the case where offering Resume would be a lie.
func (o *Orchestrator) checkpointStep(ctx context.Context, step models.ExplorationStep, args models.CheckpointArgs) error {
	if o.checkpointRepo == nil {
		return nil
	}
	// Ask whether this attempt still owns the run BEFORE writing anything.
	//
	// That order is what stops a superseded agent inserting a row for a step
	// the live attempt has not reached yet: the row-level attempt fence in
	// SaveStep only refuses a write where a higher-attempt row ALREADY
	// exists, so a dead attempt running AHEAD of the live one would
	// otherwise splice its own work into the prefix, and a later resume would
	// replay a transcript assembled from two different runs.
	//
	// A dedicated read rather than reusing the run-document marker below,
	// even though that write is attempt-fenced and would answer for free.
	// The marker means "a checkpoint exists for this step", and writing it
	// first breaks that: a SaveStep failure is logged and swallowed so the
	// run can continue, which would leave the marker advertising a
	// checkpoint that was never written — and the dashboard offering a
	// Resume that then refuses with 409 because there is no prefix to
	// replay. One extra indexed read per step, next to an LLM call and a
	// warehouse query, buys back the field's meaning.
	//
	// Not airtight, and worth being precise about: a resume landing between
	// this read and the write still lets one row through. That window is two
	// consecutive operations wide rather than the whole remaining run, and
	// the row-level fence catches it whenever the live attempt has already
	// written that step.
	//
	// A PAUSE request read here is handled the other way round: remembered,
	// not acted on, so the write below still happens. "Stops after the current
	// step with a clean checkpoint" is the acceptance criterion, and the only
	// way to honour it is to let the step's row land first and stop
	// afterwards. See the tail of this function.
	pauseRequested := false
	if o.statusReporter != nil {
		switch o.statusReporter.Standing(ctx) {
		case standingLost:
			return ai.ErrAttemptSuperseded
		case standingPauseRequested:
			pauseRequested = true
		}
	}

	// A failed write is the gap, recorded here rather than inferred later.
	//
	// The inference was incomplete: checkpointGapSeen was only set when a
	// SUBSEQUENT step landed beyond the hole, so a failure on the FINAL
	// exploration step left no later call to notice it — and a pause pending
	// at the Phase 4 gate was then honoured over a prefix one step short of
	// the summary, which a resume has to re-execute. Steps arrive strictly in
	// sequence, so a failed write is the only way a hole appears; marking it
	// at the failure is both simpler and complete.
	markGap := func() { o.checkpointGapSeen = true }

	err := o.checkpointRepo.SaveStep(ctx, database.CheckpointStepInput{
		ProjectID: o.projectID,
		RunID:     o.runID,
		Attempt:   o.resume.AttemptNumber(),
		Step:      step,
		RowSample: verifier.CheckpointSample(step.QueryResult, o.validationCfg.Bundle),
		Args:      args,
	})
	if err != nil {
		// The store reports a lost race as its own fact; translate it into
		// the pipeline's control signal, which is what stops the run.
		if errors.Is(err, database.ErrSupersededAttempt) {
			return ai.ErrAttemptSuperseded
		}
		// Any other failure means this step has no row, so the prefix can
		// never reach it. The run carries on — the caller swallows this — but
		// it is no longer losslessly pausable.
		markGap()
		return err
	}
	// The run is now resumable, so its per-run vector index must survive a
	// failure rather than being dropped on the way out.
	o.keepStepIndex = true
	// And the replayable prefix grows only if THIS step is the next one in an
	// unbroken sequence. A write that failed earlier leaves a gap LoadPrefix
	// stops at, so a later success does not make the run replayable — see
	// Orchestrator.contiguousCheckpointThrough.
	if step.Step == o.contiguousCheckpointThrough+1 {
		o.contiguousCheckpointThrough = step.Step
	} else if step.Step > o.contiguousCheckpointThrough+1 {
		// Defensive: a row beyond a hole. Steps arrive in sequence, so the
		// failure path above is what actually records a gap; this catches a
		// caller that ever skipped one.
		markGap()
	}

	// Only now: the row is durable, so the marker is true. This is what the
	// dashboard reads to offer Resume, and it must never advertise a
	// checkpoint that does not exist.
	//
	// Its answer is also a second fence, and the one that closes most of the
	// window left by the probe above. If a resume landed in between, the
	// marker write does not apply — and stopping on that keeps this attempt
	// out of the SHARED writes that follow in the engine (the per-run vector
	// index and the live step feed), which is what the
	// checkpoint-before-shared-writes ordering exists for. The checkpoint row
	// itself is already written by then; that is the documented residual.
	if o.statusReporter != nil && !o.statusReporter.MarkExplorationCheckpoint(ctx, step.Step) {
		return ai.ErrAttemptSuperseded
	}

	// The step is durable, so this is the clean stop the operator asked for —
	// SIGNALLED here and performed by the caller, which is not a detail.
	//
	// This hook runs BEFORE the engine records the step's bookkeeping, and
	// that bookkeeping includes StatusReporter.AddExplorationStep, which
	// writes progress through UpdateStatus — a write whose filter excludes
	// only a cancelled run. So flipping the run to `paused` here and letting
	// the engine carry on would have the very next write put `running` back
	// on it, leaving a run nothing is working on in a status that says
	// otherwise. Signalling instead lets the engine finish the step's
	// accounting and the orchestrator take the stop afterwards, once nothing
	// further will write.
	if pauseRequested {
		return o.pauseSignalIfResumable(fmt.Sprintf("exploration step %d", step.Step))
	}
	return nil
}

// fenceReplayedStep is the replay counterpart of checkpointStep: the same two
// ownership questions, and none of the writing.
//
// A replayed step needs no checkpoint row — one already exists, written by the
// attempt that earned it — and must not be given a new one. The row's attempt
// is what LoadPrefix uses to find a stale tail, so restamping the prefix from
// the front means an interrupted replay leaves a decreasing sequence and the
// next resume throws away valid, already-paid-for steps. Leaving the rows
// alone keeps the prefix monotonic.
//
// What replay does still need is to be stopped before the writes the engine
// shares between attempts — the per-run vector index, keyed on run_id alone,
// and the live step feed. Hence both fences, in the same order and for the
// same reasons checkpointStep gives:
//
//   - OwnsRun, because it answers for a CANCELLED run too, which an
//     attempt-only comparison cannot see.
//   - MarkExplorationCheckpoint, whose applied-ness is the stronger fence: it
//     is attempt-fenced, so a resume landing in between makes it not apply.
//     Safe to call while replaying even though the marker is already at or
//     past this step, because it is a $max — it cannot walk the value back
//     down to the step being replayed.
func (o *Orchestrator) fenceReplayedStep(ctx context.Context, step int) error {
	if o.statusReporter == nil {
		return nil
	}
	standing := o.statusReporter.Standing(ctx)
	if standing == standingLost {
		return ai.ErrAttemptSuperseded
	}
	if !o.statusReporter.MarkExplorationCheckpoint(ctx, step) {
		return ai.ErrAttemptSuperseded
	}
	// Replay is the cheapest place there is to honour a pause: these rows were
	// written by the attempt that earned them and are untouched here, so
	// stopping leaves the run exactly as resumable as it was, having spent
	// nothing. The next resume replays the same prefix.
	//
	// Signalled, not performed — same reason as checkpointStep above: the
	// status write belongs after the engine has stopped writing.
	if standing == standingPauseRequested {
		return o.pauseSignalIfResumable(fmt.Sprintf("replay of step %d", step))
	}
	return nil
}

// checkpointExplorationSummary records that exploration finished. Its
// presence is what lets a later attempt go straight to analysis — zero
// exploration LLM calls, zero warehouse queries.
//
// It also sets o.explorationSummaryAttempt, and only on a write that landed.
// That field is what the per-area analysis checkpoints are stamped with, so
// a run whose summary write FAILED goes on to analyse without checkpointing
// any area — which is right, because such a run re-explores on resume and an
// area analysed over the exploration it is about to discard must never be
// restored.
// Returns ErrAttemptSuperseded when this attempt has lost the run, which the
// caller must propagate rather than carry on: everything after exploration —
// analysis, recommendations, validation — is expensive, and a superseded
// attempt would spend all of it on a result it then deletes at the tail.
func (o *Orchestrator) checkpointExplorationSummary(ctx context.Context, res *ai.ExplorationResult) error {
	if o.checkpointRepo == nil || res == nil {
		return nil
	}
	// A dedicated ownership read, because there is no write to piggyback the
	// question on here — and because this row is the worst one to lose to a
	// superseded attempt: a later resume reads it, believes exploration
	// finished, and skips Phase 3 over work another attempt did. Once per
	// run, against an indexed _id.
	// Standing rather than OwnsRun: one read answers ownership and the
	// operator's pause together, and the pause half is remembered so the
	// summary still lands. Without it this seam would be the only durable
	// write in the run that a pause could not stop at — the gate eight lines
	// downstream would catch it, but the rule is "every durable write", not
	// "every durable write that happens to sit next to a gate".
	pauseRequested := false
	if o.statusReporter != nil {
		switch o.statusReporter.Standing(ctx) {
		case standingLost:
			applog.WithField("run_id", o.runID).Warn("another attempt of this run has taken over; stopping before analysis rather than spending it on a result that will be discarded")
			return ai.ErrAttemptSuperseded
		case standingPauseRequested:
			pauseRequested = true
		}
	}
	err := o.checkpointRepo.SaveExplorationSummary(ctx, database.CheckpointSummaryInput{
		ProjectID: o.projectID,
		RunID:     o.runID,
		Attempt:   o.resume.AttemptNumber(),
		Summary: models.ExplorationCheckpointSummary{
			Completed:     res.Completed,
			CompletionMsg: res.CompletionMsg,
			TotalSteps:    res.TotalSteps,
			Duration:      res.Duration,
		},
	})
	if err != nil {
		if errors.Is(err, database.ErrSupersededAttempt) {
			// Not a write failure — a newer attempt wrote the summary first,
			// which means this one lost the run between the ownership check
			// above and here. Stop, rather than carrying the whole analysis
			// phase on its behalf.
			applog.WithField("run_id", o.runID).Warn("a newer attempt recorded the exploration summary first; stopping before analysis")
			return ai.ErrAttemptSuperseded
		}
		applog.WithFields(applog.Fields{
			"run_id": o.runID,
			"error":  err.Error(),
		}).Warn("failed to checkpoint the exploration summary; a resumed run would re-explore instead of going straight to analysis")
		return nil
	}
	o.keepStepIndex = true
	// The summary is durable, so areas analysed from here on can be
	// checkpointed against it. See the doc comment above.
	o.explorationSummaryAttempt = o.resume.AttemptNumber()
	// Exploration is banked, so a stop is free and saves the operator the
	// whole analysis phase. Set AFTER explorationSummaryAttempt, so a resume
	// of this pause restores against the summary rather than re-exploring.
	if pauseRequested {
		return o.pauseSignalIfResumable("exploration summary")
	}
	return nil
}

// refreshCheckpointTTL re-anchors the retention clock on a run's checkpoints.
//
// Both resume paths need it, and the replay path needs it for a reason that
// only became true recently. Neither rewrites the rows it reads: the
// skip-exploration path rebuilds from them, and replay deliberately leaves
// their `attempt` alone so a later LoadPrefix cannot read the prefix as a
// stale tail. So in both cases created_at — the TTL anchor — stays at
// whatever the attempt that wrote the row stamped, and an operator resuming
// near DISCOVERY_CHECKPOINT_RETENTION would watch the prefix expire while the
// resumed attempt was still working, leaving a second resume impossible.
//
// This comment used to say the replay path had no such problem "because it
// rewrites every row it replays". That was true until those rewrites were
// removed, and the sentence outlived the behaviour it described.
//
// One bulk update rather than N rewrites — the content is unchanged and only
// the anchor needs moving. Best-effort: losing it costs resumability on a
// later attempt, not this run.
func (o *Orchestrator) refreshCheckpointTTL(ctx context.Context) {
	if o.checkpointRepo == nil || o.runID == "" {
		return
	}
	touched, err := o.checkpointRepo.TouchByRun(ctx, o.runID)
	if err != nil {
		applog.WithFields(applog.Fields{
			"run_id": o.runID,
			"error":  err.Error(),
		}).Warn("could not re-anchor the checkpoint retention clock; these rows may expire while this attempt is still running")
		return
	}
	applog.WithFields(applog.Fields{
		"run_id":  o.runID,
		"touched": touched,
	}).Debug("re-anchored the checkpoint retention clock for the resumed attempt")
}

// explorationFromCheckpoints rebuilds the ExplorationResult of a run whose
// exploration already finished, without calling the model or the warehouse
// even once.
//
// This is the second acceptance criterion of resume, and the cheapest path
// through the feature: everything the analysis phase reads off an
// ExplorationResult — the steps with their digests, quality caveats and token
// counts, the total, the completion message — was checkpointed.
func (o *Orchestrator) explorationFromCheckpoints() *ai.ExplorationResult {
	set := o.resume.Checkpoints
	steps := make([]models.ExplorationStep, 0, len(set.Steps))
	for _, cp := range set.Steps {
		steps = append(steps, cp.Step)
	}
	total := set.Summary.TotalSteps
	if total < len(steps) {
		// The summary and the rows disagree only if a step's checkpoint
		// write failed. Report what we can actually show the analysis.
		total = len(steps)
	}
	return &ai.ExplorationResult{
		Steps:         steps,
		TotalSteps:    total,
		Duration:      set.Summary.Duration,
		Completed:     set.Summary.Completed,
		CompletionMsg: set.Summary.CompletionMsg,
	}
}

// reindexReplayedSteps pushes an already-executed prefix back into the
// per-run vector index.
//
// Needed on the skip-exploration path, where the engine never runs and so
// never indexes anything: without it the analysis picker would rank against
// an empty index and silently fall back to keyword-only selection for the
// whole run. On the replay path the engine does this itself as it rebuilds
// the conversation.
//
// Exact and idempotent either way: the embedded text is the step's purpose
// plus its query, both checkpointed, and the point id is derived from
// (runID, step). So it is a no-op upsert when the collection survived and a
// full rebuild when it was swept — which is what makes resume robust to a
// hard kill, where no deferred cleanup ran.
func (o *Orchestrator) reindexReplayedSteps(ctx context.Context, steps []models.ExplorationStep) {
	if o.runStepIndex == nil || len(steps) == 0 {
		return
	}
	indexed := 0
	for _, step := range steps {
		if err := o.runStepIndex.Upsert(ctx, step); err != nil {
			applog.WithFields(applog.Fields{
				"step":  step.Step,
				"error": err.Error(),
			}).Warn("resume: re-indexing a checkpointed step failed; analysis ranking will degrade for it")
			continue
		}
		indexed++
	}
	applog.WithFields(applog.Fields{
		"run_id":  o.runID,
		"steps":   len(steps),
		"indexed": indexed,
	}).Info("resume: re-indexed the checkpointed prefix into the per-run step index")
}

// resumePhaseDetail is the live-panel text for a resumed run, so the
// dashboard explains itself instead of showing a run that appears to start
// from nothing.
func (o *Orchestrator) resumePhaseDetail() string {
	switch {
	case o.resume.explorationComplete():
		return "Exploration already complete — resuming at analysis"
	case o.resume.prefixLen() > 0:
		return fmt.Sprintf("Resuming exploration at step %d", o.resume.prefixLen()+1)
	default:
		return ""
	}
}

// cumulativeDuration is the run's total active compute time: the attempts
// before this one, plus this one.
//
// Without it a resumed run reports time.Since(startTime) for the current
// process, so the dashboard shows a resumed run as though it had been
// running since whenever the operator happened to click Resume.
func (o *Orchestrator) cumulativeDuration(thisAttempt time.Duration) time.Duration {
	if o.resume == nil {
		return thisAttempt
	}
	return time.Duration(o.resume.PriorActiveMs)*time.Millisecond + thisAttempt
}

// recordAttemptOutcome books this attempt's compute time against the run's
// cumulative total and appends the terminal lifecycle event.
//
// Both are per-attempt facts a single mutable run document cannot hold: the
// status field shows only the latest attempt, and elapsed time computed from
// timestamps counts the hours a failed run sat waiting to be noticed.
//
// Called just before the status flip, which is also the limit of what it can
// promise: an attempt hard-killed before reaching here records nothing. See
// models.DiscoveryRun.ActiveMs.
func (o *Orchestrator) recordAttemptOutcome(ctx context.Context, elapsed time.Duration, computeErr error) {
	if o.statusReporter == nil {
		return
	}
	o.statusReporter.AddActiveTime(ctx, elapsed)

	ev := models.RunLifecycleEvent{
		Status:      models.RunStatusCompleted,
		At:          time.Now(),
		Attempt:     o.resume.AttemptNumber(),
		LLMProvider: o.llmProvider,
		LLMModel:    o.llmModel,
	}
	if computeErr != nil {
		ev.Status = models.RunStatusFailed
		ev.Reason = computeErr.Error()
	}
	o.statusReporter.AppendLifecycle(ctx, ev)
}

// retireSupersededAttempts deletes the results of this run's EARLIER
// attempts, now that the current attempt's result is fully written.
//
// The order matters and is the opposite of the obvious one. Upserting the
// discoveries document in place would keep discovery_id stable, but every
// derived row — insights, recommendations, the four split logs, the Qdrant
// points — carries a freshly minted id on the new attempt, so an in-place
// upsert still has to delete the old rows BEFORE writing the new ones. That
// leaves a window in which the project has no visible result at all.
//
// Writing the new attempt first and retiring afterwards has no such window,
// makes the duplicate-key crash on discovery_recommendation_log's unique
// index structurally impossible rather than ordering-dependent (the new rows
// are a clean insert under a new discovery_id), and is a no-op on the common
// resume case, where the previous attempt died before it saved anything.
//
// Every failure is logged and swallowed: the run's result is already durable,
// and a leftover superseded document is a tidiness problem, not a correctness
// one. Retrying the retire step is harmless.
// discoveryRetirer is the slice of *database.DiscoveryRepository the retire
// step calls. An interface so the retire logic — the one part of resume that
// DELETES things — can be exercised against fakes rather than only against a
// live MongoDB.
type discoveryRetirer interface {
	ListByRun(ctx context.Context, runID string) ([]database.DiscoveryRef, error)
	DeleteByID(ctx context.Context, idHex string) error
}

// retireDeps is everything retireSuperseded touches. Passed in rather than
// read off the Orchestrator so the whole deletion path is unit-testable; the
// method below is the one-line adapter that supplies the run's real stores.
type retireDeps struct {
	discoveries discoveryRetirer
	logs        discoveryLogPersister
	embed       EmbedIndexStore
	vectors     vectorDeleter
	// vectorsExpected is whether this DEPLOYMENT has a vector store at all,
	// which is not the same question as whether this PROCESS has one.
	//
	// Both arrive here as a nil vectors: initQdrant returns nil both when
	// QDRANT_URL is unset and when the health check fails, and the caller
	// logs the second and carries on. They need opposite answers, so the
	// config has to say which it is — see retireDiscovery.
	vectorsExpected bool
}

// vectorDeleter is the one method of vectorstore.Provider the retire step
// uses. Narrowed rather than taking the whole provider so a test does not
// have to stub a dozen search methods to assert which points were deleted.
type vectorDeleter interface {
	Delete(ctx context.Context, ids []string) error
}

// retireOwnResult deletes the result THIS attempt just saved, along with
// everything derived from it.
//
// For the attempt that lost the run. It has already written its discovery,
// split logs, standalone docs and vectors by the time it finds out — those
// happen before the terminal write that establishes ownership — and leaving
// them is worse than the problem skipping the cleanup avoided: the orphan's
// discovery_date is typically LATER than the live attempt's, so its result
// becomes the project's latest and the dead attempt wins the display.
//
// It deletes only its own, never the owner's. Idempotent: the live attempt's
// own retire may have removed it already.
func (o *Orchestrator) retireOwnResult(ctx context.Context, discoveryID string) {
	if discoveryID == "" {
		// Save never got far enough to produce one; nothing to clean up.
		return
	}
	applog.WithFields(applog.Fields{
		"run_id":       o.runID,
		"discovery_id": discoveryID,
	}).Warn("this attempt lost the run; removing the result it produced so the owning attempt's stays the project's latest")
	retireDiscovery(ctx, o.runID, discoveryID, retireDeps{
		discoveries:     o.discoveryRepo,
		logs:            o.discoveryLogRepo,
		embed:           o.embedIndexStore,
		vectors:         o.vectorStore,
		vectorsExpected: o.vectorStoreConfigured,
	})
}

func (o *Orchestrator) retireSupersededAttempts(ctx context.Context, keepDiscoveryID string) {
	retireSuperseded(ctx, o.runID, keepDiscoveryID, o.resume.AttemptNumber(), retireDeps{
		discoveries:     o.discoveryRepo,
		logs:            o.discoveryLogRepo,
		embed:           o.embedIndexStore,
		vectors:         o.vectorStore,
		vectorsExpected: o.vectorStoreConfigured,
	})
}

// retireSuperseded deletes the results of this run's EARLIER attempts, and
// only those.
//
// attempt bounds it, and the bound is the whole safety of this function.
// Claiming the terminal write establishes ownership at the moment of that
// write — not at this cleanup, which is a detached tail-end write and can lag
// arbitrarily behind it. So an attempt that failed, claimed its terminal
// status and was then resumed can arrive HERE after its successor has already
// saved a discovery: resume is a button on the failed run, and the successor
// saves well before its own terminal write. Deleting "everything for this run
// except my own id" would then delete the successor's discovery, its split
// logs, its standalone findings and its vectors, and keep the dead attempt's.
//
// A strict less-than also means attempt 1 retires nothing, which is correct:
// the first attempt has nothing to supersede.
func retireSuperseded(ctx context.Context, runID, keepDiscoveryID string, attempt int, deps retireDeps) {
	if runID == "" || keepDiscoveryID == "" || deps.discoveries == nil {
		return
	}
	if attempt <= 0 {
		attempt = 1
	}
	refs, err := deps.discoveries.ListByRun(ctx, runID)
	if err != nil {
		applog.WithFields(applog.Fields{
			"run_id": runID,
			"error":  err.Error(),
		}).Warn("could not list this run's discoveries; a superseded partial result may remain visible")
		return
	}

	for _, ref := range refs {
		if ref.ID == keepDiscoveryID {
			continue
		}
		if ref.Attempt >= attempt {
			// Same attempt or newer. Newer owns the run and must be left
			// alone; equal cannot be retired by its own peer, and there is
			// no legitimate way for one attempt to produce two results.
			applog.WithFields(applog.Fields{
				"run_id":       runID,
				"discovery_id": ref.ID,
				"its_attempt":  ref.Attempt,
				"this_attempt": attempt,
			}).Info("leaving a discovery from an attempt that is not older than this one; it is not this attempt's to retire")
			continue
		}
		retireDiscovery(ctx, runID, ref.ID, deps)
	}
}

// retireDiscovery removes one superseded result and everything derived from
// it: the standalone insight / recommendation rows, their Qdrant points, the
// split-log rows, and the parent document.
//
// Vectors go first among the derived data, because a point whose Mongo row is
// gone is an orphan that search can still return — as a blank result, since
// enrichResults appends a hit it cannot load rather than skipping it.
//
// And it is all or nothing: if the vectors cannot be cleaned up, this retires
// NOTHING. A half-retired result is the worst of the three states, because
// the standalone insight and recommendation rows are reachable by project id
// without the discovery, so they go on being shown as current findings.
func retireDiscovery(ctx context.Context, runID, discoveryID string, deps retireDeps) {
	logf := applog.WithFields(applog.Fields{"run_id": runID, "discovery_id": discoveryID})

	if deps.embed != nil {
		// List, delete the points, THEN delete the rows. The row ids ARE the
		// point ids, so deleting the rows first makes a failed vector delete
		// unrecoverable — which is exactly the orphan this ordering exists
		// to avoid, and what this code used to do despite the comment above
		// saying otherwise.
		insightIDs, recIDs, err := deps.embed.PointIDsByDiscovery(ctx, discoveryID)

		// A failed LIST is as disqualifying as a failed delete, and for the
		// same reason. The store returns what it managed to read — insights
		// listed, recommendations failed, say — so the ids in hand are a
		// SUBSET of the points that exist. Deleting the rows on the strength
		// of a partial list would orphan exactly the points it could not
		// name, which is the failure this ordering exists to prevent.
		pointsGone := err == nil
		if err != nil {
			logf.WithError(err).Warn("failed to list a superseded attempt's standalone insight / recommendation ids; keeping its Mongo rows so the points stay addressable")
		}

		pointIDs := append(append(make([]string, 0, len(insightIDs)+len(recIDs)), insightIDs...), recIDs...)
		if len(pointIDs) > 0 {
			switch {
			case deps.vectors != nil:
				// Still delete what WAS listed: fewer orphans is strictly
				// better, and the rows stay behind to name the rest.
				if vecErr := deps.vectors.Delete(ctx, pointIDs); vecErr != nil {
					pointsGone = false
					logf.WithError(vecErr).Warn("failed to delete a superseded attempt's vectors; keeping its Mongo rows so the points stay addressable")
				}
			case deps.vectorsExpected:
				// A vector store this deployment HAS but this process cannot
				// reach — initQdrant failing its health check leaves the
				// provider nil while the agent carries on, because its schema
				// and step-index clients are separate, so a run can finish
				// perfectly well after Qdrant comes back.
				//
				// Treating that as "nothing to delete" would delete the rows
				// whose ids ARE those points' ids, leaving them
				// unaddressable, which is the orphan this whole ordering
				// exists to prevent.
				pointsGone = false
				logf.Warn("a superseded attempt has indexed points but this process cannot reach the vector store; keeping its Mongo rows so the points stay addressable")
			default:
				// No vector store in this DEPLOYMENT, so these ids name
				// Mongo rows and nothing else. They look like point ids
				// either way: PointIDsByDiscovery lists the standalone
				// insight and recommendation rows out of Mongo, and
				// runPhaseEmbedIndex writes those rows BEFORE it checks for a
				// vector store. Refusing to retire on that basis left a
				// superseded or cancelled attempt's findings on display for
				// ever, reachable by project id with no parent to explain
				// them — the exact state retirement exists to prevent.
				logf.Debug("retiring a result with standalone rows and no vectors; this deployment has no vector store, so there is nothing to orphan")
			}
		}

		// Rows only once their points are gone, and if the points are NOT
		// gone, retire nothing at all.
		//
		// The previous version deleted the rows only when the vectors went,
		// which is right, but carried on to delete the parent discovery
		// either way — on the reasoning that leftover rows are "inert, since
		// nothing reaches them without the discovery". That was wrong.
		// GET /api/v1/projects/{id}/insights and its recommendations
		// counterpart read these collections directly by project_id, so the
		// superseded attempt's findings stayed on display indefinitely,
		// alongside the live attempt's, with no parent left to explain them.
		//
		// Deleting the rows anyway is not the answer either: the row ids ARE
		// the point ids, so a surviving point becomes unaddressable, and
		// project search appends a hit whose row it cannot load as a blank
		// result rather than skipping it (see SearchHandler.enrichResults).
		//
		// So the failure is taken whole. Nothing is retired, the result stays
		// coherent and addressable, and the operator sees two results for one
		// run — which is loud, and the same degraded state a failed discovery
		// delete already produces — instead of orphaned findings presented as
		// current.
		if !pointsGone {
			logf.Warn("retiring nothing for this superseded attempt: its vectors could not be cleaned up, and removing the rest would leave its findings on display with no result behind them")
			return
		}
		if delErr := deps.embed.DeleteByDiscovery(ctx, discoveryID); delErr != nil {
			logf.WithError(delErr).Warn("failed to delete a superseded attempt's standalone insight / recommendation rows; keeping its result rather than retiring it halfway")
			return
		}
	}

	if deps.logs != nil {
		if _, err := deps.logs.DeleteByDiscovery(ctx, discoveryID); err != nil {
			logf.WithError(err).Warn("failed to delete a superseded attempt's split-log rows")
		}
	}

	if err := deps.discoveries.DeleteByID(ctx, discoveryID); err != nil {
		logf.WithError(err).Warn("failed to delete a superseded attempt's discovery document; the project may show two results for one run")
		return
	}
	logf.Info("retired a superseded attempt's result")
}

// discardCheckpoints deletes the run's checkpoints, because the run has
// reached an outcome it cannot be resumed from.
//
// Best-effort with the TTL as the backstop. Clearing keepStepIndex is the
// load-bearing half: it is what lets the deferred Drop take the per-run
// vector collection with it on a successful exit, instead of leaving it for
// the boot sweep.
//
// Which is why it is cleared FIRST, and not conditionally on the delete. The
// flag tracks whether the run can be resumed, and that is settled by the
// OUTCOME before this function is called — the only caller is the terminal
// claim on a completed run, which the resume endpoint refuses, whose
// last_checkpoint_step Complete has already zeroed, and which the boot
// sweep's keep-set excludes. A failed delete leaves rows nothing can act on;
// keeping the whole vector collection alive for them leaked it until some
// later agent boot.
func (o *Orchestrator) discardCheckpoints(ctx context.Context, why string) {
	// The analysis rows go with them, and from HERE rather than from four
	// call sites: this is the one place a terminal-and-not-resumable run
	// drops what made it resumable, so keeping the set together is what stops
	// the collections drifting apart.
	o.discardAnalysisCheckpoints(ctx, why)
	o.discardAreaDrafts(ctx, why)
	o.discardRecommendationCheckpoint(ctx, why)

	if o.checkpointRepo == nil || o.runID == "" {
		return
	}
	o.keepStepIndex = false

	deleted, err := o.checkpointRepo.DeleteByRun(ctx, o.runID)
	if err != nil {
		applog.WithFields(applog.Fields{
			"run_id": o.runID,
			"reason": why,
			"error":  err.Error(),
		}).Warn("failed to delete checkpoints; the retention TTL will reclaim them, and the per-run step index is dropped either way because this run cannot be resumed")
		return
	}
	applog.WithFields(applog.Fields{
		"run_id":  o.runID,
		"reason":  why,
		"deleted": deleted,
	}).Debug("deleted this run's exploration checkpoints")
}

// rebuildStepIndexForResume drops the per-run step index so a resumed run
// rebuilds it from the prefix it actually replays.
//
// See the call site in RunDiscovery for why reuse is unsafe: the surviving
// collection can hold points for steps the replayable prefix no longer
// includes. No-op on an ordinary run, and on a resume with nothing to replay
// — there would be nothing to rebuild from, and an empty collection is what
// an ordinary run starts with anyway.
//
// A failed drop does not refuse the resume — that would throw away a working
// replay over a Qdrant hiccup — but it does stand the index down for this
// attempt, because the stale points that survive it are steps the replay
// discarded and the novelty rule would read them as earlier work.
// replayLiveFeedForResume re-emits the replayable prefix into this attempt's
// live feed.
//
// The feed is attempt-scoped — the API's reader filters on the run's current
// attempt, because otherwise a superseded agent's rows interleave with the
// live attempt's and the dashboard's `_id > since_id` cursor can drop the
// live attempt's own rows (see api/database/run_step_repo.go). Scoping has a
// price here: the prefix's rows belong to the attempt that executed them, so
// a resumed run would show a log that begins partway through, with analysis
// of exploration steps the operator cannot see.
//
// So the prefix is re-emitted under this attempt. Rows only: the progress
// field and the per-action counters live on the run document, which carries
// across attempts, and bumping them again would double-count every replayed
// query. One insert per replayed step, bounded by the checkpoint count.
//
// Failures are logged and swallowed, like every other live-feed write. The
// feed is a display; refusing to resume because a row did not land would be
// the wrong trade.
func (o *Orchestrator) replayLiveFeedForResume(ctx context.Context) {
	if o.statusReporter == nil || !o.resume.active() {
		return
	}
	steps := o.resume.replayableSteps()
	if len(steps) == 0 {
		return
	}
	for _, cp := range steps {
		o.statusReporter.ReplayExplorationStep(ctx, cp.Step)
	}
	applog.WithFields(applog.Fields{
		"run_id":  o.runID,
		"attempt": o.resume.AttemptNumber(),
		"steps":   len(steps),
	}).Info("resume: re-emitted the replayable prefix into this attempt's live feed")
}

func (o *Orchestrator) rebuildStepIndexForResume(ctx context.Context) {
	if o.runStepIndex == nil || !o.resume.active() {
		return
	}
	if err := o.runStepIndex.Drop(ctx); err != nil {
		// The collection still holds the previous attempt's points, and when
		// this attempt's replayable prefix is SHORTER than what was indexed
		// — a gap, or a stale tail — some of those points are steps the
		// replay deliberately discarded. Leaving the index live would let
		// the novelty rule compare new work against that discarded future
		// and judge it a repeat, ending the run early on evidence this
		// attempt is not entitled to. The lifecycle doc promises the
		// opposite: resume can only ever lengthen a run.
		//
		// So the index is stood down for this attempt rather than the resume
		// being refused. Refusing would throw away a replay that is
		// otherwise fine over a Qdrant hiccup; standing down costs the
		// novelty rule and the analysis ranking, both of which already have
		// a defined no-index behaviour because a deployment without Qdrant
		// takes it.
		o.stepIndexUnusable.Store(true)
		applog.WithFields(applog.Fields{
			"run_id": o.runID,
			"error":  err.Error(),
		}).Warn("resume: could not drop the per-run step index, so it still holds steps the replay discarded; standing the index down for this attempt rather than reasoning over them")
		return
	}
	applog.WithField("run_id", o.runID).Info("resume: dropped the per-run step index; replay will rebuild it from the replayable prefix")
}

// ownershipLost gates an expensive phase on this attempt still owning the run.
//
// The exploration loop finds out it has been superseded for free, on the
// attempt-fenced marker it writes every step, and checkpointExplorationSummary
// is the gate between exploration and everything after it. Past that point
// nothing asked again until the terminal write — so a resume landing during
// analysis left the old attempt to spend the whole post-exploration pipeline
// (analysis per area, validation per insight, recommendations) on a result
// its own Complete would then miss and delete. Correct in the end, and
// entirely wasted.
//
// The writes it makes along the way are all attempt-fenced, so they no-op
// silently; none of them reports back. Hence an explicit read, at the phase
// boundaries where the money is about to be spent: once per phase and once
// per analysis area, each an indexed read on _id next to multi-second LLM
// calls.
//
// It also answers no for a CANCELLED run, which an attempt comparison alone
// cannot see: a cancel leaves the attempt untouched, so a killed run used to
// read as "still ours" and its agent spent the whole remaining pipeline.
//
// OwnsRun fails OPEN — a read it could not complete answers "still ours" —
// so a Mongo blip degrades to the old behaviour of spending the phase rather
// than aborting a run that is working. That asymmetry is deliberate: the
// cost of a wasted phase is money, and the cost of a wrong abort is a
// discovery the operator has to pay for twice.
// What these gates are NOT for, and why they were not multiplied further:
//
// The live-log rows used to be a hole. StatusReporter.AddStep inserted into
// discovery_run_steps with NO attempt, so a superseded attempt's rows were
// indistinguishable from the live attempt's and showed up in the resumed
// run's feed. A gate could never close that: it narrows the window to the
// length of one LLM call, and there is always a window between the last gate
// and the write. Three successive review rounds reported it and each time
// asked for one more gate — after the analysis call, then after validation,
// then after recommendation generation. That ladder has no top.
//
// It is closed now, and not by a gate: the row carries the attempt and the
// API's reader filters on the run's current attempt (see
// api/database/run_step_repo.go, and replayLiveFeedForResume above for the
// prefix the resume has to re-emit because of it). One change, and the whole
// family went away.
//
// The project context is no longer among them, and that is a correction
// rather than a removal. A gate there was "the last line of defence for the
// only write retireOwnResult cannot undo" — but a gate can only shorten the
// window between reading ownership and writing, and for a write that cannot
// be taken back, shorter is not closed. It now happens in the terminal
// section, where ownership is decided instead of sampled.
//
// What the gates DO buy is the money: five of them bound a superseded
// attempt's waste to a single in-flight call instead of the whole
// post-exploration pipeline, and they protect the one write that nothing
// else can undo — the project context. Everything that decides a run's
// OUTCOME is already fenced by attempt or retired at the tail: checkpoints,
// the exploration summary, the terminal status, the discovery itself.
// hasResumePoint reports whether this run has anything durable to resume from.
//
// The pause path needs it because `paused` with no checkpoint is a dead end:
// ResumeRun refuses a run with no replayable prefix and no exploration
// summary, so a pause honoured before the first step completed would strand
// the run in a status nothing can leave. A request that arrives that early
// therefore waits for step 1 — which is literally "finish the current step,
// then stop".
//
// "Has a checkpoint" is not the test, and an earlier version of this made
// that mistake by reading keepStepIndex: checkpoint writes are best-effort so
// they can never abort a run, so a step-1 failure followed by a step-2
// success leaves a row behind with no replayable prefix — LoadPrefix stops at
// the gap and the resume is refused. Pausing on that would have stopped a
// working run into an unresumable state, which is the one thing pause must
// never do.
func (o *Orchestrator) hasResumePoint() bool {
	// Exploration already finished on an earlier attempt, so the resume skips
	// Phase 3 entirely and needs no prefix.
	if o.resume.explorationComplete() {
		return true
	}
	// A hole anywhere disqualifies it. LoadPrefix truncates there, so a
	// resume would discard every step past the hole and pay for them again —
	// a pause that loses work rather than one that cannot resume, and both
	// break the promise.
	if o.checkpointGapSeen {
		return false
	}
	// Otherwise it needs steps it can actually replay, which means
	// CONTIGUOUS ones. keepStepIndex is deliberately not consulted: it is
	// true of any single saved row, and a run whose step-1 write failed has
	// one of those and nothing a resume can use.
	return o.contiguousCheckpointThrough > 0
}

// pauseSignalIfResumable decides whether a seam may signal the operator's
// pause, and is the ONE place that decision lives.
//
// Centralised after three review rounds found the same precondition missing
// at three different seams — the phase gates, the exploration step, and the
// completed analysis area. Each was the same bug: a pause honoured where no
// replayable prefix exists writes `paused` for a run ResumeRun then refuses,
// stranding a working run with no way out but cancel. Patching the third
// instance would have invited a fourth, so every seam now asks here.
//
// Returns ai.ErrPauseRequested to stop, or nil to carry on with the request
// still standing — the next seam that has something to resume from honours it.
func (o *Orchestrator) pauseSignalIfResumable(what string) error {
	if o.hasResumePoint() {
		return ai.ErrPauseRequested
	}
	applog.WithFields(applog.Fields{
		"run_id": o.runID, "at": what,
		"contiguous_through": o.contiguousCheckpointThrough,
	}).Warn("an operator asked for a pause, but an earlier checkpoint write left a gap, so there is nothing a resume could replay yet; continuing until the prefix is unbroken")
	return nil
}

// pauseIfSignalled is the caller-side half of the pause split, and the mirror
// of pauseSignalIfResumable: that one decides whether a seam MAY signal, this
// one decides what the loop does with a signal it got.
//
// Centralised for the reason the other one was. Five seams now hand back an
// error that is either a real failure or the operator's stop, and the
// discrimination between them is one `errors.Is` that reads like boilerplate
// and is not: treating ErrPauseRequested as a failure turns a clean pause into
// a failed run, and treating a failure as a pause writes `paused` over a run
// that actually broke. Written out five times, those are five chances to get
// it backwards.
//
// Returns nil to carry on, or the error the caller propagates unchanged —
// ai.ErrPauseRequested once the stop has been performed, or the seam's own
// failure untouched.
func (o *Orchestrator) pauseIfSignalled(ctx context.Context, signal error, detail string) error {
	if signal == nil {
		return nil
	}
	if !errors.Is(signal, ai.ErrPauseRequested) {
		// A real failure from the seam — a lost attempt, usually. Propagated
		// as-is; it is not this function's to interpret.
		return signal
	}
	return o.pauseAttempt(ctx, detail)
}

// pauseAttempt performs the cooperative stop: books this attempt's compute,
// writes `paused`, and reports the control signal the caller must propagate.
//
// The single owner of the transition, so the status write, the active-time
// booking and the live-feed row cannot drift between the seams that can pause
// (the exploration step hook, the replay fence, and the phase gates).
//
// Returns, and each return means something different upstream:
//
//   - ai.ErrPauseRequested — paused cleanly. agentserver exits 0 without
//     announcing a failure.
//   - ai.ErrAttemptSuperseded — the write did not apply, so the run moved on
//     while this attempt was finishing its step (cancelled, swept to `failed`,
//     or taken over). Exit quietly and claim nothing.
//   - any other error — the write could not be made at all. Propagated as a
//     real failure ON PURPOSE: a clean exit would leave the run `running` with
//     no agent behind it, and a zero exit status is the one thing no runner
//     reports, so the run would sit there until an API restart. A failed run
//     is honest and still resumable, because its checkpoints are kept.
func (o *Orchestrator) pauseAttempt(ctx context.Context, detail string) error {
	if o.statusReporter == nil {
		// Unreachable in practice: Standing answers standingCarryOn when
		// status reporting is disabled, so nothing asks for a pause. Guarded
		// rather than assumed, because the cost of being wrong is a nil
		// dereference on a path that only runs when an operator is watching.
		return ai.ErrPauseRequested
	}

	// NOT re-validated against the deadline here, and the reason is worth
	// recording because a review asked for it.
	//
	// By the time this runs the seam has already stopped the work — the
	// exploration loop has returned, or the analysis loop is unwinding — so
	// "the request lapsed, carry on" has nowhere to carry on to. Returning
	// nil would hand RunDiscovery a nil result AND a nil error, which its
	// caller dereferences; the alternatives are to write `failed` for a run
	// that is fine, or to exit leaving it `running` with no agent. Writing
	// `paused` is plainly the best of the four: the run is resumable and no
	// work is lost.
	//
	// What the deadline governs is the DECISION, which is taken at the seam,
	// and the gap between that and this write is one step's tail — a few
	// writes and an embedding call, seconds — not the tens of minutes the
	// deadline is about. A request would have to arrive within seconds of
	// expiring for the two to disagree, and the disagreement is brief: the
	// dashboard's "timed out" line is derived from a PENDING request on a
	// running run, so the moment this write lands it says "Discovery paused"
	// instead.
	applied, err := o.statusReporter.Pause(ctx, detail, time.Since(o.attemptStartedAt), o.contiguousCheckpointThrough, o.llmProvider, o.llmModel)
	if err != nil {
		applog.WithFields(applog.Fields{
			"run_id": o.runID, "error": err.Error(),
		}).Error("could not record the operator's pause; failing the run instead of exiting silently, which would leave it running with no agent")
		return fmt.Errorf("record operator pause for run %s: %w", o.runID, err)
	}
	if !applied {
		applog.WithFields(applog.Fields{
			"run_id": o.runID, "attempt": o.resume.AttemptNumber(),
		}).Warn("the run was no longer running when this attempt tried to pause it; exiting without claiming anything")
		return ai.ErrAttemptSuperseded
	}

	// One row in the live feed, so the log the operator is watching explains
	// why it stops rather than just ending.
	o.statusReporter.AddStep(ctx, models.RunStep{
		Phase:     models.PhaseExploration,
		Type:      "info",
		Message:   detail,
		Timestamp: time.Now(),
	})
	applog.WithFields(applog.Fields{
		"run_id": o.runID, "attempt": o.resume.AttemptNumber(), "detail": detail,
	}).Info("Discovery run paused at an operator's request; its checkpoints are kept, so it can be resumed")
	return ai.ErrPauseRequested
}

// pauseDetailFor is the phase detail a paused exploration run shows, which is
// also the reason recorded on its lifecycle event.
//
// Reads the step count off the result the engine returned rather than being
// passed a number, so the replay and the live-step seams — which stop at
// different places and know different things — produce one consistent line.
// A nil or empty result means the pause landed during replay before any step
// was re-emitted, and naming no step is better than naming step 0.
func (o *Orchestrator) pauseDetailFor(res *ai.ExplorationResult) string {
	if res == nil || res.TotalSteps <= 0 {
		return "Paused during exploration — resume to continue"
	}
	return fmt.Sprintf("Paused after exploration step %d — resume to continue", res.TotalSteps)
}

// stopBefore is the gate for the phase boundaries where a cooperative pause is
// still free, as opposed to ownershipLost, which guards the ones where it is
// not.
//
// The distinction is a property of the SEAM, not of the phase: a pause is free
// exactly where a checkpoint has just landed, so the gates that sit on such a
// boundary use this and the rest use ownershipLost. Writing it as two named
// helpers rather than a flag threaded through one is what keeps a later rung of
// the resume roadmap (finer-grained analysis or validation markers) additive —
// such a seam switches which helper it calls and nothing else moves.
//
// Returns nil to carry on, or the error the caller propagates unchanged.
func (o *Orchestrator) stopBefore(ctx context.Context, what string) error {
	if o.statusReporter == nil {
		return nil
	}
	switch o.statusReporter.Standing(ctx) {
	case standingLost:
		applog.WithFields(applog.Fields{
			"run_id": o.runID, "before": what,
		}).Warn("another attempt of this run has taken over; stopping rather than spending this phase on a result that will be discarded")
		return ai.ErrAttemptSuperseded
	case standingPauseRequested:
		if err := o.pauseSignalIfResumable(what); err == nil {
			return nil
		}
		return o.pauseAttempt(ctx, "Paused before "+what+" — resume to continue")
	}
	return nil
}

func (o *Orchestrator) ownershipLost(ctx context.Context, what string) bool {
	if o.statusReporter == nil || o.statusReporter.OwnsRun(ctx) {
		return false
	}
	applog.WithFields(applog.Fields{
		"run_id": o.runID,
		"before": what,
	}).Warn("another attempt of this run has taken over; stopping rather than spending this phase on a result that will be discarded")
	return true
}
