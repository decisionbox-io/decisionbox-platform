package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	"github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	"github.com/decisionbox-io/decisionbox/libs/go-common/telemetry"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/managedai"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// languageMaxLen caps Project.Language to a value short enough that no
// reasonable language name (English, Türkçe, Português, Bahasa Indonesia,
// Chinese (Traditional), …) needs more space, while keeping the field
// well below any prompt-injection-shaped payload size. The exact value
// is also asserted by tests, so changing it is intentional.
const languageMaxLen = 64

// sanitizeLanguage normalizes and validates a Project.Language value
// coming off the wire. The field is rendered into LLM system prompts
// verbatim via {{LANGUAGE}}, so untrusted input could inject directives
// like newlines + "ignore previous instructions" — we hard-reject any
// control characters and cap length.
//
// Empty after trim returns ("", nil) — meaning "no value", which the
// orchestrator's EffectiveLanguage falls back to "English" for. That
// preserves the legacy semantics for projects that never set Language.
//
// Allowed values: any UTF-8 printable text up to languageMaxLen runes,
// no control characters (including \n, \t, \r), no leading/trailing
// whitespace. We deliberately do NOT enforce an allowlist — users can
// pick any human language name (incl. dialects we haven't pre-listed)
// and the LLM can interpret it; the constraint is structural, not
// vocabulary-based.
func sanitizeLanguage(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if !utf8.ValidString(s) {
		return "", fmt.Errorf("language must be valid UTF-8")
	}
	if utf8.RuneCountInString(s) > languageMaxLen {
		return "", fmt.Errorf("language must be %d characters or fewer", languageMaxLen)
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("language must not contain control characters")
		}
	}
	return s, nil
}

// validateLLMConfig surfaces malformed llm.config values at write time so a
// typo like wire_override="antropik" is rejected by the API instead of
// being accepted and then failing at agent-run time with a less obvious
// error.
//
// When provider is non-empty and has a registered wire_override
// ConfigField with Options, the accepted values are scoped to that
// provider's supported wires (e.g. bedrock only offers anthropic +
// openai-compat). Otherwise we fall back to the generic catalog-wide
// parse so providers that don't register options still get syntax
// validation. Returns a user-facing message on failure, or "" on pass.
func validateLLMConfig(provider string, cfg map[string]string) string {
	// thinking takes one value. Anything else would be stored and then
	// silently ignored by the agent, leaving the model thinking while the
	// settings say it does not.
	if t, set := cfg[gollm.ThinkingKey]; set && strings.TrimSpace(t) != "" && !gollm.ThinkingSwitchedOff(cfg) {
		return fmt.Sprintf("llm.config.%s: %q is not supported; use %q, or leave it unset for the model's own default",
			gollm.ThinkingKey, t, gollm.ThinkingOffValue)
	}

	raw, ok := cfg["wire_override"]
	if !ok || raw == "" {
		return ""
	}

	// Provider-scoped check: if the provider exposes wire_override as a
	// dropdown, use its Options as the authoritative allowlist.
	if provider != "" {
		if meta, ok := gollm.GetProviderMeta(provider); ok {
			for _, f := range meta.ConfigFields {
				if f.Key != "wire_override" || len(f.Options) == 0 {
					continue
				}
				for _, o := range f.Options {
					if o.Value == raw {
						return ""
					}
				}
				accepted := make([]string, 0, len(f.Options))
				for _, o := range f.Options {
					if o.Value != "" {
						accepted = append(accepted, o.Value)
					}
				}
				return fmt.Sprintf(
					"llm.config.wire_override: %q is not supported by provider %q; use one of %s",
					raw, provider, strings.Join(accepted, ", "),
				)
			}
		}
	}

	// Fallback: generic wire-syntax check.
	if !gollm.ParseWire(raw).Valid() {
		return fmt.Sprintf(
			"llm.config.wire_override: %q is not a valid wire; use one of %s, %s, %s",
			raw, gollm.WireAnthropic, gollm.WireOpenAICompat, gollm.WireGoogleNative,
		)
	}
	return ""
}

// ProjectRunSummaryProvider supplies the most recent discovery run per
// project so the List/Get handlers can stamp the read-time
// last_run_status / last_run_at / last_run_completed_at fields the
// dashboard project cards render. Satisfied by
// database.RunRepository.LatestByProjects; kept as a narrow in-package
// interface so the handler stays unit-testable without Mongo.
type ProjectRunSummaryProvider interface {
	LatestByProjects(ctx context.Context, projectIDs []string) (map[string]*models.DiscoveryRun, error)
}

// ProjectsHandler handles project CRUD endpoints.
type ProjectsHandler struct {
	repo           database.ProjectRepo
	domainPackRepo database.DomainPackRepo
	dropper        CollectionDropper         // optional: Qdrant per-project collection
	secretProvider secrets.Provider          // optional: only mongo-backed providers get swept
	indexCanceller IndexCanceller            // optional: detect in-flight indexing for 409
	runSummaries   ProjectRunSummaryProvider // optional: latest-run enrichment for List/Get
}

func NewProjectsHandler(repo database.ProjectRepo, domainPackRepo database.DomainPackRepo) *ProjectsHandler {
	return &ProjectsHandler{repo: repo, domainPackRepo: domainPackRepo}
}

// WithRunSummaries attaches the latest-run lookup used to populate the
// read-time last_run_* fields on List/Get responses. Nullable — when
// unset, those endpoints simply omit the run summary (the project data
// itself is unaffected).
func (h *ProjectsHandler) WithRunSummaries(runSummaries ProjectRunSummaryProvider) *ProjectsHandler {
	h.runSummaries = runSummaries
	return h
}

// enrichLastRun stamps the read-time last_run_status / last_run_at /
// last_run_completed_at fields on each project from its most recent
// discovery run. Best-effort: with no provider wired, or if the lookup
// fails, the projects are returned unchanged (a run-summary outage must
// not break the project list itself). One batched query covers the
// whole page.
func (h *ProjectsHandler) enrichLastRun(ctx context.Context, projects []*models.Project) {
	if h.runSummaries == nil || len(projects) == 0 {
		return
	}

	ids := make([]string, 0, len(projects))
	for _, p := range projects {
		if p != nil && p.ID != "" {
			ids = append(ids, p.ID)
		}
	}

	runs, err := h.runSummaries.LatestByProjects(ctx, ids)
	if err != nil {
		apilog.WithError(err).Warn("failed to load latest runs for project list; returning projects without run status")
		return
	}

	for _, p := range projects {
		if p == nil {
			continue
		}
		run, ok := runs[p.ID]
		if !ok || run == nil {
			continue
		}
		p.LastRunStatus = run.Status
		startedAt := run.StartedAt
		p.LastRunAt = &startedAt
		p.LastRunCompletedAt = run.CompletedAt
	}
}

// WithDeleteCascadeDeps attaches the optional dependencies the Delete
// endpoint needs to fully wipe a project (Qdrant collection drop,
// secret sweep, in-flight detection). All three are nullable — when
// any is nil, that subsystem's cleanup step is skipped, which matches
// the community Qdrant-less / external-secret-manager builds.
func (h *ProjectsHandler) WithDeleteCascadeDeps(dropper CollectionDropper, secretProvider secrets.Provider, indexCanceller IndexCanceller) *ProjectsHandler {
	h.dropper = dropper
	h.secretProvider = secretProvider
	h.indexCanceller = indexCanceller
	return h
}

// Create creates a new project.
// POST /api/v1/projects
func (h *ProjectsHandler) Create(w http.ResponseWriter, r *http.Request) {
	var p models.Project
	if err := decodeJSON(r, &p); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}

	if p.Name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}

	if p.Domain == "" {
		writeError(w, http.StatusBadRequest, "domain is required")
		return
	}
	if p.Category == "" {
		writeError(w, http.StatusBadRequest, "category is required")
		return
	}
	// Force ready state on every core-route create. Plugins that
	// need to start a project in a lifecycle state they own mount
	// their own creation endpoint via apiserver.RegisterRouteGroup;
	// the core route refuses to persist any other value because:
	//   - PUT /projects/{id} silently drops state changes (so the
	//     project can't be repaired through the public API).
	//   - POST /discover refuses any non-ready state.
	// Together those would trap a project in an unrecoverable shape
	// if a stale client or unrelated POST included a plugin-owned
	// state string.
	p.State = models.ProjectStateReady

	// Managed-inference override (no-op unless AI_GATEWAY_URL is set):
	// replace whatever LLM/blurb/embedding config the request carried
	// with the operator-configured gateway preset before anything else
	// looks at it. Whole-object replacement (not field-patching) so a
	// crafted Config["credentials_json"]/["base_url"] cannot survive.
	// Placed right after decode so validation, the provider allow-list,
	// and persistence all see the canonical gateway config — a crafted
	// POST is overridden (200), never rejected.
	managedai.Apply(&p)

	if msg := validateLLMConfig(p.LLM.Provider, p.LLM.Config); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}

	// Settle the per-layer LLM configuration (#407). A create is an explicit
	// configuration act, so the project is born configured and never gated;
	// a body carrying only the legacy llm / blurb_llm fields is seeded from
	// them. Runs before the plan gates below, which read p.LLM.Provider —
	// the dual-write may rewrite it from the default layer.
	if !applyLLMLayerCreate(w, r, &p) {
		return
	}

	// Sanitize Language at create time too — the field flows into LLM
	// system prompts, so the same prompt-injection guard applies.
	if cleanLang, err := sanitizeLanguage(p.Language); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	} else {
		p.Language = cleanLang
	}

	// Reject a split-brain body that sets BOTH the legacy `warehouse` field and
	// the new `warehouses` slice. EffectiveWarehouses() would silently pick the
	// slice and persist a divergent legacy field, so any code still reading
	// project.Warehouse directly would act on a different datasource than the
	// agent's EffectiveWarehouses()-based paths. Require one canonical shape.
	if p.Warehouse.Provider != "" && len(p.Warehouses) > 0 {
		writeError(w, http.StatusBadRequest,
			"set either the legacy `warehouse` field or `warehouses`, not both")
		return
	}

	if !rejectAnchoringPromotion(w, p.EffectiveWarehouses()) {
		return
	}
	if !rejectUnenforceableTenantFilter(w, p.EffectiveWarehouses()) {
		return
	}
	// No project id: the refusal happens before the insert that assigns one,
	// so there is nothing yet to attribute this to but the providers. Passing
	// p.ID here would look like attribution and be empty in practice.
	if !rejectUnanchoredProject(w, p.EffectiveWarehouses(), telemetry.AnchoringAtProjectCreate, "") {
		return
	}

	// Multi-warehouse projects cannot be configured through this create path:
	// it neither enforces the multi_warehouse_enabled feature gate nor reserves
	// data-source quota per warehouse (each warehouse bills as one data source,
	// and the reconciliation counters would also have to sum warehouses). Adding
	// more than one datasource must go through the dedicated, gated
	// warehouse-management flow. A single warehouse — via the legacy `warehouse`
	// field OR a one-entry `warehouses` — is allowed and treated identically
	// below (one data source, one index).
	if len(p.EffectiveWarehouses()) > 1 {
		writeError(w, http.StatusBadRequest,
			"multiple data sources cannot be configured at project creation; create the project with a single warehouse, then add more through warehouse management")
		return
	}

	// Normalize a single-datasource create supplied via the new `warehouses`
	// slice down to the canonical legacy `warehouse` shape. Existing readers
	// still consume project.warehouse (the settings UI, the data-source
	// reconciliation counter), and the agent's EffectiveWarehouses() synthesizes
	// the same single default warehouse from it — so both sides agree and no
	// project is left looking warehouse-less. The id is cleared so it resolves to
	// the default and keeps the legacy "warehouse-credentials" secret key.
	if len(p.Warehouses) == 1 {
		p.Warehouse = p.Warehouses[0]
		p.Warehouse.ID = ""
		p.Warehouses = nil
		p.PrimaryWarehouseID = ""
	}

	// Seed default prompts from domain pack.
	//
	// After the warehouse checks above, not before them, because the pack has
	// to agree with the datasource it will be run against and neither the
	// split-brain body nor an unanchored project has a settled answer to
	// "which datasource is that". Nothing between here and the decode reads
	// prompts, so the move costs nothing.
	if h.domainPackRepo != nil {
		pack, err := h.domainPackRepo.GetBySlug(r.Context(), p.Domain)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load domain pack: "+err.Error())
			return
		}
		// Unknown domain is refused only when the request needed the pack to
		// seed from, which is the behaviour this route has always had.
		// Rejecting it for a client that supplied its own prompts would be a
		// second change riding along with this one.
		if pack == nil {
			if p.Prompts == nil {
				writeError(w, http.StatusBadRequest, "domain pack not found: "+p.Domain)
				return
			}
		} else {
			// The pairing is checked whether or not the prompts came from the
			// pack. Supplying custom prompts does not make the project's domain
			// compatible with its data source — it only stops the pack being
			// copied — and gating this on the seeding branch left the whole
			// refusal skippable by sending a `prompts` field.
			if msg := packShapeMismatch(pack, p.PrimaryWarehouse()); msg != "" {
				writeError(w, http.StatusBadRequest, msg)
				return
			}
			if p.Prompts == nil {
				SeedProjectPrompts(&p, pack)
			}
		}
	}

	// The risk configuration, checked AFTER seeding and before anything is
	// persisted.
	//
	// After seeding, because a seeded project's taxonomy and area mappings
	// come from the pack and are part of what is being created. Before
	// persistence, because the update route checks the same rules
	// unconditionally — so a project created with an illegal weight would
	// have every later edit rejected with a 400 about a field the edit does
	// not touch, including an unrelated rename. A refusal here is a refusal a
	// client can act on; a refusal three screens later is not.
	if issues := models.ProjectRiskConfigIssues(p.Prompts, p.CategoryWeights); len(issues) > 0 {
		writeError(w, http.StatusBadRequest, strings.Join(issues, "; "))
		return
	}

	// Plan-gate: provider allow-list. Self-hosted Noop permits everything.
	ck := policy.GetChecker()
	if err := ck.CheckLLMProviderAllowed(r.Context(), "", p.LLM.Provider); err != nil {
		if writePolicyError(w, err) {
			return
		}
		writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
		return
	}

	// Plan-gate: projects-per-deployment. Reservation is consumed on a
	// successful repo insert and released on failure.
	res, err := ck.CheckCreateProject(r.Context(), "", policy.ProjectIntent{
		ProjectID:   p.ID,
		Name:        p.Name,
		LLMProvider: p.LLM.Provider,
	})
	if err != nil {
		if writePolicyError(w, err) {
			return
		}
		writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
		return
	}

	// Plan-gate: data-sources-per-deployment. The create path allows at most one
	// warehouse (guarded above), so a project that configures a warehouse — via
	// the legacy field or a one-entry `warehouses` — is adding exactly one data
	// source. Self-hosted Noop is a no-op.
	var dsRes *policy.Reservation
	if len(p.EffectiveWarehouses()) > 0 {
		dsRes, err = ck.CheckAddDataSource(r.Context(), "")
		if err != nil {
			if res != nil {
				if relErr := ck.Release(r.Context(), res.ID); relErr != nil {
					apilog.WithError(relErr).Warn("failed to release project-create reservation after data-source denial")
				}
			}
			if writePolicyError(w, err) {
				return
			}
			writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
			return
		}
	}

	// Enforce the "not yet indexed" contract server-side: a create request must
	// not set the schema-index lifecycle itself (e.g. a client cloning a GET
	// response carrying status "ready" or "pending_indexing" would otherwise mark
	// a brand-new project ready without a cache, or auto-enqueue it). Indexing is
	// always started explicitly by the operator, never at create.
	p.SchemaIndexStatus = ""
	p.SchemaIndexError = ""
	p.SchemaIndexUpdatedAt = nil

	if err := h.repo.Create(r.Context(), &p); err != nil {
		apilog.WithError(err).Error("Failed to create project")
		if res != nil {
			if relErr := ck.Release(r.Context(), res.ID); relErr != nil {
				apilog.WithError(relErr).Warn("failed to release project-create reservation after insert failure")
			}
		}
		if dsRes != nil {
			if relErr := ck.Release(r.Context(), dsRes.ID); relErr != nil {
				apilog.WithError(relErr).Warn("failed to release data-source reservation after insert failure")
			}
		}
		writeError(w, http.StatusInternalServerError, "failed to create project: "+err.Error())
		return
	}

	// The provider used for logging/telemetry comes from the primary warehouse
	// so a one-entry `warehouses` create (empty legacy field) is attributed
	// correctly, not blank.
	primaryProvider := p.PrimaryWarehouse().Provider
	apilog.WithFields(apilog.Fields{
		"project_id": p.ID,
		"name":       p.Name,
		"domain":     p.Domain,
		"category":   p.Category,
		"llm":        p.LLM.Provider,
		"warehouse":  primaryProvider,
	}).Info("Project created")

	telemetry.TrackProjectCreated(primaryProvider, p.LLM.Provider, p.Domain)

	// Do NOT auto-start schema indexing on create. The operator first reviews
	// the warehouse's tables and (optionally) restricts the table set, then
	// starts indexing explicitly (the dashboard's "Build schema index" action
	// → POST /reindex). Kicking off a full index here would index, blurb, and
	// embed the entire catalog before the operator ever gets to narrow it —
	// wasteful on large (1000+ table) warehouses. A freshly-created project
	// therefore reports SchemaIndexStatus == "" ("not yet indexed") until the
	// operator starts it.

	writeJSON(w, http.StatusCreated, p)
}

// List returns all projects.
// GET /api/v1/projects
func (h *ProjectsHandler) List(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))

	projects, err := h.repo.List(r.Context(), limit, offset)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list projects: "+err.Error())
		return
	}

	if projects == nil {
		projects = make([]*models.Project, 0)
	}

	h.enrichLastRun(r.Context(), projects)
	for _, p := range projects {
		h.stampLLMConfigRequired(p)
	}

	writeJSON(w, http.StatusOK, projects)
}

// Get returns a project by ID.
// GET /api/v1/projects/{id}
func (h *ProjectsHandler) Get(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	p, err := h.repo.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	h.enrichLastRun(r.Context(), []*models.Project{p})
	h.stampLLMConfigRequired(p)

	writeJSON(w, http.StatusOK, p)
}

// Update updates a project.
// PUT /api/v1/projects/{id}
// Merges incoming fields with existing project — preserves fields not in the request
// (e.g., settings page doesn't send prompts, prompts page doesn't send warehouse).
func (h *ProjectsHandler) Update(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	existing, err := h.repo.GetByID(r.Context(), id)
	if err != nil || existing == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	// The project exactly as read, kept untouched while the merge below
	// rewrites `existing`. The write compares against it to carry only what
	// this request changed — see ProjectWriteOptions.Baseline.
	//
	// A DEEP copy, through the helper: the merge mutates maps and slices in
	// place, so a shallow one moves with them and the diff would drop the
	// very field the request edited.
	baseline, err := database.CaptureProjectBaseline(existing)
	if err != nil {
		apilog.WithFields(apilog.Fields{"project_id": id, "error": err.Error()}).Error("Failed to snapshot project")
		writeError(w, http.StatusInternalServerError, "failed to update project")
		return
	}

	bodyBytes, err := io.ReadAll(r.Body)
	_ = r.Body.Close()
	if err != nil {
		writeError(w, http.StatusBadRequest, "could not read request body")
		return
	}
	var incoming models.Project
	if err := json.Unmarshal(bodyBytes, &incoming); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	// Which top-level fields the client actually sent — lets the datasource guard
	// distinguish an explicit "warehouses":[] (a removal attempt) from an omitted
	// field, since both decode to a zero-length slice.
	//
	// Keys are lower-cased to match how the decoder bound the body above: Go
	// matches struct fields case-insensitively, so {"LLM": …} reaches
	// incoming.LLM just as {"llm": …} does. Comparing the exact key meant a
	// field in another case was merged in memory and then treated as absent
	// by every guard that asks what was sent — including the one that decides
	// whether the write may touch the configuration at all, so the response
	// reported a save that never landed. A guarded name in another spelling is
	// mapped onto the exact name, by the same comparison the duplicate-pin
	// check counts with: the two must not disagree about what the body named.
	var rawSentFields map[string]json.RawMessage
	_ = json.Unmarshal(bodyBytes, &rawSentFields)
	if msg := ambiguousLLMConfigRevisionPin(bodyBytes); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	sentFields := canonicaliseSentFields(rawSentFields)
	_, warehousesSent := sentFields["warehouses"]

	// The configuration as STORED, before any merge below touches it. Both
	// the revision bump and the repoint guard read through the legacy fields
	// for a project with no entries of its own, and the merge is about to
	// rewrite them.
	llmPin, pinErr := parseLLMConfigRevisionPin(sentFields)
	if pinErr != "" {
		writeError(w, http.StatusBadRequest, pinErr)
		return
	}
	llmBefore := captureLLMPreMergeState(existing, llmPin)

	// Managed-inference override (no-op unless AI_GATEWAY_URL is set):
	// canonicalize the incoming AI config to the gateway preset before
	// the checks and the merge below, so a crafted PUT that sets a
	// different provider/model/base_url is discarded — the merged
	// `existing` persists the preset, not the request body.
	managedai.Apply(&incoming)

	// Plan-gate: if the request changes the LLM provider, validate the
	// new provider against the plan's allow-list before persisting.
	if incoming.LLM.Provider != "" && incoming.LLM.Provider != existing.LLM.Provider {
		if err := policy.GetChecker().CheckLLMProviderAllowed(r.Context(), "", incoming.LLM.Provider); err != nil {
			if writePolicyError(w, err) {
				return
			}
			writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
			return
		}
	}

	// Validate provider-specific LLM config (e.g., wire_override syntax).
	if incoming.LLM.Provider != "" {
		if msg := validateLLMConfig(incoming.LLM.Provider, incoming.LLM.Config); msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return
		}
	}

	// Merge: update only fields that are present in the request
	if incoming.Name != "" {
		existing.Name = incoming.Name
	}
	if incoming.Description != "" || incoming.Name != "" {
		existing.Description = incoming.Description
	}
	// Datasources are NOT managed through this settings route (it neither gates
	// the multi_warehouse feature nor reserves per-warehouse quota nor enqueues
	// indexing). Reject a request that would CHANGE datasources while letting an
	// unchanged echo through — a full-object round-trip (GET → tweak one setting
	// → PUT) re-sends the current datasources verbatim, and the merge below
	// ignores the datasource fields regardless. Two forbidden shapes:
	//   - `warehouses` present and different from what's stored (add/edit/remove,
	//     or turning a single/legacy project multi-warehouse via this route); and
	//   - a legacy `warehouse` edit on a project that is ALREADY multi-warehouse,
	//     where EffectiveWarehouses() ignores the legacy field so the edit would
	//     silently no-op.
	// Datasource edits go through the dedicated, gated warehouse-management flow.
	// A `warehouses` field is an edit when it was actually sent and differs from
	// what's stored — including an explicit "warehouses":[] on a multi-warehouse
	// project (a removal). Treat nil and empty as equal so a client that echoes
	// an empty list on a single-warehouse project isn't spuriously rejected.
	warehousesEdited := warehousesSent &&
		(len(incoming.Warehouses) > 0 || len(existing.Warehouses) > 0) &&
		!reflect.DeepEqual(incoming.Warehouses, existing.Warehouses)
	legacyEditedOnMulti := len(existing.Warehouses) > 0 && incoming.Warehouse.Provider != "" &&
		!reflect.DeepEqual(incoming.Warehouse, existing.Warehouse)
	if warehousesEdited || legacyEditedOnMulti {
		writeError(w, http.StatusBadRequest,
			"data sources cannot be edited through this settings route; use warehouse management")
		return
	}
	// A legacy `warehouse` edit remains the way to change a single-warehouse
	// project's datasource. Never apply it to a multi-warehouse project — there
	// the value above was an unchanged echo, and EffectiveWarehouses() ignores
	// the legacy field anyway.
	if incoming.Warehouse.Provider != "" && len(existing.Warehouses) == 0 {
		if !rejectAnchoringPromotion(w, []models.WarehouseConfig{incoming.Warehouse}) {
			return
		}
		if !rejectUnenforceableTenantFilter(w, []models.WarehouseConfig{incoming.Warehouse}) {
			return
		}
		// A single-warehouse project's only datasource IS the project's
		// anchor, so swapping it for a non-anchoring source leaves nothing to
		// carry the project — the same end state the create path refuses, one
		// edit later.
		if !rejectUnanchoredProject(w, []models.WarehouseConfig{incoming.Warehouse}, telemetry.AnchoringAtSettingsEdit, existing.ID) {
			return
		}
		// The pairing is checked wherever it changes, and this is the other
		// place it does. A project created before it had a datasource was
		// seeded from its pack with nothing to disagree with; the shape only
		// becomes checkable here, one edit later — which is also the flow a
		// customer takes when they set the project up before connecting
		// anything.
		if !h.rejectPackShapeMismatch(r.Context(), w, existing.Domain, incoming.Warehouse) {
			return
		}
		// The datasource's own prompts are its playbook, edited through the
		// prompts routes. A datasource edit that does not send them keeps them;
		// one that changes them needs playbook.edit, as those routes do.
		if incoming.Warehouse.Prompts == nil {
			incoming.Warehouse.Prompts = existing.Warehouse.Prompts
		} else if !reflect.DeepEqual(incoming.Warehouse.Prompts, existing.Warehouse.Prompts) && !mayChangePlaybook(r) {
			writeError(w, http.StatusForbidden, "changing the playbook needs the playbook.edit permission")
			return
		}
		existing.Warehouse = incoming.Warehouse
	}
	if incoming.LLM.Provider != "" {
		existing.LLM = incoming.LLM
	}
	if incoming.Profile != nil {
		existing.Profile = incoming.Profile
	}
	if incoming.Prompts != nil {
		// The prompts are the project's playbook. Changing them here needs the
		// same permission as the prompts route, or this would be a way round it;
		// resending them unchanged needs nothing more than this route does.
		if !reflect.DeepEqual(incoming.Prompts, existing.Prompts) && !mayChangePlaybook(r) {
			writeError(w, http.StatusForbidden, "changing the playbook needs the playbook.edit permission")
			return
		}
		existing.Prompts = incoming.Prompts
	}
	// CategoryWeights is a map: nil means "field not present in this request"
	// (preserve), and an empty-but-present map means the client cleared every
	// weight. Without this the field could be set at creation and never
	// changed or cleared again, while the route answered 200 — the shape of
	// silent failure this merge exists to avoid.
	if incoming.CategoryWeights != nil {
		existing.CategoryWeights = incoming.CategoryWeights
		if len(incoming.CategoryWeights) == 0 {
			existing.CategoryWeights = nil
		}
	}
	// Checked after both merges, because the two halves of the risk
	// configuration are validated against each other: an area's mapping is
	// read against the project's own taxonomy, and a category weight against
	// the engine's range. The engine ignores an illegal value, so accepting
	// one here would answer 200 to a client whose setting will never take.
	if issues := models.ProjectRiskConfigIssues(existing.Prompts, existing.CategoryWeights); len(issues) > 0 {
		writeError(w, http.StatusBadRequest, strings.Join(issues, "; "))
		return
	}
	if incoming.Embedding.Provider != "" {
		existing.Embedding = incoming.Embedding
	}
	// Language: empty means "field not present" (preserve existing) so a
	// PUT that does not touch language never overwrites a configured
	// value. To clear, send the literal "English" (which is the default).
	// Sanitization rejects control characters and oversize values to close
	// the prompt-injection vector — Language is rendered into LLM system
	// prompts verbatim via {{LANGUAGE}}.
	if incoming.Language != "" {
		clean, err := sanitizeLanguage(incoming.Language)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		existing.Language = clean
	}
	// BlurbLLM is a pointer — nil means "field not present in this
	// request" (preserve existing), an empty-provider value means "user
	// cleared the override" (so we clear it too).
	if incoming.BlurbLLM != nil {
		if incoming.BlurbLLM.Provider == "" {
			existing.BlurbLLM = nil
		} else {
			existing.BlurbLLM = incoming.BlurbLLM
		}
	}

	// State transitions go through dedicated lifecycle endpoints
	// (plugins own their own state transition logic). The Update
	// handler does NOT accept arbitrary state writes from the
	// request body — that would let any caller move a project out
	// of a plugin-managed state mid-flight. Plugins that need a
	// state-changing PUT mount their own route via the route-group
	// extension point.

	// ValidationEnabled is a pointer field — nil in the request means
	// "do not touch", non-nil means "set to this value" (including
	// false, which is the whole point of the toggle).
	if incoming.ValidationEnabled != nil {
		existing.ValidationEnabled = incoming.ValidationEnabled
	}

	// ClarifyingQuestionsEnabled: same nil-means-untouched pointer semantics
	// (including false — the whole point of the opt-out toggle).
	if incoming.ClarifyingQuestionsEnabled != nil {
		existing.ClarifyingQuestionsEnabled = incoming.ClarifyingQuestionsEnabled
	}

	// SmartOverflowEnabled: same nil-means-untouched pointer semantics.
	if incoming.SmartOverflowEnabled != nil {
		existing.SmartOverflowEnabled = incoming.SmartOverflowEnabled
	}

	// PromptCacheEnabled: same nil-means-untouched pointer semantics. A
	// project field rather than an LLM.Config entry precisely so it can be
	// changed on its own — the LLM block is replaced wholesale above, so a
	// config-only setting could not be touched without restating the
	// provider, model and credentials.
	if incoming.PromptCacheEnabled != nil {
		existing.PromptCacheEnabled = incoming.PromptCacheEnabled
	}
	// ReasoningEnabled: same nil-means-untouched pointer semantics.
	if incoming.ReasoningEnabled != nil {
		existing.ReasoningEnabled = incoming.ReasoningEnabled
	}

	// AskSuggestionsEnabled: same nil-means-untouched pointer semantics
	// (including false — the opt-out that stops the automatic LLM calls).
	if incoming.AskSuggestionsEnabled != nil {
		existing.AskSuggestionsEnabled = incoming.AskSuggestionsEnabled
	}

	// RecommendationVerdicts is a slice — nil means "do not touch", non-nil
	// (including an explicit empty array, which EffectiveRecommendationVerdicts
	// resolves back to the default) means "replace with this set". The
	// dashboard sends the field only when the operator changes it, always as
	// the full desired selection, so replace-on-present is correct.
	if incoming.RecommendationVerdicts != nil {
		existing.RecommendationVerdicts = incoming.RecommendationVerdicts
	}

	// Per-layer LLM providers and models (#407). Last of the merges, because
	// the dual-write it performs rewrites existing.LLM / existing.BlurbLLM
	// from the resolved default and table-description layers — so it has to
	// run after the legacy merge above rather than be overwritten by it.
	ok, removedProviders := h.applyLLMLayerUpdate(w, r, existing, &incoming, sentFields, llmBefore)
	if !ok {
		return
	}

	// What this write may do to the LLM configuration, decided from the
	// request rather than from the document: the expectation the client
	// asserted, whether the configuration actually changed, and whether the
	// request named any LLM field at all.
	llmSent := llmFieldSent(sentFields)
	// Whether this write may change the configuration at all: a request that
	// named part of it, or any write on a managed deployment, where the
	// gateway preset is applied to every one.
	persistsLLMConfig := llmSent || managedai.Enabled()
	writeErr := h.repo.UpdateProjectWrite(r.Context(), id, existing, database.ProjectWriteOptions{
		// The expectation the CLIENT asserted, or — for a write that touches
		// the configuration without asserting one — the revision this
		// request read.
		//
		// A write composed from a read cannot be reconciled with what landed
		// in between: an unpinned PUT that matches the configuration it read
		// schedules no advance, so landing after a pinned save it restores
		// the old configuration under the new revision, and that revision
		// then identifies two different configurations. Pinning it to what
		// the request actually saw makes the race a 409 instead of a silent
		// revert — the contract domain_packs already has, where a write that
		// lands in between is refused rather than overwritten.
		//
		// A client that sends its own pin keeps it, since that assertion may
		// be older than this request's read and is the one it wants checked.
		ExpectLLMConfigRevision:  llmWriteExpectation(llmBefore, persistsLLMConfig),
		AdvanceLLMConfigRevision: llmConfigAdvances(existing, llmBefore),
		// The project as this request READ it, so the write carries only what
		// it changed.
		//
		// This replaces naming the fields to spare. Which fields a request
		// may write is not knowable from a list — a managed deployment
		// rewrites the configuration on every write, a legacy block moves
		// rows, a stamp and a mirror are derived — and every list I tried
		// was wrong for one of them. What the request changed is knowable
		// exactly, by comparison, and it is the same answer for every field
		// on the document rather than for the ones someone remembered.
		Baseline: baseline,
	})
	if errors.Is(writeErr, database.ErrLLMConfigRevisionConflict) {
		writeError(w, http.StatusConflict, llmConfigRevisionConflictMessage)
		return
	}
	if writeErr != nil {
		apilog.WithFields(apilog.Fields{"project_id": id, "error": writeErr.Error()}).Error("Failed to update project")
		writeError(w, http.StatusInternalServerError, "failed to update project: "+writeErr.Error())
		return
	}

	// After the save, not before: a removed entry's credential is only
	// genuinely unused once the configuration that stopped referencing it has
	// landed.
	h.neutraliseProviderSecrets(r.Context(), id, removedProviders)

	apilog.WithField("project_id", id).Info("Project updated")
	h.stampLLMConfigRequired(existing)
	writeJSON(w, http.StatusOK, existing)
}

// Delete fully removes a project: every Mongo collection, the Qdrant
// per-project schema-index collection, and (when the configured secret
// provider supports it) every secret stored under the project's
// namespace.
//
// External secret managers (GCP/AWS/Azure) intentionally do NOT have
// a server-driven delete path — those credentials must be cleaned
// up via the cloud console / IAM-audited tooling. The handler reports
// `secrets_skipped: true` in that case so the UI can surface the
// follow-up to the user.
//
// Pre-flight checks:
//   - 404 if the project doesn't exist
//   - 409 if a schema-indexing run is in flight (caller must cancel
//     first via /schema-index/cancel — auto-cancelling during a
//     destructive operation is too easy to misread)
//
// On success returns 200. The cascade is best-effort within the
// project: a Qdrant or secret failure logs but doesn't abort the
// Mongo cascade — a re-issued Delete is idempotent and finishes any
// step that didn't land.
//
// DELETE /api/v1/projects/{id}
// Budgets for the detached destructive phase of a project delete. Each step
// gets its own, so a best-effort step that hangs cannot spend the budget the
// mandatory one needs: the Mongo cascade is what actually removes the project,
// and a Qdrant drop or a secret sweep waiting out a wedged backend must not be
// able to leave the row behind. Short enough, individually and together, that
// no backend can pin the goroutine indefinitely.
//
// Vars rather than consts only so tests can shrink them; nothing in production
// reassigns them. Mirrors cleanupTimeout in discoveries.go.
var (
	projectDropTimeout    = 30 * time.Second
	projectSecretsTimeout = 30 * time.Second
	projectCascadeTimeout = 60 * time.Second
)

func (h *ProjectsHandler) Delete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "project id is required")
		return
	}

	p, err := h.repo.GetByID(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "get project: "+err.Error())
		return
	}
	if p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	// 409 if indexing — the user must cancel through the dedicated
	// endpoint first. Auto-cancelling during a destructive op would
	// silently abort someone else's hour-long run.
	if p.SchemaIndexStatus == models.SchemaIndexStatusIndexing {
		writeError(w, http.StatusConflict, "schema indexing is in flight; cancel first via POST /api/v1/projects/"+id+"/schema-index/cancel before deleting the project")
		return
	}

	// The destruction below is three steps with nothing transactional
	// across them, and net/http cancels the request context the moment the
	// client disconnects. On the request's own context a browser tab closing
	// between those steps decides how much of a project is left: the index
	// dropped and the credentials swept, the Mongo document still there — a
	// live project nobody can run, whose warehouse and LLM credentials are
	// gone. Each step therefore runs detached from the client, the way
	// cleanupContext does for discovery's tail-end writes, and on its own
	// deadline so a wedged backend can neither pin the goroutine nor spend
	// the budget a later step needs.
	//
	// The checks above deliberately stay on the request context: refusing to
	// start is the right answer for a client that has left. Enforced here
	// rather than trusted to them, because a lookup can return successfully on
	// a context cancelled while it was decoding the document — so without this
	// the boundary between "never started" and "finish what you started"
	// depends on where in the driver the disconnect landed.
	if err := r.Context().Err(); err != nil {
		apilog.WithField("project_id", id).Info("Project delete abandoned before it began: client disconnected")
		// Written rather than returned bare: a bare return leaves net/http to
		// send 200, so a client that only half-closed its write side would read
		// success for a delete that never happened, and the request log would
		// record one too. 499 is nginx's "client closed request" — not an IANA
		// status, but the conventional label, and the one thing this is not is
		// a success.
		writeError(w, 499, "client disconnected before the delete began; nothing was deleted")
		return
	}
	detached := context.WithoutCancel(r.Context())

	// Drop Qdrant collection (best-effort). On failure we log and
	// continue: BuildIndex drops on entry next time, so a leftover
	// collection isn't catastrophic — but the user gets the audit
	// log line so they know cleanup is partial.
	if h.dropper != nil {
		dropCtx, cancelDrop := context.WithTimeout(detached, projectDropTimeout)
		err := h.dropper.DropCollection(dropCtx, id)
		cancelDrop()
		if err != nil {
			apilog.WithFields(apilog.Fields{"project_id": id, "error": err.Error()}).Warn("Project delete: Qdrant drop failed; cascade continues")
		}
	}

	// Sweep secrets ONLY when the configured provider implements
	// secrets.ProjectDeleter (mongodb-backed). External secret
	// managers (gcp/aws/azure) deliberately route deletion through
	// IAM-audited tooling — the API never reaches into them.
	secretsSkipped := true
	if h.secretProvider != nil {
		if del, ok := h.secretProvider.(secrets.ProjectDeleter); ok {
			secretsCtx, cancelSecrets := context.WithTimeout(detached, projectSecretsTimeout)
			err := del.DeleteAllForProject(secretsCtx, id)
			cancelSecrets()
			if err != nil {
				apilog.WithFields(apilog.Fields{"project_id": id, "error": err.Error()}).Warn("Project delete: secret sweep failed; cascade continues")
			} else {
				secretsSkipped = false
			}
		}
	}

	cascadeCtx, cancelCascade := context.WithTimeout(detached, projectCascadeTimeout)
	defer cancelCascade()
	if err := h.repo.DeleteCascade(cascadeCtx, id); err != nil {
		apilog.WithFields(apilog.Fields{"project_id": id, "error": err.Error()}).Error("Project delete: Mongo cascade failed")
		writeError(w, http.StatusInternalServerError, "delete cascade: "+err.Error())
		return
	}

	apilog.WithFields(apilog.Fields{"project_id": id, "secrets_skipped": secretsSkipped}).Info("Project deleted")
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"deleted":         id,
		"secrets_skipped": secretsSkipped,
	})
}

// packShapeMismatch reports why a domain pack cannot seed this project's
// prompts, or "" when it can.
//
// A pack's prompts are written for one shape of source and are not portable
// across shapes. An entities pack tells the model to select from tables and
// names them through {{DATASET}}; a cube pack tells it to choose metrics and
// dimensions and has no dataset to name. Seeding either into a project whose
// primary datasource is the other shape yields a discovery run that reads
// correctly and asks for queries the source cannot answer — a failure with no
// error attached, which is the expensive kind.
//
// This could not happen while every pack was table-shaped. It became
// reachable the moment a cube pack could be saved, so it is checked at the
// one place a pack and a datasource are first paired. It is not a validator
// rule: a pack is not invalid for being cube-shaped, it is only wrong HERE.
//
// A project with no datasource yet is still checked, against entities. That is
// not a guess: the pack has to agree with the datasource the project will end
// up with, that datasource must be one that can carry an analysis on its own,
// and no cube-shaped source can be. Returning "no mismatch" here instead —
// which this did at first, on the reasoning that nothing had been chosen to
// disagree with — creates a project holding a cube pack that the settings-edit
// guard then refuses to give any anchoring datasource to. Unusable, and
// unrepairable through the API, built out of two guards disagreeing about the
// empty case. It is also exactly the rule the domain picker applies.
//
// An unregistered provider is read as table-shaped, the same default the rest
// of the system applies, so an unknown spelling keeps the check rather than
// waving a pack through.
func packShapeMismatch(pack *models.DomainPack, primary models.WarehouseConfig) string {
	if pack == nil {
		return ""
	}
	want := gowarehouse.ShapeEntities
	if primary.Provider != "" {
		if meta, ok := gowarehouse.GetProviderMeta(primary.Provider); ok {
			want = meta.EffectiveShape()
		}
	}
	got := pack.EffectiveShape()
	if got == want {
		return ""
	}
	if primary.Provider == "" {
		return fmt.Sprintf(
			"domain pack %q is written for a %s data source, and a project's domain pack has to match the data source that carries it, which is always %s; choose a pack written for %s",
			pack.Slug, got, want, want)
	}
	return fmt.Sprintf(
		"domain pack %q is written for a %s data source, but this project's data source is %s; choose a pack written for %s",
		pack.Slug, got, want, want)
}

// rejectUnanchoredProject refuses a datasource set in which nothing can carry
// the project, writing a 400 and returning false.
//
// An EMPTY set passes. A project with no datasources yet is how every project
// starts, and refusing it here would make the product unusable to say
// something true; the run paths refuse an empty set on their own terms.
//
// What is refused is a set that HAS datasources, none of which is a system of
// record. Such a project reaches the agent looking perfectly healthy and
// produces analysis that restates what the source's own reporting already
// shows — confidently, and with no error anyone would connect to the cause.
// Refusing at configuration time is the only point where the message can name
// the fix.
// rejectPackShapeMismatch is packShapeMismatch over a project's saved pack
// slug, writing a 400 and returning false on a mismatch.
//
// A pack that cannot be loaded is not a refusal. The pack may have been
// deleted or renamed since the project was created, and blocking an unrelated
// settings edit on that would be a worse outcome than the mismatch it is
// guarding against — which the create path already catches for every project
// that had a datasource to check.
func (h *ProjectsHandler) rejectPackShapeMismatch(ctx context.Context, w http.ResponseWriter, domain string, wh models.WarehouseConfig) bool {
	if h.domainPackRepo == nil || domain == "" {
		return true
	}
	pack, err := h.domainPackRepo.GetBySlug(ctx, domain)
	if err != nil || pack == nil {
		return true
	}
	if msg := packShapeMismatch(pack, wh); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return false
	}
	return true
}

func rejectUnanchoredProject(w http.ResponseWriter, whs []models.WarehouseConfig, at, projectID string) bool {
	if len(whs) == 0 || models.AnyAnchors(whs) {
		return true
	}
	recordAnchoringRefusal(at, projectID, whs)
	writeError(w, http.StatusBadRequest,
		"this project has no data source that can carry an analysis on its own; "+
			"add one that is a system of record, or turn `anchoring` back on for a source you demoted")
	return false
}

// recordAnchoringRefusal makes a refusal visible after the fact.
//
// Two sinks because they answer different questions and neither answers both.
// The counter says how often the rule fires and at which site, which is the
// only measure of whether a feature whose job is to say no is calibrated —
// and it carries no identifiers, like every other event. The log line names
// the project and the providers involved, which is what an operator needs when
// a customer asks why their setup was refused.
//
// A package-level var so a test can substitute it and assert which SITE
// refused. That is the part worth pinning and the part a type checker cannot
// help with: every call passes a string, and a copy-pasted one is wrong in a
// way nothing surfaces — the refusal still works, and the counts quietly
// attribute it to the wrong place.
var recordAnchoringRefusal = func(at, projectID string, whs []models.WarehouseConfig) {
	telemetry.TrackAnchoringRefused(at, strings.Join(anchoringProviders(whs), ","))
	apilog.WithFields(apilog.Fields{
		"at":         at,
		"project_id": projectID,
		"providers":  anchoringProviders(whs),
	}).Warn("anchoring refused: no data source can carry this project")
}

// anchoringProviders lists the provider slugs of the datasources that were
// refused, skipping blank placeholder rows — a row with no provider is not a
// datasource anyone chose, and naming it in the count would attribute the
// refusal to a source that does not exist.
func anchoringProviders(whs []models.WarehouseConfig) []string {
	out := make([]string, 0, len(whs))
	for _, wh := range whs {
		if wh.Provider != "" {
			out = append(out, wh.Provider)
		}
	}
	return out
}

// rejectAnchoringPromotion refuses a request that tries to promote a datasource
// whose provider declares it cannot anchor, writing a 400 and returning false.
//
// The override may only DEMOTE. Storing a promotion instead of refusing it
// would be the worse failure: EffectiveAnchoring applies the provider as a
// ceiling and would ignore the stored value, so the setting would read back as
// applied while changing nothing — and the user would believe their
// enrichment-only source had been made able to carry the project.
// rejectUnenforceableTenantFilter refuses a tenant filter on a datasource whose
// queries are not SQL. The executor enforces a filter by checking the query
// text for its predicate, which it cannot do in a language it does not parse,
// so it refuses every query on such a source while one is set. Saying so here
// is the difference between a clear refusal and a project that never runs.
func rejectUnenforceableTenantFilter(w http.ResponseWriter, whs []models.WarehouseConfig) bool {
	for _, wh := range whs {
		if strings.TrimSpace(wh.FilterField) == "" {
			continue
		}
		if lang := gowarehouse.NonSQLLanguageOf(wh.Provider); lang != "" {
			writeError(w, http.StatusBadRequest, fmt.Sprintf(
				"data source %q uses provider %q, which cannot enforce a tenant filter (filter_field): its queries are written in %s, not SQL. Scope this data source through its credential instead.",
				wh.ID, wh.Provider, lang))
			return false
		}
	}
	return true
}

func rejectAnchoringPromotion(w http.ResponseWriter, whs []models.WarehouseConfig) bool {
	for _, wh := range whs {
		if wh.Anchoring == nil || wh.Provider == "" {
			continue
		}
		if !gowarehouse.AnchoringOverrideAllowed(wh.Provider, *wh.Anchoring) {
			// A promotion is refused for a different reason from an
			// unanchored set — the operator asked for something the provider
			// cannot do, rather than arriving at a state nothing can carry —
			// and it is worth telling apart in the counts.
			telemetry.TrackAnchoringRefused(telemetry.AnchoringAtPromotion, wh.Provider)
			writeError(w, http.StatusBadRequest, fmt.Sprintf(
				"data source %q uses provider %q, which cannot anchor a project; `anchoring` may be turned off for a source but never on",
				wh.ID, wh.Provider))
			return false
		}
	}
	return true
}

// mayChangePlaybook reports whether the caller may change a project's playbook
// (its prompts and analysis areas) — the decision the prompts route's
// playbook.edit gate makes. A request without a principal is off the auth
// chain (tests, internal mounts) and is not refused here.
func mayChangePlaybook(r *http.Request) bool {
	u, ok := auth.FromContext(r.Context())
	if !ok || u == nil {
		return true
	}
	return auth.Allows(u, auth.PermPlaybookEdit, "member")
}
