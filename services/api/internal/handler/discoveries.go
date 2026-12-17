package handler

import (
	"context"
	"errors"
	"fmt"
	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	"github.com/decisionbox-io/decisionbox/libs/go-common/telemetry"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/internal/discoverytrigger"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/managedai"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

func getEnvOrDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// DiscoveriesHandler handles discovery result endpoints.
type DiscoveriesHandler struct {
	repo             database.DiscoveryRepo
	projectRepo      database.ProjectRepo
	runRepo          database.RunRepo
	debugLogRepo     database.DebugLogRepo
	discoveryLogRepo database.DiscoveryLogRepo
	runStepRepo      database.RunStepRepo
	// checkpointRepo backs the resume endpoint and the cancel-time purge of
	// a run's exploration checkpoints. May be nil — resume then refuses with
	// "checkpointing is not available in this deployment" and cancel skips
	// the purge, which is what a build without the agent's checkpoint
	// collection wants.
	checkpointRepo database.CheckpointRepo
	agentRunner    runner.Runner
}

// NewDiscoveriesHandler wires the handler. `debugLogRepo` may be nil — in
// that case the debug-logs endpoint returns an empty list (useful for tests
// and for builds that ship without the agent's debug log collection).
// discoveryLogRepo and runStepRepo back the paginated split-log endpoints
// (the embedded log fields are gone — see services/api/database/discovery_log_repo.go).
// The checkpoint repository is attached separately via WithCheckpoints.
func NewDiscoveriesHandler(
	repo database.DiscoveryRepo,
	projectRepo database.ProjectRepo,
	runRepo database.RunRepo,
	debugLogRepo database.DebugLogRepo,
	discoveryLogRepo database.DiscoveryLogRepo,
	runStepRepo database.RunStepRepo,
	r runner.Runner,
) *DiscoveriesHandler {
	return &DiscoveriesHandler{
		repo:             repo,
		projectRepo:      projectRepo,
		runRepo:          runRepo,
		debugLogRepo:     debugLogRepo,
		discoveryLogRepo: discoveryLogRepo,
		runStepRepo:      runStepRepo,
		agentRunner:      r,
	}
}

// WithCheckpoints attaches the exploration-checkpoint repository, enabling
// the resume endpoint and the cancel-time purge. Returns the same handler
// for chaining, matching how the other handlers take their optional
// dependencies.
//
// A builder rather than another positional parameter: the constructor
// already takes seven, and every one of the existing read-path tests passes
// nils through it — growing it again would mean editing twenty call sites to
// say nothing.
func (h *DiscoveriesHandler) WithCheckpoints(checkpointRepo database.CheckpointRepo) *DiscoveriesHandler {
	h.checkpointRepo = checkpointRepo
	return h
}

// List returns discovery results for a project.
// GET /api/v1/projects/{id}/discoveries
func (h *DiscoveriesHandler) List(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")

	p, err := h.projectRepo.GetByID(r.Context(), projectID)
	if err != nil || p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	results, err := h.repo.List(r.Context(), projectID, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list discoveries: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, results)
}

// GetDiscoveryByID returns a specific discovery by its ID.
// GET /api/v1/discoveries/{id}
func (h *DiscoveriesHandler) GetDiscoveryByID(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	result, err := h.repo.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get discovery: "+err.Error())
		return
	}
	if result == nil {
		writeError(w, http.StatusNotFound, "discovery not found")
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// GetLatest returns the most recent discovery for a project.
// GET /api/v1/projects/{id}/discoveries/latest
func (h *DiscoveriesHandler) GetLatest(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")

	result, err := h.repo.GetLatest(r.Context(), projectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get discovery: "+err.Error())
		return
	}
	if result == nil {
		writeError(w, http.StatusNotFound, "no discoveries found")
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// GetByDate returns a discovery for a specific date.
// GET /api/v1/projects/{id}/discoveries/{date}
func (h *DiscoveriesHandler) GetByDate(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	dateStr := r.PathValue("date")

	date, err := time.Parse("2006-01-02", dateStr)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid date format, use YYYY-MM-DD")
		return
	}

	result, err := h.repo.GetByDate(r.Context(), projectID, date)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get discovery: "+err.Error())
		return
	}
	if result == nil {
		writeError(w, http.StatusNotFound, "no discovery found for date "+dateStr)
		return
	}

	writeJSON(w, http.StatusOK, result)
}

// TriggerDiscovery triggers a discovery run for a project.
// POST /api/v1/projects/{id}/discover
//
// This is a thin HTTP adapter over StartRun: it parses the optional
// request body and maps StartRun's typed errors onto status codes. All
// gating, run reservation, policy enforcement, and agent spawn live in
// StartRun so the HTTP endpoint and in-process callers (the
// discoverytrigger seam) share one implementation.
func (h *DiscoveriesHandler) TriggerDiscovery(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")

	// Parse optional request body.
	//
	// MinSteps is a pointer so the handler can distinguish three cases:
	//   nil        → field omitted, apply 60%-of-MaxSteps default
	//   *val == 0  → user explicitly disabled the floor
	//   *val  > 0  → user-provided floor
	var body struct {
		Areas    []string `json:"areas"`               // optional: run only these areas
		Effort   string   `json:"effort,omitempty"`    // optional: discovery intensity (lower/low/medium/high/higher)
		MaxSteps int      `json:"max_steps,omitempty"` // optional: override exploration steps (default 100)
		MinSteps *int     `json:"min_steps,omitempty"` // optional: reject premature completion (default 60% of max_steps)
	}
	_ = decodeJSON(r, &body) // body is optional

	res, err := h.StartRun(r.Context(), discoverytrigger.Options{
		ProjectID: projectID,
		Areas:     body.Areas,
		Effort:    body.Effort,
		MaxSteps:  body.MaxSteps,
		MinSteps:  body.MinSteps,
		Source:    "manual",
	})
	if err != nil {
		var alreadyRunning *discoverytrigger.AlreadyRunningError
		var conflict *discoverytrigger.ConflictError
		var invalid *discoverytrigger.InvalidParamsError
		switch {
		case errors.As(err, &alreadyRunning):
			writeJSON(w, http.StatusConflict, map[string]string{
				"status":  "already_running",
				"run_id":  alreadyRunning.RunID,
				"message": "A discovery is already running for this project",
			})
		case errors.As(err, &conflict):
			writeError(w, http.StatusConflict, conflict.Message)
		case errors.As(err, &invalid):
			writeError(w, http.StatusBadRequest, invalid.Message)
		case errors.Is(err, discoverytrigger.ErrProjectNotFound):
			writeError(w, http.StatusNotFound, "project not found")
		case writePolicyError(w, err):
			// writePolicyError wrote the structured 402/403 body.
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}

	writeJSON(w, http.StatusAccepted, map[string]string{
		"status":  res.Status,
		"run_id":  res.RunID,
		"message": "Discovery agent started",
	})
}

// gateProjectForRun applies every precondition a discovery run must satisfy:
// the datasource set can anchor an analysis, the project lifecycle is ready,
// and the schema index is built.
//
// Extracted so StartRun and ResumeRun cannot drift apart. They must not: a
// resume re-enters exploration, so it queries the warehouse and reads the
// schema index exactly as a fresh run does, and a resume path that skipped
// these checks would be a way to run discovery against a project the normal
// route refuses.
//
// Returns a *discoverytrigger.ConflictError (HTTP 409) naming what is wrong,
// or nil when the project may run.
func gateProjectForRun(p *models.Project) error {
	// Gate on the datasource set: discovery over sources that can only be
	// correlated against something else, with nothing to correlate against,
	// produces a confident restatement of what those sources' own reporting
	// already shows. That is worse than no run — it looks like analysis.
	//
	// Checked here as well as at configuration time because a project can
	// reach this state without passing through a route that refuses it: an
	// existing project predates the rule, and a datasource's provider can
	// change what it declares between one release and the next.
	if whs := p.EffectiveWarehouses(); len(whs) > 0 && !models.AnyAnchors(whs) {
		// Counted apart from the configuration refusals on purpose. Those are
		// the rule working; this one means a project REACHED a state no
		// configuration route should have allowed — it predates the rule, or a
		// provider changed what it declares between releases. A refusal here
		// is the signal that something upstream is missing a check.
		recordAnchoringRefusal(telemetry.AnchoringAtDiscoveryRun, p.ID, whs)
		return &discoverytrigger.ConflictError{Message: "this project has no data source that can carry an analysis on its own — discovery would only restate what those sources already report; add a system-of-record data source first"}
	}

	// Gate on lifecycle state. Discovery is only valid for projects
	// in the ready (or legacy-empty) state. Plugins may transition
	// projects into their own opaque states (e.g. while a
	// long-running setup flow is in progress) and own the
	// transition back to ready — discovery must refuse to run while
	// those states are active even though the schema index might
	// already be ready. A direct API call from a stale dashboard
	// or curl that bypassed the UI gate must not be able to start
	// the agent.
	if effectiveState := p.EffectiveState(); effectiveState != models.ProjectStateReady {
		return &discoverytrigger.ConflictError{Message: "project is in state \"" + effectiveState + "\" — discovery cannot run until the managing plugin transitions it to \"" + models.ProjectStateReady + "\""}
	}

	// Gate on schema-index lifecycle: discovery requires a ready
	// index. Empty status means the project was created before
	// schema indexing shipped and never migrated — treat it the
	// same as pending_indexing so the migration path kicks in on
	// first run. The dashboard polls /schema-index/status to tell
	// the user what to do next.
	switch p.SchemaIndexStatus {
	case models.SchemaIndexStatusReady:
		// ok — proceed
	case models.SchemaIndexStatusPendingIndexing, models.SchemaIndexStatusIndexing:
		return &discoverytrigger.ConflictError{Message: "schema index is not ready yet — poll /api/v1/projects/" + p.ID + "/schema-index/status"}
	case models.SchemaIndexStatusFailed:
		return &discoverytrigger.ConflictError{Message: "schema indexing failed: " + p.SchemaIndexError + " — click Retry indexing in project settings"}
	case models.SchemaIndexStatusNeedsReindex:
		return &discoverytrigger.ConflictError{Message: "schema cache was cleared; re-indexing is required before discovery — trigger POST /api/v1/projects/" + p.ID + "/reindex"}
	case models.SchemaIndexStatusCancelled:
		return &discoverytrigger.ConflictError{Message: "previous schema-indexing run was cancelled — trigger POST /api/v1/projects/" + p.ID + "/reindex to rebuild"}
	default:
		// empty status — pre-existing project not yet migrated
		return &discoverytrigger.ConflictError{Message: "project has not been indexed yet — trigger POST /api/v1/projects/" + p.ID + "/reindex first"}
	}
	return nil
}

// checkRequestedAreas refuses a selective run whose requested area ids name
// nothing this project can execute.
//
// A run's areas come from the project's own prompts.analysis_areas, not from
// its domain pack: the agent builds its list from there, drops every area
// switched off, and then narrows what is left to the requested ids. So a
// request naming only ids the project does not have enabled — an area switched
// off on the playbook, a custom area since deleted, a pack area this project
// never had — leaves the analysis phase iterating an empty list. The run
// reserves a concurrency slot, spawns an agent, costs a metered credit and
// reaches "completed" having analysed nothing, which reads as a result rather
// than as a rejected request.
//
// Refused only when NOTHING matches. A request naming one enabled area and one
// disabled one still has work to do, and the agent runs the part that matched;
// rejecting that would be a stricter contract than the endpoint has ever had.
//
// An empty request is not selective — it means every enabled area — so it
// passes untouched.
//
// Returns a *discoverytrigger.InvalidParamsError (HTTP 400) naming what the
// project can run, or nil.
func checkRequestedAreas(p *models.Project, requested []string) error {
	if len(requested) == 0 {
		return nil
	}
	enabled := p.Prompts.EnabledAnalysisAreaIDs()
	runnable := make(map[string]struct{}, len(enabled))
	for _, id := range enabled {
		runnable[id] = struct{}{}
	}
	for _, id := range requested {
		if _, ok := runnable[id]; ok {
			return nil
		}
	}
	if len(enabled) == 0 {
		return &discoverytrigger.InvalidParamsError{Message: "this project has no analysis area enabled, so a selective run has nothing to analyse — enable one on its playbook (PUT /api/v1/projects/" + p.ID + "/prompts) first"}
	}
	// The ids the project offers, rather than the ids that were asked for: the
	// caller already knows what it sent, and this is the list it needs to pick
	// from. It is bounded by the project's own playbook.
	return &discoverytrigger.InvalidParamsError{Message: "none of the requested analysis areas is enabled on this project; it can run: " + strings.Join(enabled, ", ") + " — or omit \"areas\" to run them all"}
}

// cancelReservedRun releases the run id StartRun reserved before the overlap
// check, for a start that is being refused after it.
//
// Detached from the request, for the reason withCleanup exists. A run left
// `pending` is the worse outcome by far — it is not terminal, so it is not
// resumable, and it counts as active for the very overlap check this one
// just lost, so it blocks every new run for the project until the API
// restarts and its startup sweep clears it. The request context is the one
// thing that cannot be trusted to carry that write: a cancelled context is
// itself a way the overlap read fails, so the branch that most needs this
// cleanup is the branch whose context is already dead.
//
// Best effort beyond that: the refusal is the answer the caller needs, and
// failing to tidy up must not change it.
func (h *DiscoveriesHandler) cancelReservedRun(ctx context.Context, runID string) {
	withCleanup(ctx, func(ctx context.Context) {
		if err := h.runRepo.Cancel(ctx, runID); err != nil {
			apilog.WithFields(apilog.Fields{"run_id": runID, "error": err.Error()}).
				Warn("failed to release the run id reserved before the overlap check; it stays pending and blocks the project until the API restarts")
		}
	})
}

// StartRun performs a discovery-run trigger: lifecycle/schema-index
// gating, run-record reservation, plan-policy enforcement, and agent
// spawn. It is the single implementation shared by the HTTP endpoint
// (TriggerDiscovery) and in-process callers reaching it through
// apiserver.TriggerDiscovery (registered via discoverytrigger.Register).
//
// On rejection it returns one of the discoverytrigger typed errors
// (ErrProjectNotFound, *ConflictError, *AlreadyRunningError,
// *InvalidParamsError), a *policy.PolicyError for plan denials, or a
// generic wrapped error for infrastructure failures.
func (h *DiscoveriesHandler) StartRun(ctx context.Context, opts discoverytrigger.Options) (discoverytrigger.Result, error) {
	p, err := h.projectRepo.GetByID(ctx, opts.ProjectID)
	if err != nil {
		// A lookup failure (e.g. a transient Mongo error) is distinct from
		// a genuinely missing project: return it as a generic error so
		// callers don't treat an infrastructure blip as a confirmed
		// deletion. ErrProjectNotFound is reserved for p == nil.
		return discoverytrigger.Result{}, fmt.Errorf("look up project: %w", err)
	}
	if p == nil {
		return discoverytrigger.Result{}, discoverytrigger.ErrProjectNotFound
	}

	// Every gate a run must clear. Shared with the resume path, which
	// re-enters exploration and so needs exactly the same guarantees — a
	// resumed run that re-queries a warehouse whose schema index was
	// cleared in the meantime would be worse than one that never started.
	if err := gateProjectForRun(p); err != nil {
		return discoverytrigger.Result{}, err
	}

	// Gate on the per-layer LLM configuration (#407). A project that has
	// never been configured for per-layer models is refused and the user is
	// sent to settings, where the values arrive pre-filled from the fields
	// the project already has — so it is a review, not a seventeen-row
	// data-entry exercise.
	//
	// Last of the preconditions on purpose: an un-indexed or
	// plugin-parked project keeps the more specific message it has always
	// given, and this one is what a ready, indexed project is told.
	//
	// This is the SHARED trigger seam (discoverytrigger.Register), so the
	// manual run button, the API and SCHEDULED runs all hit this one check.
	// A schedule therefore fails until someone makes that visit, which is
	// deliberate: it is how the house already treats a not-ready schema
	// index, and the alternative — running once on a configuration nobody
	// reviewed — is a second code path with no reviewer. Nobody is present
	// to read a redirect on a scheduled run, so the conflict message names
	// the settings route and the run-history row carries this reason rather
	// than a bare failure.
	//
	// Managed deployments are never gated: there is no AI configuration
	// surface there and nothing for a user to define.
	if !managedai.Enabled() && !p.LLMConfigured() {
		return discoverytrigger.Result{}, &discoverytrigger.ConflictError{Message: "this project's LLM models have not been configured — open project settings at /projects/" + opts.ProjectID + "/settings#ai, review the connection and the default model, and save"}
	}

	// Request-parameter validation starts here, after every precondition on
	// the project itself: a project that cannot run at all should be told that
	// rather than be told its area list is wrong.
	if err := checkRequestedAreas(p, opts.Areas); err != nil {
		return discoverytrigger.Result{}, err
	}

	// An effort level (cloud's customer-facing intensity) resolves to a
	// max_steps budget that takes precedence over a raw MaxSteps — cloud never
	// exposes step counts. Self-hosted callers may still pass MaxSteps.
	if opts.Effort != "" {
		steps, ok := policy.StepsForEffort(opts.Effort)
		if !ok {
			return discoverytrigger.Result{}, &discoverytrigger.InvalidParamsError{Message: "invalid effort level: " + opts.Effort}
		}
		opts.MaxSteps = steps
	}

	// Resolve MaxSteps for the min-steps default computation below. The
	// agent CLI enforces its own default (100) when zero reaches it, so we
	// mirror that here to keep the on-the-wire default and the computed
	// min-steps default consistent.
	effectiveMaxSteps := opts.MaxSteps
	if effectiveMaxSteps <= 0 {
		effectiveMaxSteps = 100
	}

	// Compute MinSteps.
	// Omitted → default = floor(0.6 * max_steps). Reasoning-model discoveries
	// (Qwen3, DeepSeek-R1, GPT-OSS on Bedrock) terminated in 2-18 steps
	// before the min-steps floor existed; 60% is a conservative baseline
	// that still leaves headroom for genuinely short runs.
	// Explicit zero → user disabled the floor; forward as 0.
	// Negative or > max_steps → reject.
	var minSteps int
	if opts.MinSteps == nil {
		minSteps = (effectiveMaxSteps * 6) / 10
	} else {
		minSteps = *opts.MinSteps
		if minSteps < 0 {
			return discoverytrigger.Result{}, &discoverytrigger.InvalidParamsError{Message: "min_steps must be >= 0"}
		}
		if minSteps > effectiveMaxSteps {
			return discoverytrigger.Result{}, &discoverytrigger.InvalidParamsError{Message: fmt.Sprintf("min_steps (%d) cannot exceed max_steps (%d)", minSteps, effectiveMaxSteps)}
		}
	}

	// Create a run record first — we need a stable runID for the policy
	// reservation and the repo-level "already running" invariant is
	// re-enforced here (Create only returns an ID; race is closed by
	// the policy reservation on cloud and by the runRepo uniqueness on
	// self-hosted).
	source := opts.Source
	if source == "" {
		source = "manual"
	}

	// The run's own parameters go on the document. Nothing recorded them
	// before, so a resumed run spawned from the document alone would have
	// silently taken the agent's defaults instead of the budget chosen here.
	runID, err := h.runRepo.Create(ctx, opts.ProjectID, models.RunParams{
		MaxSteps: opts.MaxSteps,
		MinSteps: minSteps,
		Areas:    opts.Areas,
		Effort:   opts.Effort,
		Source:   source,
	})
	if err != nil {
		return discoverytrigger.Result{}, fmt.Errorf("failed to create run: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"project_id": opts.ProjectID, "run_id": runID, "trigger_source": source,
	}).Info("Starting discovery run")

	// Plan-gate: concurrent-runs-per-project AND runs-per-period. The
	// self-hosted NoopChecker allows everything; the cloud plugin
	// atomically reserves both counters in a single round-trip. On
	// self-hosted we also keep the repo-level "already running" check
	// below so the OSS UX does not regress.
	//
	// The repo-level overlap check also runs when the caller sets
	// SkipIfRunning (the scheduler), because not every registered checker
	// enforces per-project concurrency: the enterprise LicenseChecker is
	// advisory and returns success, so without this an in-process trigger
	// would have no overlap guarantee at all. Cloud's manual path leaves
	// SkipIfRunning false and relies on its atomic reservation, so this
	// adds no extra query (and no 1-per-project cap) there.
	ck := policy.GetChecker()
	_, isNoop := ck.(policy.NoopChecker)
	if opts.SkipIfRunning || isNoop {
		// The exclusion goes in the QUERY, not in a comparison afterwards.
		// The run id above is already a `pending` document, so by now TWO
		// documents satisfy the overlap predicate and an unsorted read may
		// hand back either. When it handed back our own reservation, a
		// post-hoc `running.ID != runID` was false, the guard concluded
		// nothing else was running, and a second agent started on a project
		// that already had one — two full runs, both to completion, on a
		// trigger that explicitly asked to be skipped. Sorting would only
		// have decided WHICH document came back, so it fixes nothing here:
		// the question has to be asked as "is anything ELSE active".
		//
		// What this does NOT make atomic, as an accepted limit: reserve and
		// check are still two writes, so in the window where both
		// reservations land before either read, two simultaneous triggers
		// each see the other and both stand down, leaving an idle project.
		// Every other interleaving picks a single winner. That is the
		// conservative side of the trade and the one this guard exists to
		// take — a loud, free refusal a retry clears, in place of two full
		// runs on one project — and it is how the invariant is already paid
		// for one function down, where the resume re-check settles for "at
		// least one of the two sees the other". Single-winner admission
		// means atomic admission (a unique partial index over active runs,
		// or admission by findOneAndUpdate), which changes how every
		// deployment admits runs: #668.
		running, err := h.runRepo.GetOtherRunningByProject(ctx, opts.ProjectID, runID)
		if err != nil {
			// Fail closed, as the resume path does for the same read. Under
			// the no-op checker this is the ONLY bound on per-project
			// concurrency, so "I could not tell" has to mean "do not
			// start": swallowing the error buys a duplicate run of the
			// entire LLM workload to find out what the read would have said.
			h.cancelReservedRun(ctx, runID)
			return discoverytrigger.Result{}, fmt.Errorf("failed to check for a competing run: %w", err)
		}
		if running != nil {
			h.cancelReservedRun(ctx, runID)
			return discoverytrigger.Result{}, &discoverytrigger.AlreadyRunningError{RunID: running.ID}
		}
	}

	res, err := ck.CheckStartDiscoveryRun(ctx, "", opts.ProjectID, runID)
	if err != nil {
		if failErr := h.runRepo.Fail(ctx, runID, "plan denied: "+err.Error()); failErr != nil {
			apilog.WithError(failErr).Warn("failed to mark policy-denied run as failed")
		}
		// Return the (policy) error verbatim so the HTTP adapter can
		// render the structured upgrade body via writePolicyError.
		return discoverytrigger.Result{}, err
	}

	reservationID := ""
	if res != nil {
		reservationID = res.ID
	}
	if reservationID != "" {
		if err := h.runRepo.SetPolicyReservationID(ctx, runID, reservationID); err != nil {
			apilog.WithError(err).Warn("failed to persist policy reservation id on run; cancel/crash recovery will fall through to sweeper")
		}
	}

	// Meter the run at its effort price. Free on self-hosted (no metering
	// checker); on cloud this debits the plan's credit balance and blocks
	// (typed *PolicyError → HTTP 402) when it is exhausted. The runID is the
	// idempotency + refund handle. On a block, roll back the cap reservation
	// and fail the run so nothing is left half-reserved.
	// Metering prices discovery by effort; default to medium when the caller
	// didn't pick one (a cloud client always sends an effort, but this keeps
	// the debit well-formed regardless). No-op on self-hosted.
	chargeEffort := opts.Effort
	if chargeEffort == "" {
		chargeEffort = policy.DefaultEffort
	}
	if _, err := policy.ChargeIfMetered(ctx, "", policy.Operation{
		Name:      policy.OpDiscoveryRun,
		Effort:    chargeEffort,
		Reference: runID,
	}); err != nil {
		if reservationID != "" {
			if relErr := ck.Release(ctx, reservationID); relErr != nil {
				apilog.WithError(relErr).Warn("failed to release reservation after metering block")
			}
		}
		if failErr := h.runRepo.Fail(ctx, runID, "metering denied: "+err.Error()); failErr != nil {
			apilog.WithError(failErr).Warn("failed to mark metering-denied run as failed")
		}
		return discoverytrigger.Result{}, err
	}

	// Spawn the agent via the configured runner (subprocess, docker, or K8s Job)
	runErr := h.agentRunner.Run(ctx, runner.RunOptions{
		ProjectID: opts.ProjectID,
		RunID:     runID,
		Areas:     opts.Areas,
		MaxSteps:  opts.MaxSteps,
		MinSteps:  minSteps,
		OnFailure: func(failedRunID string, errMsg string) {
			apilog.WithFields(apilog.Fields{
				"run_id": failedRunID, "error": errMsg,
			}).Error("Agent failed — updating run status")
			// Guarded on the attempt this callback belongs to. The watcher
			// behind it outlives its attempt, so once a run can be resumed
			// an unguarded Fail here could mark a LIVE resumed attempt
			// failed on behalf of the dead one. A fresh run is attempt 1.
			//
			// The guard governs the STATUS WRITE only; the reservation is
			// confirmed either way. A write that does not apply says
			// nothing about whether the run is over — the ordinary case is
			// that the agent wrote its own `failed` before the watcher
			// noticed the dead workload, so `applied` is false and the run
			// is very much finished. Returning here would hold the
			// concurrent-run slot until the periodic confirmer repaired it,
			// which on cloud means an ordinary in-agent failure temporarily
			// blocking the project's next run.
			//
			// In the one case where the attempt really has moved on, the
			// resume that moved it already confirmed this same reservation,
			// so confirming again is a duplicate the control plane already
			// tolerates — the background confirmer does exactly that — and
			// both outcomes are a failure, so the aggregate does not change.
			if applied, err := h.runRepo.FailAttempt(context.Background(), failedRunID, 1, errMsg); err != nil {
				apilog.WithError(err).Error("failed to mark run as failed")
			} else if !applied {
				apilog.WithFields(apilog.Fields{
					"run_id": failedRunID, "attempt": 1,
				}).Info("failure callback did not change the run status; it is already terminal or on a later attempt")
			}
			if reservationID != "" {
				if err := policy.GetChecker().ConfirmDiscoveryRunEnded(context.Background(), reservationID, policy.RunOutcome{
					Status:  "failure",
					EndedAt: time.Now().UTC(),
					Error:   errMsg,
				}); err != nil {
					apilog.WithError(err).Warn("failed to confirm run ended to policy checker")
				}
			}
		},
	})
	if runErr != nil {
		// Detached from the request for the reason the resume path detaches
		// its post-flip writes: the run document already exists, so a
		// client that disconnected while the spawn was failing would
		// otherwise leave it `pending` for ever — not terminal, so not
		// resumable, and blocking the project's concurrency until the API
		// restarts. The refund and the reservation release are on the same
		// context because they are the same kind of write: owed to the
		// operator whether or not anyone is still holding the connection.
		//
		// Pre-existing rather than introduced here, and fixed alongside the
		// resume path because it is the identical hole one function over.
		withCleanup(ctx, func(ctx context.Context) {
			if err := h.runRepo.Fail(ctx, runID, "failed to start: "+runErr.Error()); err != nil {
				apilog.WithError(err).Error("failed to mark run as failed")
			}
		})
		// The agent never launched — a defined SYSTEM failure, so refund the
		// run's metered charge (no-op on self-hosted / when nothing was
		// charged; idempotent on cloud). Its own budget: a slow Fail above
		// must not cost the operator the refund.
		withCleanup(ctx, func(ctx context.Context) { policy.RefundIfMetered(ctx, "", runID) })
		if reservationID != "" {
			withCleanup(ctx, func(ctx context.Context) {
				if relErr := ck.Release(ctx, reservationID); relErr != nil {
					apilog.WithError(relErr).Warn("failed to release discovery-run reservation after agent spawn failed")
				} else if err := h.runRepo.ClearPolicyReservationID(ctx, runID); err != nil {
					apilog.WithError(err).Warn("released discovery-run reservation after agent spawn failed, but failed to clear persisted reservation id on run (post-completion confirmer will retry Confirm on an already-Released reservation until the doc TTLs)")
				}
			})
		}
		return discoverytrigger.Result{}, fmt.Errorf("failed to start agent: %w", runErr)
	}

	return discoverytrigger.Result{RunID: runID, Status: "started"}, nil
}

// GetStatus returns the live discovery status for a project.
// GET /api/v1/projects/{id}/status
func (h *DiscoveriesHandler) GetStatus(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")

	p, err := h.projectRepo.GetByID(r.Context(), projectID)
	if err != nil || p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	// Get the latest run (for live status).
	//
	// The error is NOT swallowed. It used to be, and a 200 with no `run` then
	// meant two different things: this project has no run, or the run query
	// failed. The dashboard now clears its panel on the first — it has to, or
	// a discarded run's panel never goes away — so conflating them let a
	// transient Mongo error wipe a LIVE run off the page, and a terminal
	// panel is not polled, so Progress and Cancel would not come back when
	// the database did.
	//
	// Not-found comes back as nil, nil, so any error here is a real one.
	latestRun, err := h.runRepo.GetLatestByProject(r.Context(), projectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read the project's current run: "+err.Error())
		return
	}

	status := map[string]interface{}{
		"project_id": projectID,
	}

	if latestRun != nil {
		status["run"] = latestRun
	}

	// Also include latest completed discovery stats. Display-only, so a failure
	// to read them leaves them out rather than failing the run status with
	// them: a caller polling for the run must not lose a good answer about it
	// to a figure it does not act on.
	latest, _ := h.repo.GetLatest(r.Context(), projectID)
	if latest != nil {
		status["last_discovery"] = map[string]interface{}{
			"date":           latest.DiscoveryDate,
			"insights_count": len(latest.Insights),
			"total_steps":    latest.TotalSteps,
		}
	}

	writeJSON(w, http.StatusOK, status)
}

// GetRun returns a specific discovery run by ID.
// GET /api/v1/runs/{runId}
func (h *DiscoveriesHandler) GetRun(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")

	run, err := h.runRepo.GetByID(r.Context(), runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}

	writeJSON(w, http.StatusOK, run)
}

// cleanupTimeout bounds a detached tail-end write. Generous enough for a
// Mongo round-trip under load, short enough that a wedged control plane
// cannot pin a goroutine indefinitely.
//
// A var rather than a const only so tests can shrink it; nothing in
// production reassigns it.
var cleanupTimeout = 30 * time.Second

// cleanupContext detaches a request's tail-end writes from the request's own
// cancellation, the way the orchestrator's persistContext does for the
// agent's.
//
// net/http cancels the request context the moment a client disconnects, and
// some of this handler's writes are what put a run back into a state anyone
// can act on. Running those on the request context means a browser tab
// closing at the wrong moment decides whether a run is recoverable: the
// stand-down never lands, and the run sits `running` with no agent behind
// it — not terminal, so not resumable, and visible to the concurrency check
// that then blocks every new run for the project until the API restarts and
// its startup sweep clears it.
//
// Deliberately NOT used for the spawn itself. A client that disconnected is
// not waiting for a 202, so standing the attempt down is the least
// surprising outcome and leaves the run resumable; detaching the spawn would
// instead launch a run nobody is listening for, which is a behaviour change
// rather than a fix.
func cleanupContext(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(parent), cleanupTimeout)
}

// withCleanup runs one tail-end operation on its own detached, freshly
// budgeted context.
//
// Per operation, not per block: a shared deadline lets the first slow call
// eat the allowance of everything after it, and what comes after is usually
// the write that recovers from the slow one. Each call gets its own 30s
// because each is independently worth that wait.
func withCleanup(parent context.Context, fn func(ctx context.Context)) {
	ctx, cancel := cleanupContext(parent)
	defer cancel()
	fn(ctx)
}

// standDownResume puts a resumed attempt back to `failed` after the flip has
// landed but before any agent was spawned for it.
//
// Recorded as a real failure rather than rolled back silently: the run gets
// an accurate reason, its checkpoints are untouched so it stays resumable,
// and the attempt counter keeps its increment — which is correct, because
// this attempt happened and it did not start. A failure to write that is
// logged and nothing more; the caller is already returning an error, and
// the run is no worse off than before the flip.
func (h *DiscoveriesHandler) standDownResume(parent context.Context, runID string, attempt int, reason string) {
	// Its own budget, never a caller's leftovers. This function exists to
	// make one write land, and the commonest reason it is called is that
	// something else just timed out — so sharing that deadline would mean
	// the stand-down fails exactly when it is needed most, leaving the run
	// `running` with no agent behind it. cleanupContext strips the parent's
	// deadline along with its cancellation, so an exhausted one in gets a
	// fresh one out.
	ctx, cancel := cleanupContext(parent)
	defer cancel()

	if _, err := h.runRepo.FailAttempt(ctx, runID, attempt, reason); err != nil {
		apilog.WithFields(apilog.Fields{
			"run_id": runID, "attempt": attempt, "error": err.Error(),
		}).Error("failed to stand down a resume that did not start")
	}
}

// ResumeRun restarts a failed discovery run from its last exploration
// checkpoint, re-entering the SAME run id.
// POST /api/v1/runs/{runId}/resume
//
// Exploration is where a discovery run's cost sits — N agentic LLM calls and
// N warehouse queries — and before checkpointing existed a process that died
// anywhere before the persistence tail lost all of it with no way back in.
// This is the way back in: the agent replays the steps already executed and
// continues from the next one, and a run that died after exploration
// finished goes straight to analysis without a single query.
//
// Nothing here meters, charges, refunds, or opens a policy reservation, and
// that is a design decision rather than an omission:
//
//   - The run's metered charge is keyed on its runID, and a resume re-enters
//     the same runID. So resume is free BY CONSTRUCTION; there is no second
//     debit to suppress and no refund path to leak through.
//   - Opening a CheckStartDiscoveryRun reservation would consume another
//     runs-per-period slot, which is a hidden charge for work already paid
//     for. The per-project concurrency invariant is instead enforced at the
//     repository level below, unconditionally.
//
// The cost of that choice, stated plainly because it is not fully closable
// from this side: a resumed run holds NO reservation, so it is invisible to
// anything that enforces concurrency through reservations. The repo-level
// check below (and its re-check after the flip) catches a competing run that
// is already visible, which covers resume-versus-resume and the self-hosted
// path. It does not serialise a resume against a FRESH trigger on a
// deployment whose per-project concurrency is governed by the reservation
// rather than by that check — the fresh trigger's reservation has nothing to
// see.
//
// Closing it needs a CheckResumeDiscoveryRun on the policy checker that
// reserves concurrency WITHOUT consuming a runs-per-period slot — a new seam
// in a shared interface, and a pricing decision, because it would make a
// resume refusable on plan grounds for a run that is already paid for.
//
// Revisited with the v4 operator-Pause increment (#508) and deliberately left
// as it stands: pause adds one more case — a paused run keeps the reservation
// its first attempt opened, because it is not terminal — without changing the
// trade. Tracked as #517, which also has the two questions the decision needs
// to answer. `attempt` is persisted so a future per-attempt price can key on
// runID:attempt rather than silently no-op'ing against the original charge,
// and the seam above is where it goes.
func (h *DiscoveriesHandler) ResumeRun(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	ctx := r.Context()

	run, err := h.runRepo.GetByID(ctx, runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}

	// `failed` and `paused` are the resumable statuses, and the message says
	// what the run actually is so a stale dashboard's user is not left
	// guessing. `cancelled` is a deliberate hard kill and stays terminal.
	//
	// `paused` needs no second entry point, which is the economy of operator
	// pause (#508): a cooperatively stopped run is a crashed run that stopped
	// tidily, so it re-enters by exactly the path crash recovery already uses
	// — same flip, same replay, same fences.
	if run.Status != "failed" && run.Status != models.RunStatusPaused {
		writeError(w, http.StatusConflict, "run is not resumable (status: "+run.Status+") — only a failed or paused run can be resumed")
		return
	}

	p, err := h.projectRepo.GetByID(ctx, run.ProjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to look up project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}
	// Canonical from here on, for the reason DiscardRun gives at its own
	// assignment: this route mixes two kinds of key. ObjectIDFromHex accepts
	// uppercase hex, so GetByID resolved "6AD0…" above — while the checkpoint
	// collections keyed by run_id as a STRING hold the lowercase form
	// oid.Hex() produces. Left as the path gave it, ResumeState would compare
	// an uppercase id against lowercase rows, find no checkpoints, answer 409
	// "no checkpoint to resume from" and then CLEAR last_checkpoint_step on
	// the real run — taking away the Resume action the operator could see,
	// for a run that was perfectly resumable.
	runID = run.ID

	// Authorise against the run's PROJECT, the same way DiscardRun does and
	// for a sharper reason: this route is outside ProjectACLMiddleware (it is
	// keyed by run id, not project id), and the readiness gate below says
	// nothing about who is asking. A resume launches an agent that runs the
	// project's queries with the project's warehouse and LLM credentials, so
	// without this a member the project excludes through AllowedRoles can
	// spend and read on a project it cannot open.
	//
	// Safe where auth is disabled: NoAuthProvider injects an admin principal,
	// and CanAccessProject admits admin outright.
	if principal, ok := auth.FromContext(ctx); !ok || !auth.CanAccessProject(principal, p.OrgID, p.AllowedRoles) {
		writeError(w, http.StatusForbidden, "you do not have access to this run's project")
		return
	}

	// The same preconditions a fresh run must clear. A resume re-enters
	// exploration, so it needs them all — notably a ready schema index.
	if gateErr := gateProjectForRun(p); gateErr != nil {
		writeError(w, http.StatusConflict, gateErr.Error())
		return
	}

	// Nothing to resume from is a real answer, not a bug: checkpoints are
	// bounded by DISCOVERY_CHECKPOINT_RETENTION, and a run that died before
	// its first step never wrote one.
	if h.checkpointRepo == nil {
		writeError(w, http.StatusConflict, "no checkpoint to resume from — checkpointing is not available in this deployment")
		return
	}
	prefixLen, explorationComplete, err := h.checkpointRepo.ResumeState(ctx, runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read checkpoints: "+err.Error())
		return
	}
	if prefixLen == 0 && !explorationComplete {
		// Take the button away on the way out. The marker the dashboard
		// gates Resume on outlives the rows it describes — checkpoints are
		// bounded by DISCOVERY_CHECKPOINT_RETENTION — so leaving it would
		// keep offering a resume that can only ever return this same 409.
		// Best-effort: the refusal is the answer the operator needs, and
		// failing to tidy up must not turn it into a 500.
		if err := h.runRepo.ClearExplorationCheckpointMarker(ctx, runID); err != nil {
			apilog.WithFields(apilog.Fields{"run_id": runID, "error": err.Error()}).
				Warn("refused a resume with no checkpoints but could not clear the run's checkpoint marker; the dashboard will keep offering Resume until the run is replaced")
		}
		writeError(w, http.StatusConflict, "no checkpoint to resume from — it expired or was never written; start a new run instead")
		return
	}

	// One active run per project. Applied unconditionally here, rather than
	// only under the self-hosted no-op checker as the start path does,
	// because resume opens no policy reservation — so this is the only thing
	// bounding concurrency for the project.
	running, err := h.runRepo.GetOtherRunningByProject(ctx, run.ProjectID, runID)
	if err != nil {
		// Fail closed. Nothing has been mutated yet, so refusing costs the
		// operator a retry; proceeding would spend a whole run to find out.
		writeError(w, http.StatusInternalServerError, "failed to check for a competing run: "+err.Error())
		return
	}
	if running != nil {
		// writeError, not writeJSON: the dashboard's request helper reads
		// only the top-level `error` on a non-2xx, so a body under `data`
		// would surface as a bare "API error: 409" and lose the one detail
		// that makes this actionable — which run is in the way.
		writeError(w, http.StatusConflict,
			"a discovery run is already in progress for this project (run "+running.ID+")")
		return
	}

	// The atomic flip. Its filter is the race guard: a double-clicked Resume
	// matches nothing the second time, so two agents can never be spawned
	// onto one run.
	resumed, err := h.runRepo.BeginResume(ctx, runID)
	if err != nil {
		if errors.Is(err, database.ErrNoResumableRun) {
			writeError(w, http.StatusConflict, "run is no longer resumable — another request got there first")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to begin resume: "+err.Error())
		return
	}

	// Past the flip the run is `running`, so everything that can put it back
	// runs detached from the request — see cleanupContext. Before the flip
	// nothing had been mutated and a cancelled request simply left the run
	// alone, which is why this starts here and not at the top.
	//
	// One budget PER operation, deliberately, rather than one shared across
	// them: a shared deadline makes the first slow call eat the allowance of
	// the write that is supposed to recover from it.

	// Preserve when the attempt holding any lingering reservation stopped,
	// BEFORE anything below can return.
	//
	// `run` is still the pre-flip document, so its timestamps are that
	// attempt's. The moment the flip landed they stopped being recoverable
	// from the stored run: BeginResume moved last_resumed_at to now, and a
	// stand-down below moves completed_at to now as well — so both of the
	// fields ReservationOwnerEndedAt falls back to end up describing THIS
	// request rather than the attempt whose reservation is still open.
	//
	// 1447806 stamped this inside the reservation block further down, which
	// every stand-down path returns before reaching. A resume that aborted
	// on the concurrency re-check therefore left the run failed, on a bumped
	// attempt, with an unstamped reservation — and the background confirmer
	// later closed attempt 1's reservation at the aborted resume's time,
	// inflating its duration by however long the run had been sitting
	// failed.
	//
	// Best-effort and write-once: a failure costs precision on an edge case,
	// and a later resume cannot overwrite what this one recorded.
	var ownerEndedAt time.Time
	if run.PolicyReservationID != "" {
		ownerEndedAt = run.ReservationOwnerEndedAt()
		stampCtx, cancelStamp := cleanupContext(ctx)
		if err := h.runRepo.StampReservationOwnerEndedAt(stampCtx, runID, ownerEndedAt); err != nil {
			apilog.WithError(err).Warn("could not preserve the superseded attempt's end time; a later close of its reservation may report a less precise one")
		}
		cancelStamp()
	}

	// Re-check for a competing run now that this one is visibly `running`.
	//
	// The check above the flip is a pre-check, and two requests can both pass
	// it before either write is visible — a resume and a fresh trigger, say,
	// which do not serialise against each other at all: the fresh trigger's
	// plan reservation does not see a resume, because resume opens none.
	// Re-checking after the flip means at least one of the two sees the
	// other, which is what the one-active-run-per-project invariant needs.
	//
	// Excluding this run explicitly: it is `running` now, so a query that did
	// not exclude it could hand it back and report no competitor.
	//
	// An ERROR stands the attempt down just as losing the race does, rather
	// than being swallowed into "no competitor". This check is the ONLY
	// thing bounding concurrency for a resume — no reservation is opened, so
	// nothing sits behind it — which makes "I could not tell" equivalent to
	// "do not start". Both stand-downs are mild: see standDownResume.
	recheckCtx, cancelRecheck := cleanupContext(ctx)
	running, err = h.runRepo.GetOtherRunningByProject(recheckCtx, run.ProjectID, runID)
	cancelRecheck()
	if err != nil {
		h.standDownResume(ctx, runID, resumed.Attempt,
			"resume aborted: could not verify that no other discovery run is active for this project")
		writeError(w, http.StatusInternalServerError, "failed to check for a competing run: "+err.Error())
		return
	}
	if running != nil {
		h.standDownResume(ctx, runID, resumed.Attempt,
			"resume aborted: another discovery run for this project started at the same time")
		writeError(w, http.StatusConflict,
			"a discovery run is already in progress for this project (run "+running.ID+")")
		return
	}

	apilog.WithFields(apilog.Fields{
		"project_id": run.ProjectID, "run_id": runID,
		"attempt": resumed.Attempt, "replayable_steps": prefixLen,
		"exploration_complete": explorationComplete,
	}).Info("Resuming discovery run")

	// End the previous attempt's plan reservation.
	//
	// Confirm rather than Release: the period counter was consumed when the
	// run started and a resume does not refund it — the concurrent-runs
	// counter is what needs to come down. It has to be ended at all because
	// resume opens NO reservation of its own: left in place, the resumed
	// attempt would be reported against one it never made, by the
	// post-completion confirmer, with its own outcome.
	//
	// Confirm FIRST, then clear the id — never the other way round. The id is
	// the only handle anyone has on the reservation, so clearing it before
	// the confirm lands would turn a crash in between into a leaked
	// concurrent-run slot with nothing left to reconcile from. Same order
	// StartRun uses for Release.
	//
	// Both halves are best-effort: a reservation that cannot be ended is an
	// accounting problem for the control plane, and refusing to resume the
	// run over it would be the wrong trade. Leaving the id in place on
	// failure is deliberate — the background confirmer retries from it.
	if run.PolicyReservationID != "" {
		resCtx, cancelRes := cleanupContext(ctx)
		defer cancelRes()

		// ownerEndedAt was computed and preserved right after the flip, above
		// — before any stand-down path could return without it. Reused here
		// rather than re-derived, because by now the stored document's own
		// timestamps may have moved on.
		if err := policy.GetChecker().ConfirmDiscoveryRunEnded(resCtx, run.PolicyReservationID, policy.RunOutcome{
			Status: "failure",
			// Not `now`. This reservation's attempt stopped before this
			// request: the failed attempt stopped when it failed, and on a
			// second resume whose earlier confirm failed, the lingering id
			// belongs to an attempt the EARLIER resume superseded. Either
			// way the gap can be hours of accounting for work that was not
			// running. `run` is the pre-flip document, so its timestamps are
			// that attempt's, and this is the same source the cancel handler
			// and the background confirmer read.
			EndedAt: ownerEndedAt,
			Error:   models.SupersededByResumeReason,
		}); err != nil {
			apilog.WithError(err).Warn("failed to confirm the superseded attempt's reservation; leaving its id on the run so the confirmer can retry")
		} else if err := h.runRepo.ClearPolicyReservationID(resCtx, runID); err != nil {
			apilog.WithError(err).Warn("confirmed the superseded attempt's reservation but failed to clear its id; the confirmer will retry an already-confirmed reservation until the run ages out")
		}
	}

	// Replay the run's OWN parameters, not the current defaults. Runs
	// created before these were persisted read as zero, which the agent
	// resolves to its documented defaults — the same thing that happens
	// today for a run whose parameters were never recorded anywhere.
	// Captured for the failure callback below, which may fire long after
	// this attempt has been superseded by another resume.
	attempt := resumed.Attempt
	runErr := h.agentRunner.Run(ctx, runner.RunOptions{
		ProjectID: run.ProjectID,
		RunID:     runID,
		Areas:     resumed.Areas,
		MaxSteps:  resumed.MaxSteps,
		MinSteps:  resumed.MinSteps,
		Resume:    true,
		Attempt:   attempt,
		OnFailure: func(failedRunID string, errMsg string) {
			apilog.WithFields(apilog.Fields{
				"run_id": failedRunID, "error": errMsg, "attempt": attempt,
			}).Error("Resumed agent failed — updating run status")
			// Guarded on THIS attempt. Without it, this attempt's watcher
			// could outlive it and mark the NEXT resume failed — the same
			// race on every subsequent attempt.
			if applied, err := h.runRepo.FailAttempt(context.Background(), failedRunID, attempt, errMsg); err != nil {
				apilog.WithError(err).Error("failed to mark resumed run as failed")
			} else if !applied {
				apilog.WithFields(apilog.Fields{
					"run_id": failedRunID, "attempt": attempt,
				}).Info("ignored a failure callback for an attempt that is no longer the live one")
			}
		},
	})
	if runErr != nil {
		// Back to `failed`, which leaves the run resumable again — the
		// checkpoints are untouched, so a spawn failure costs nothing but
		// the attempt counter.
		//
		// Fenced on THIS attempt, for the same reason the OnFailure callback
		// above is: spawning is not instantaneous, and another replica's
		// startup sweep can fail this attempt while it is pending, which
		// frees the operator to resume again. An unfenced write here would
		// then match the NEWER running attempt and mark it failed while its
		// agent is working.
		failCtx, cancelFail := cleanupContext(ctx)
		defer cancelFail()
		if applied, err := h.runRepo.FailAttempt(failCtx, runID, attempt, "failed to start resume: "+runErr.Error()); err != nil {
			apilog.WithError(err).Error("failed to mark run as failed after a resume spawn failure")
		} else if !applied {
			apilog.WithFields(apilog.Fields{
				"run_id": runID, "attempt": attempt,
			}).Info("a resume spawn failed for an attempt that is no longer the live one; leaving the run to whichever attempt owns it")
		}
		writeError(w, http.StatusInternalServerError, "failed to start agent: "+runErr.Error())
		return
	}

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":  "resumed",
		"run_id":  runID,
		"attempt": resumed.Attempt,
	})
}

// defaultPauseDrainTimeout bounds how long an unhonoured pause request stands
// before it LAPSES.
//
// Generous on purpose. The unit a cooperative stop waits for is one
// exploration step — an LLM call bounded by LLM_TIMEOUT (300s by default)
// times its retry budget, plus a warehouse query — so a legitimately slow step
// must not trip this. The deadline is not a performance target; it is there so
// a request the agent can never honour (a wedged or dead process) does not
// stand indefinitely.
const defaultPauseDrainTimeout = 30 * time.Minute

// pauseDrainTimeout resolves DISCOVERY_PAUSE_DRAIN_TIMEOUT.
//
// Zero means the operator disabled the deadline: the request then stands until
// something acts on it, which is a deliberate choice for deployments that would
// rather wait out a multi-hour warehouse scan than have the request lapse. An
// unparseable or negative value falls back to the default with a warning, the
// same way the runner's own duration knobs do — a typo must not silently turn
// the deadline off.
func pauseDrainTimeout() time.Duration {
	raw := strings.TrimSpace(getEnvOrDefault("DISCOVERY_PAUSE_DRAIN_TIMEOUT", ""))
	if raw == "" {
		return defaultPauseDrainTimeout
	}
	d, err := time.ParseDuration(raw)
	switch {
	case err != nil:
		apilog.WithFields(apilog.Fields{"value": raw, "default": defaultPauseDrainTimeout.String()}).
			Warn("DISCOVERY_PAUSE_DRAIN_TIMEOUT is not a valid Go duration; using the default")
		return defaultPauseDrainTimeout
	case d < 0:
		apilog.WithFields(apilog.Fields{"value": raw, "default": defaultPauseDrainTimeout.String()}).
			Warn("DISCOVERY_PAUSE_DRAIN_TIMEOUT is negative; using the default")
		return defaultPauseDrainTimeout
	}
	return d
}

// PauseRun asks a running discovery to stop cooperatively, so it can be
// resumed later.
// POST /api/v1/runs/{runId}/pause
//
// This is the counterpart to cancel, not a variant of it. Cancel is a terminal
// hard kill: it reaps the workload, writes `cancelled` and PURGES the
// checkpoints, so a "graceful cancel" would just be the crash case with the
// recovery material deleted. Pause instead lets the run finish the step it is
// in, land that step's checkpoint, and exit on its own into `paused` — a status
// ResumeRun accepts.
//
// What this handler does is stamp a request and return. It does not signal the
// agent, call the runner, or write a status, and the reason is worth stating:
// the agent already reads its own run document at every phase boundary (v1
// built that probe so a superseded or cancelled attempt stops spending money),
// so the document IS the channel. Nothing in internal/runner changes, the
// agent needs no SIGTERM handling — it has none — and the behaviour is
// identical under subprocess, Docker and Kubernetes.
//
// Like resume, it neither meters nor charges: the run's charge is keyed on its
// runID and pausing does not start a new run. Unlike resume it closes no
// reservation either, because the run is not over — which means a paused run
// goes on holding its concurrent-run slot. That is the conservative answer (a
// resume opens no reservation of its own, so there would be nothing to
// reopen), and the broader concurrency-at-resume policy is the follow-up
// decision #508 flags rather than settles — tracked as #517.
func (h *DiscoveriesHandler) PauseRun(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	ctx := r.Context()

	run, err := h.runRepo.GetByID(ctx, runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}
	// Canonical from here on, for the reason ResumeRun, DiscardRun and
	// CancelRun each give at their own assignment: ObjectIDFromHex accepts
	// uppercase hex, so GetByID resolves an uppercased id perfectly well
	// while anything keyed on run_id as a STRING holds the lowercase form.
	// RequestPause is keyed by _id so it would work either way, but the id is
	// echoed back to the caller and logged, and two spellings of one run is
	// how the bugs in the three handlers above started.
	runID = run.ID

	p, err := h.projectRepo.GetByID(ctx, run.ProjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to look up the run's project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "the run's project no longer exists")
		return
	}
	// Authorised against the run's PROJECT, like resume and discard: this
	// route is keyed by run id so it sits outside ProjectACLMiddleware, and
	// pausing changes what a project's run is doing. Safe where auth is
	// disabled — NoAuthProvider injects an admin principal and
	// CanAccessProject admits admin outright.
	if principal, ok := auth.FromContext(ctx); !ok || !auth.CanAccessProject(principal, p.OrgID, p.AllowedRoles) {
		writeError(w, http.StatusForbidden, "you do not have access to this run's project")
		return
	}

	if run.Status != "running" && run.Status != "pending" {
		writeError(w, http.StatusConflict,
			"run is not active (status: "+run.Status+") — only a running run can be paused")
		return
	}

	// Refused up front when the run is past the point where stopping is free,
	// rather than letting the request sit unhonoured and leaving the operator
	// watching a "Pausing…" that never resolves.
	//
	// A pause only costs nothing where a checkpoint has just landed, and the
	// phases that have one now run through the recommendation phases:
	// exploration checkpoints every step, analysis every drafted area, every
	// insight verdict and every completed area, and recommendations the
	// generated set and every recommendation verdict. What is left outside is
	// the persistence tail, which checkpoints nothing and owes durability for
	// work already done, so stopping there would discard it for a run that is
	// seconds from finishing. See models.RunPhaseAcceptsPause.
	//
	// The residual race — the run leaves the last pausable phase between this
	// check and the agent's next seam — ends with the agent simply not
	// pausing, and the request cleared by its terminal write.
	if !models.RunPhaseAcceptsPause(run.Phase) {
		writeError(w, http.StatusConflict,
			"run is past the point where it can be paused (phase: "+run.Phase+
				") — it will finish shortly; cancel it instead if it has to stop now")
		return
	}

	var deadline time.Time
	if drain := pauseDrainTimeout(); drain > 0 {
		deadline = time.Now().Add(drain)
	}

	paused, err := h.runRepo.RequestPause(ctx, runID, run.Attempt, deadline)
	if err != nil {
		if errors.Is(err, database.ErrNoPausableRun) {
			// One refusal covering several causes, because the filter is
			// atomic and cannot report which it was: the run finished, was
			// discarded or resumed between the read above and this write, or
			// a pause is already pending on it. The first three are all "it
			// changed under you"; the last is the common one, so it leads.
			writeError(w, http.StatusConflict,
				"a pause is already pending for this run, or the run changed while this request was in flight")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to request a pause: "+err.Error())
		return
	}

	apilog.WithFields(apilog.Fields{
		"project_id": run.ProjectID, "run_id": runID,
		"attempt": paused.Attempt, "phase": run.Phase,
	}).Info("Pause requested for a discovery run")

	body := map[string]interface{}{
		"status":  "pause_requested",
		"run_id":  runID,
		"attempt": paused.Attempt,
	}
	// Reported so the dashboard can say how long it will wait before telling
	// the operator the request lapsed, rather than hard-coding a duration the
	// deployment may have changed.
	if paused.PauseDeadlineAt != nil {
		body["pause_deadline_at"] = paused.PauseDeadlineAt
	}
	writeJSON(w, http.StatusAccepted, body)
}

// DiscardRun throws away a terminal run that produced nothing.
// POST /api/v1/runs/{runId}/discard
//
// The gap this fills: a failed run is resumable, and until its checkpoints
// expire it is also what the project page shows — GetLatestByProject answers
// with the newest run whatever its status. An operator who is not going to
// resume it had no way to say so. Cancel refuses anything that is not active,
// correctly (see RunRepository.Discard), and the dashboard's dismiss is local
// to one browser tab by design, so neither served it.
//
// Deliberately not a delete. The run, its error and its step history stay
// readable; what goes away is its claim on the project and its resumability.
func (h *DiscoveriesHandler) DiscardRun(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	ctx := r.Context()

	run, err := h.runRepo.GetByID(ctx, runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}

	// The project ACL, checked here because nothing else checks it for this
	// route. ProjectACLMiddleware is mounted on the "/api/v1/projects/"
	// prefix, so no /api/v1/runs/{runId} route passes through it — a custom
	// role that resolves to the admin TIER but is excluded by a project's
	// AllowedRoles clears withRole(admin) and would otherwise reach this.
	//
	// Scoped to this handler on purpose. The same gap covers the run routes
	// that already existed, including cancel, and closing it for all of them
	// is a security change that belongs outside a feature PR — flagged
	// separately. What this does is avoid adding one more destructive route
	// to the list.
	//
	// Safe where auth is disabled: NoAuthProvider injects an admin principal,
	// and CanAccessProject admits admin outright.
	proj, err := h.projectRepo.GetByID(ctx, run.ProjectID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to look up the run's project: "+err.Error())
		return
	}
	if proj == nil {
		// The run names a project that is gone. Nothing to authorise against,
		// and nothing an operator can do about it here.
		writeError(w, http.StatusNotFound, "the run's project no longer exists")
		return
	}
	if principal, ok := auth.FromContext(ctx); !ok || !auth.CanAccessProject(principal, proj.OrgID, proj.AllowedRoles) {
		writeError(w, http.StatusForbidden, "you do not have access to this run's project")
		return
	}

	// Canonical from here on, because this route mixes two kinds of key.
	// ObjectIDFromHex accepts uppercase hex, so GetByID and Discard resolve
	// "6AD0…" perfectly well — while the collections keyed by run_id as a
	// STRING hold the lowercase form oid.Hex() produces. Left as the path
	// gave it, HasResultForRun would compare an uppercase id against a
	// lowercase run_id, find nothing, and let the discard orphan the very
	// discovery that check exists to protect; DeleteByRun would likewise
	// purge nothing. run.ID is what the document says its id is.
	runID = run.ID

	// Named refusals before the atomic one, so the operator is told which of
	// the three reasons applies rather than a bare "not discardable".
	switch {
	case run.Status == "pending" || run.Status == "running":
		writeError(w, http.StatusConflict,
			"run is still active (status: "+run.Status+") — cancel it first, then discard it")
		return
	case run.Status == models.RunStatusPaused:
		// Refused, and not merely for tidiness. Discard leaves the STATUS
		// alone — that is its whole design, so a failed run keeps its error —
		// and a paused run's status is not terminal. So a discarded-while-
		// paused run would never appear in ListTerminalWithReservation and
		// would hold its concurrent-run reservation open for ever, with
		// nothing left to reconcile from. Cancel is the verb that makes a
		// paused run terminal, and it closes the reservation on the way.
		writeError(w, http.StatusConflict,
			"this run is paused, not finished — resume it, or cancel it to throw it away")
		return
	case run.Status == "completed":
		writeError(w, http.StatusConflict,
			"a completed run produced a discovery, which is the project's history — delete that discovery instead of discarding the run")
		return
	case run.DiscoveryID != "":
		// Not implied by the case above. The agent's Fail stamps discovery_id
		// on a run that saved a partial result before dying, so a `failed`
		// run can carry one — and discarding it would orphan that discovery
		// just as discarding a completed run would.
		writeError(w, http.StatusConflict,
			"this run saved a discovery before it failed, which would be orphaned — delete that discovery instead of discarding the run")
		return
	case run.DiscardedAt != nil:
		writeError(w, http.StatusConflict, "run was already discarded")
		return
	}

	// And the pointer is not the whole answer. BeginResume CLEARS discovery_id,
	// so a run that saved a partial result and was then resumed carries an
	// empty one while the earlier discovery is still stored against its
	// run_id — and a resume that fails before saving a replacement (a spawn
	// failure, an early crash) leaves it exactly there. Discarding then
	// orphans that result: the run vanishes from the project's status while
	// its partial discovery can still be the project's latest.
	//
	// Asked of the discoveries collection, because only it knows — and NOT
	// atomic with the discard below, which is a real limitation and not a
	// safe one. The window and why the obvious fix is worse:
	//
	// The startup sweep marks in-flight runs `failed` WITHOUT reaping their
	// agents, by design, so a live agent can be working on a run this
	// handler reads as terminal. That agent saves its discovery BEFORE its
	// terminal write, and because the run is already terminal that write
	// matches nothing — so discovery_id never gets stamped and the run
	// document does not record the result that now exists. If the save lands
	// between this check and the discard below, the discard succeeds and
	// leaves a stored discovery attached to a discarded run: it stops
	// representing the project while its partial result can still be read
	// by run_id.
	//
	// Claiming the discard BEFORE this check closes that window and opens a
	// worse one, which is why it is not done. `discarded_at` is what tells
	// the agent the operator threw the run away, and the agent's answer to
	// that is to delete its own result (status.go, classifyUnappliedTerminal
	// → terminalSuperseded). A claim placed before this check is provisional
	// — this check may still refuse it — but the agent cannot tell a
	// provisional marker from a settled one, so it can retire a discovery
	// that this request then goes on to refuse to discard. Destroying a
	// result is worse than orphaning one, and the agent's rule is explicit
	// about why: never delete your own output without being told who else
	// owns the run. A provisional marker tells it exactly that, falsely.
	//
	// Closing both needs the run document to stop lying about having no
	// result — the agent recording its back-reference even when its terminal
	// write is lost, so this check can move into Discard's own atomic filter
	// — or a claim field that fences writes without authorizing cleanup.
	// Both are protocol changes across two services, in the code that has
	// destroyed data twice before; flagged for review rather than guessed at
	// here. Until then the residual is an orphaned partial result in a race
	// no operator can trigger deliberately.
	if h.repo != nil {
		hasResult, err := h.repo.HasResultForRun(ctx, runID)
		if err != nil {
			// Fail closed. Discarding is irreversible, so an unknown answer
			// must not be read as "no result".
			writeError(w, http.StatusInternalServerError, "failed to check whether this run saved a discovery: "+err.Error())
			return
		}
		if hasResult {
			writeError(w, http.StatusConflict,
				"a discovery saved by this run is still stored and would be orphaned — delete that discovery instead of discarding the run")
			return
		}
	}

	// run.Attempt, so every gate above applies to the attempt it was read
	// from. A resume between that read and this write produces a NEW attempt
	// with its own checkpoints, and this discard evaluated none of it.
	if err := h.runRepo.Discard(ctx, runID, run.Attempt); err != nil {
		if errors.Is(err, database.ErrNotDiscardable) {
			// The checks above passed, so the run changed under us — a resume
			// or a concurrent discard got there first.
			writeError(w, http.StatusConflict, "run is no longer discardable — it changed while this request was in flight")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to discard run: "+err.Error())
		return
	}

	// The checkpoints are what made it resumable, and the agent's boot sweep
	// keeps a per-run vector collection alive for as long as they exist.
	// Best-effort with the retention TTL as the backstop, matching cancel.
	if h.checkpointRepo != nil {
		if deleted, err := h.checkpointRepo.DeleteByRun(ctx, runID); err != nil {
			apilog.WithError(err).Warn("failed to delete the checkpoints of a discarded run; the retention TTL will reclaim them")
		} else if deleted > 0 {
			apilog.WithFields(apilog.Fields{"run_id": runID, "deleted": deleted}).Info("deleted the checkpoints of a discarded run")
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"status": "discarded",
		"run_id": runID,
	})
}

// CancelRun cancels a running discovery.
// DELETE /api/v1/runs/{runId}
func (h *DiscoveriesHandler) CancelRun(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")

	run, err := h.runRepo.GetByID(r.Context(), runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}

	// Canonical from here on, for the reason ResumeRun and DiscardRun each
	// give at their own assignment: this route mixes two kinds of key.
	// ObjectIDFromHex accepts uppercase hex, so GetByID resolved "6AE2…"
	// above — while the runner keys containers by a run-id LABEL and the
	// checkpoint collection keys run_id as a STRING, both holding the
	// lowercase form oid.Hex() produces. Left as the path gave it, the
	// runner's label filter matches nothing so the hard kill never fires,
	// markCancelled records an id the watcher will never look up, and
	// DeleteByRun purges nothing — an operator told "cancelled" while the
	// agent runs on and the checkpoints sit until the retention TTL.
	runID = run.ID

	// `paused` is cancellable as well as active runs, and it is the reason
	// DiscardRun refuses a paused run (see there): a paused run is not
	// terminal, so nothing else would ever close its plan reservation. Cancel
	// is the one verb that makes it terminal, purges its checkpoints and
	// confirms the reservation — all of which the body below already does.
	//
	// There is normally no workload left to kill, so the runner call below is
	// a no-op. It is still made, deliberately: a superseded attempt's agent
	// can outlive the attempt that paused the run, and cancel is documented
	// as a hard kill of the RUN rather than of one of its attempts.
	if run.Status != "running" && run.Status != "pending" && run.Status != models.RunStatusPaused {
		writeError(w, http.StatusBadRequest, "run is not active (status: "+run.Status+")")
		return
	}

	// Cancel via runner (kills subprocess or deletes K8s Job)
	if err := h.agentRunner.Cancel(r.Context(), runID); err != nil {
		apilog.WithFields(apilog.Fields{"run_id": runID, "error": err.Error()}).Warn("Runner cancel returned error")
	}

	// Mark as cancelled in MongoDB
	if err := h.runRepo.Cancel(r.Context(), runID); err != nil {
		apilog.WithError(err).Warn("failed to cancel run in database")
	}

	// Cancellation is a deliberate hard kill and stays terminal, so the
	// checkpoints have no one left to serve. Dropped eagerly rather than
	// left to the retention TTL, both to reclaim the rows and so the
	// boot-time orphan sweep stops treating the run as live and keeping its
	// per-run vector collection alive. Best-effort: the TTL is the backstop.
	if h.checkpointRepo != nil {
		if deleted, err := h.checkpointRepo.DeleteByRun(r.Context(), runID); err != nil {
			apilog.WithError(err).Warn("failed to delete checkpoints of a cancelled run; the retention TTL will reclaim them")
		} else if deleted > 0 {
			apilog.WithFields(apilog.Fields{"run_id": runID, "deleted": deleted}).Info("deleted the checkpoints of a cancelled run")
		}
	}

	// Confirm the policy reservation ended. We call Confirm rather than
	// Release so the period counter (already incremented when the run
	// started) stays consumed — cancellation does not refund the run
	// budget. The concurrent-runs counter decrements. Noop is a no-op.
	if run.PolicyReservationID != "" {
		// A reservation can still be here because it belongs to an attempt a
		// resume superseded and that confirm failed — resume opens none of
		// its own. Closing it as `cancelled` would record THIS cancellation
		// against the dead attempt's reservation; the same misattribution
		// the background confirmer avoids, and it has to be avoided in both
		// places or the outcome depends on which one gets there first.
		cancelOutcome := policy.RunOutcome{
			Status:  "cancelled",
			EndedAt: time.Now().UTC(),
		}
		if run.ReservationBelongsToASupersededAttempt() {
			cancelOutcome.Status = "failure"
			cancelOutcome.Error = models.SupersededByResumeReason
			// The END TIME is misattributed by exactly the same argument as
			// the status, and leaving it at `now` was the half-fix: the dead
			// attempt stopped when the resume replaced it, so a cancel hours
			// later would bill its reservation for those hours. Same source
			// as the background confirmer, so whichever gets there first
			// records the same thing.
			cancelOutcome.EndedAt = run.ReservationOwnerEndedAt()
		}
		if err := policy.GetChecker().ConfirmDiscoveryRunEnded(r.Context(), run.PolicyReservationID, cancelOutcome); err != nil {
			apilog.WithError(err).Warn("failed to confirm cancelled run to policy checker")
		}
	}

	apilog.WithField("run_id", runID).Info("Discovery run cancelled")

	writeJSON(w, http.StatusOK, map[string]string{
		"status":  "cancelled",
		"message": "Run cancelled",
	})
}

// GetDebugLogs streams the agent's debug log entries for a single run. The
// dashboard polls this endpoint every few seconds while a run is active to
// show a live view of what the agent is doing (LLM calls, SQL executions,
// retries, errors). The response is deliberately a lean projection — it
// does NOT include full LLM prompts, raw query result rows, or analysis
// input/output blobs. Those stay in Mongo.
//
// GET /api/v1/runs/{runId}/debug-logs?since=<RFC3339>&limit=<n>
//
//   - `since` (optional): RFC3339 timestamp. Only entries created strictly
//     after it are returned. The client passes the `created_at` of the most
//     recent entry it has already rendered, so polling becomes idempotent.
//   - `limit` (optional): max rows. Defaults to 200, capped at 1000.
func (h *DiscoveriesHandler) GetDebugLogs(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	if runID == "" {
		writeError(w, http.StatusBadRequest, "runId is required")
		return
	}

	if h.debugLogRepo == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}

	var since time.Time
	if s := r.URL.Query().Get("since"); s != "" {
		t, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid 'since' timestamp (expected RFC3339): "+err.Error())
			return
		}
		since = t
	}

	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit > 1000 {
		limit = 1000
	}

	entries, err := h.debugLogRepo.ListByRun(r.Context(), runID, since, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list debug logs: "+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, entries)
}

// maxExplorationStepsPerRequest caps how many exploration step rows a
// single GET /exploration-steps response may carry. Each row holds a
// full LLM request/response pair plus query results — the whole point
// of the split is to keep individual responses bounded.
const maxExplorationStepsPerRequest = 1000

// maxRunStepsPerRequest caps how many live run-step rows a single GET
// /runs/{runId}/steps response may carry. Run-step docs are smaller than
// exploration steps (no LLM dialog), so the cap is higher — but we still
// clamp on missing/zero/negative limits so a long-running discovery
// can't surface its full history in one shot.
const maxRunStepsPerRequest = 5000

// ListExplorationSteps returns the per-step exploration log for a single
// discovery. Backed by the discovery_exploration_steps collection (split
// out of the discoveries doc to dodge the 16MB BSON limit).
//
// GET /api/v1/discoveries/{id}/exploration-steps?limit=<n>
//
// `limit` defaults to maxExplorationStepsPerRequest and is clamped to
// the same value — exploration step rows are large (full LLM dialog +
// query results), and an unbounded request defeats the purpose of the
// split.
func (h *DiscoveriesHandler) ListExplorationSteps(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "discovery id is required")
		return
	}
	if h.discoveryLogRepo == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > maxExplorationStepsPerRequest {
		limit = maxExplorationStepsPerRequest
	}
	steps, err := h.discoveryLogRepo.ListExplorationSteps(r.Context(), id, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list exploration steps: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, steps)
}

// ListAnalysisSteps returns the per-area analysis log for a discovery.
//
// GET /api/v1/discoveries/{id}/analysis-steps
func (h *DiscoveriesHandler) ListAnalysisSteps(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "discovery id is required")
		return
	}
	if h.discoveryLogRepo == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	steps, err := h.discoveryLogRepo.ListAnalysisSteps(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list analysis steps: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, steps)
}

// ListValidationResults returns the warehouse-verification rows for a
// discovery.
//
// GET /api/v1/discoveries/{id}/validation-results
func (h *DiscoveriesHandler) ListValidationResults(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "discovery id is required")
		return
	}
	if h.discoveryLogRepo == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	results, err := h.discoveryLogRepo.ListValidationResults(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list validation results: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, results)
}

// GetRecommendationLog returns the recommendation-phase summary row for a
// discovery (or 404 when the run produced no recommendations).
//
// GET /api/v1/discoveries/{id}/recommendation-log
func (h *DiscoveriesHandler) GetRecommendationLog(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "discovery id is required")
		return
	}
	if h.discoveryLogRepo == nil {
		writeError(w, http.StatusNotFound, "recommendation log not found")
		return
	}
	entry, err := h.discoveryLogRepo.GetRecommendationLog(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get recommendation log: "+err.Error())
		return
	}
	if entry == nil {
		writeError(w, http.StatusNotFound, "recommendation log not found")
		return
	}
	writeJSON(w, http.StatusOK, entry)
}

// ListRunSteps returns the live run-step log for a discovery run with an
// opaque cursor (`since` = last row's `id`) for streaming polls. Replaces
// the embedded `steps` array that previously lived on the
// discovery_runs document.
//
// GET /api/v1/runs/{runId}/steps?since=<id>&limit=<n>
//
// `since` is the `id` field of the last row the caller has already
// rendered; the dashboard treats it as opaque and just echoes it back.
// See run_step_repo.go for why ObjectID, not timestamp — ms-precision
// timestamp cursors silently drop colliding rows.
func (h *DiscoveriesHandler) ListRunSteps(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("runId")
	if runID == "" {
		writeError(w, http.StatusBadRequest, "runId is required")
		return
	}
	if h.runStepRepo == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}
	sinceID := r.URL.Query().Get("since")
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > maxRunStepsPerRequest {
		limit = maxRunStepsPerRequest
	}

	// Which attempt's feed to serve. A superseded agent can still be writing
	// rows for this run — it finds out it was replaced only at its next
	// ownership gate — so the rows have to be scoped to the attempt the run
	// is on now, or a resumed run's log interleaves two attempts. See
	// database.RunStepRepository.ListByRun for what that costs when it is
	// not done.
	//
	// An unknown run keeps returning an empty list rather than becoming a
	// 404: the dashboard polls this endpoint on a timer and only ever has
	// run IDs it was given, so turning a stale poll into an error would be a
	// contract change this endpoint does not need.
	run, err := h.runRepo.GetByID(r.Context(), runID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get run: "+err.Error())
		return
	}
	if run == nil {
		writeJSON(w, http.StatusOK, []any{})
		return
	}

	steps, err := h.runStepRepo.ListByRun(r.Context(), runID, sinceID, limit, run.Attempt)
	if err != nil {
		if errors.Is(err, database.ErrInvalidCursor) {
			writeError(w, http.StatusBadRequest, "invalid 'since' cursor (expected an opaque id from a prior response)")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to list run steps: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, steps)
}
