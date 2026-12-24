package models

import (
	"sort"
	"strings"
	"time"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	valmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models/validation"
	warehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

type Project struct {
	ID          string `bson:"_id,omitempty" json:"id"`
	Name        string `bson:"name" json:"name"`
	Description string `bson:"description,omitempty" json:"description,omitempty"`
	Domain      string `bson:"domain" json:"domain"`
	Category    string `bson:"category" json:"category"`

	// OrgID scopes the project to an organization for multi-tenancy hygiene.
	// Empty (legacy / single-org self-hosted) is treated as "any org" by
	// auth.CanAccessProject, so existing projects stay visible with no
	// backfill. On cloud a tenant is a single org, so this is forward-looking.
	OrgID string `bson:"org_id,omitempty" json:"org_id,omitempty"`

	// AllowedRoles is the role-based project ACL (advanced RBAC, #321). Empty
	// (the default) means the project is OPEN to every role — backward
	// compatible. When non-empty, only a principal holding one of these roles
	// (or an admin/owner) may access the project; the community API enforces
	// this in List/Get and the mutating paths via auth.CanAccessProject, and
	// the enterprise RBAC plugin owns editing it. Kept role-keyed — never
	// user-keyed — so self-hosted introduces no end-user store.
	AllowedRoles []string `bson:"allowed_roles,omitempty" json:"allowed_roles,omitempty"`

	// Warehouse is the LEGACY single-warehouse field. It is retained for
	// backward compatibility: every community reader still uses it, and it
	// is dual-written to the primary warehouse. New multi-warehouse code
	// reads through EffectiveWarehouses()/PrimaryWarehouse(), which fall
	// back to this field when Warehouses is empty (no data migration
	// needed — legacy projects are synthesised as a single "default"
	// warehouse at read time).
	Warehouse WarehouseConfig `bson:"warehouse" json:"warehouse"`

	// Warehouses is the full set of SQL data sources attached to the
	// project (enterprise multi-warehouse). Empty for legacy /
	// single-warehouse projects, which are handled by the accessors
	// falling back to the Warehouse field.
	Warehouses []WarehouseConfig `bson:"warehouses,omitempty" json:"warehouses,omitempty"`

	// PrimaryWarehouseID names the default warehouse for a turn / the
	// default discovery view / the Ask fallback. Empty resolves to the
	// first entry (or the synthesised "default" for legacy projects).
	PrimaryWarehouseID string `bson:"primary_warehouse_id,omitempty" json:"primary_warehouse_id,omitempty"`

	LLM       LLMConfig                 `bson:"llm" json:"llm"`
	BlurbLLM  *BlurbLLMConfig           `bson:"blurb_llm,omitempty" json:"blurb_llm,omitempty"`
	Embedding goembedding.ProjectConfig `bson:"embedding,omitempty" json:"embedding,omitempty"`

	// LLMProviders is the project's set of named LLM provider entries
	// (per-layer models, #407). Several providers per project, so a pipeline
	// can mix vendors — the benchmark's cheapest good configuration explores
	// on one and analyses on another.
	//
	// Empty for a project that predates the feature: the accessors synthesise
	// a "default" entry from LLM (and a "blurb" entry from BlurbLLM) at read
	// time, exactly as EffectiveWarehouses does, so no backfill migration is
	// needed to READ an old document. Configuring one is a separate, explicit
	// step — see LLMConfigVersion. Keep in sync with the other copy of this
	// struct.
	LLMProviders []llmlayer.ProviderEntry `bson:"llm_providers,omitempty" json:"llm_providers,omitempty"`

	// LayerModels maps each LLM layer (llmlayer.Layer*) to the provider entry
	// and model it uses, plus the reserved llmlayer.DefaultLayer row that
	// every layer without one of its own inherits. A layer's own Config holds
	// model-scoped settings — token budgets, wire_override, endpoint_id,
	// reasoning_enabled, prompt_cache — merged over its provider entry's
	// connection config.
	//
	// Non-empty means AUTHORITATIVE: the legacy BlurbLLM mirror is not
	// consulted, so resetting a table-description override cannot rediscover
	// the stale mirror. Keep in sync with the other copy of this struct.
	LayerModels map[string]llmlayer.LayerModel `bson:"layer_models,omitempty" json:"layer_models,omitempty"`

	// LLMConfigVersion is the per-layer-configuration generation this project
	// has been configured for. 0 (or absent, which decodes as 0) means it
	// never has been: discovery is refused and the dashboard sends the user to
	// settings, where the values are pre-filled from the legacy fields.
	// Resolve it with LLMConfigured, never by comparing the field.
	LLMConfigVersion int `bson:"llm_config_version,omitempty" json:"llm_config_version,omitempty"`
	// LLMConfigRevision is a monotonic counter bumped by every accepted write
	// that CHANGES llm_providers or layer_models. It exists so a save can be
	// made conditional on the configuration the editor was looking at.
	//
	// Separate from LLMConfigVersion, which is a vocabulary generation: that
	// is 0 or ConfigVersion and says whether the project has been configured
	// at all, so it cannot tell two configurations apart and cannot serve as
	// a pin.
	//
	// Server-owned. A client that round-trips GET /projects/{id} into a PUT
	// sends it back, and honouring that would let the stale copy assert its
	// own revision and defeat the guard — so the update handler never copies
	// it from a request body. The same defence domain_packs applies to its
	// revision and to _id.
	// The JSON tag is deliberately NOT omitempty, though the bson one is: a
	// revision of 0 is a real answer — every project written before this
	// field existed is at 0, and so is one whose save changed nothing — and
	// omitting it left a client unable to tell "still 0" from "not told",
	// which it then guessed at and got a false conflict for. Mongo still
	// stores no zero.
	LLMConfigRevision int `bson:"llm_config_revision,omitempty" json:"llm_config_revision"`

	// LLMConfigRequired is a READ-TIME flag (never stored, bson:"-") telling
	// the dashboard that this project has not been configured for per-layer
	// models and must be sent to settings before it can run. Stamped by the
	// List / Get / Update handlers so the dashboard's project-scoped guard
	// needs no second request, and always false on managed deployments, which
	// have no AI configuration surface to send anyone to.
	LLMConfigRequired bool `bson:"-" json:"llm_config_required,omitempty"`

	Profile map[string]interface{} `bson:"profile,omitempty" json:"profile,omitempty"`
	Prompts *ProjectPrompts        `bson:"prompts,omitempty" json:"prompts,omitempty"`

	// CategoryWeights overrides the pack-declared weight of a risk category,
	// project-wide: "compliance is three times anything else for us".
	//
	// Project-scoped rather than per-datasource because that is the grain the
	// statement is true at -- a business's priorities do not change between
	// its warehouses -- while the taxonomy, the area mappings and the
	// per-area override sit on ProjectPrompts, which is mirrored per
	// datasource. A warehouse whose pack has no `compliance` category simply
	// never looks it up.
	//
	// Keyed by category id. An id no pack declares is inert rather than an
	// error: it is a weight waiting for a pack that has the category, which
	// is what makes a deployment-wide set of priorities survive a pack
	// change.
	CategoryWeights map[string]float64 `bson:"category_weights,omitempty" json:"category_weights,omitempty"`

	// Language is the human-readable output language for insights,
	// recommendations, and /ask answers. Substituted into prompts as
	// {{LANGUAGE}}. Empty is treated as "English" by EffectiveLanguage —
	// see the keep-technical-fields-English clause in domain pack
	// base_context.md so SQL, column names, and JSON keys stay portable
	// regardless of the chosen output language.
	Language string `bson:"language,omitempty" json:"language,omitempty"`

	// State tracks the project's lifecycle stage. Empty is equivalent
	// to ProjectStateReady — see EffectiveState. Plugins MAY decode
	// extra state strings via their own model types; the community
	// API treats unknown values as opaque (no behavior gating beyond
	// the EffectiveState mapping).
	State string `bson:"state,omitempty" json:"state,omitempty"`

	// BusinessSummary is an LLM-generated 2–4-paragraph summary of
	// what the customer's business actually does, distilled from the
	// indexed knowledge sources. Refreshed whenever a source goes
	// to status=ready (so the summary stays current as users add or
	// remove documents). Discovery, /ask, and plugin prompt-builders
	// all pull this string in as the primary "what is this project"
	// anchor — it dramatically outperforms passing raw chunks for
	// LLMs that otherwise defer to a noisy ERP-framework schema.
	// Empty until the first source is indexed.
	BusinessSummary          string     `bson:"business_summary,omitempty" json:"business_summary,omitempty"`
	BusinessSummaryUpdatedAt *time.Time `bson:"business_summary_updated_at,omitempty" json:"business_summary_updated_at,omitempty"`
	BusinessSummaryError     string     `bson:"business_summary_error,omitempty" json:"business_summary_error,omitempty"`

	Status string `bson:"status" json:"status"`

	// LastRunStatus, LastRunAt, and LastRunCompletedAt summarise the
	// project's most recent discovery run. They are NOT stored on the
	// project document — they are derived at read time (the List/Get
	// handlers join the latest discovery_runs row, see
	// ProjectsHandler.enrichLastRun) and so carry `bson:"-"`. All three
	// are empty/nil for a project that has never started a run.
	//
	//   - LastRunStatus: the run's lifecycle status — "pending",
	//     "running", "paused", "completed", "failed", or "cancelled".
	//     "paused" is neither active nor terminal: an operator stopped the
	//     run cooperatively and it can be resumed.
	//   - LastRunAt: when the most recent run started. The dashboard
	//     project cards count "Running — <elapsed>" up from this.
	//   - LastRunCompletedAt: when it finished; nil while it is still
	//     running (or never completed). Drives the "Completed
	//     <timestamp>" label on completed runs.
	LastRunStatus      string     `bson:"-" json:"last_run_status,omitempty"`
	LastRunAt          *time.Time `bson:"-" json:"last_run_at,omitempty"`
	LastRunCompletedAt *time.Time `bson:"-" json:"last_run_completed_at,omitempty"`

	SchemaIndexStatus    string     `bson:"schema_index_status,omitempty" json:"schema_index_status,omitempty"`
	SchemaIndexError     string     `bson:"schema_index_error,omitempty" json:"schema_index_error,omitempty"`
	SchemaIndexUpdatedAt *time.Time `bson:"schema_index_updated_at,omitempty" json:"schema_index_updated_at,omitempty"`

	// SchemaIndexForce is a transient marker: the operator asked for the next
	// index run to rebuild every datasource regardless of whether its
	// structure has changed. Set while /reindex holds the project, read by the
	// worker when it claims the run, and cleared by the run's terminal
	// transition.
	//
	// It lives on the project because that is the only channel between the
	// handler and the run: the handler hands off by setting pending_indexing
	// and the worker claims it later, so a request made in the handler has
	// nowhere else to wait. Same pattern as the re-index cleanup marker beside
	// it, and like that one it is not surfaced on the API — it is a
	// request-in-flight, not a project setting. Deliberately NOT cleared when a
	// crashed run is requeued: the operator's request has not been honoured
	// yet.
	SchemaIndexForce bool `bson:"schema_index_force,omitempty" json:"-"`

	// ValidationEnabled is the per-project toggle for the LLM-native
	// verifier + refuter pipeline. Nil means "use the deployment
	// default" (true). When false, the discovery orchestrator skips
	// Phase 4.5 / 5.5 and stamps every insight + recommendation with
	// combined: "validation_disabled". The dashboard's manual-run path
	// resolves this same field at click time. The agent reads its own
	// copy of this field via the agent's models.Project — keep the two
	// definitions in sync.
	ValidationEnabled *bool `bson:"validation_enabled,omitempty" json:"validation_enabled,omitempty"`

	// ClarifyingQuestionsEnabled is the per-project toggle for the discovery
	// clarifying-questions loop (the agent asks the analyst about anything it
	// was uncertain about, and the answers feed the next run). Nil means "use
	// the deployment default" (true) — default-on, users opt out in Settings.
	// The agent reads its own copy of this field via the agent's models.Project
	// — keep the two definitions in sync.
	ClarifyingQuestionsEnabled *bool `bson:"clarifying_questions_enabled,omitempty" json:"clarifying_questions_enabled,omitempty"`

	// ReflectionEnabled is the per-project toggle for the end-of-run reflection /
	// Discovery Ledger phase (the agent consolidates each run into a persistent,
	// compounding ledger so the next run builds on it). Nil means "use the
	// deployment default" (true) — default-on, users opt out in Settings. The
	// deployment-availability flag DISCOVERY_REFLECTION_ENABLED (also default-on)
	// is the other gate. Keep in sync with the agent's models.Project copy.
	ReflectionEnabled *bool `bson:"reflection_enabled,omitempty" json:"reflection_enabled,omitempty"`

	// SmartOverflowEnabled is the per-project toggle for the analysis picker's
	// smart budget-overflow handling (dedup + "also examined" breadcrumb +
	// tighter re-compaction of survivors instead of plainly dropping the
	// lowest-scored steps). Nil means "use the default" (true). It only changes
	// behaviour when picked evidence exceeds the model-window budget, so it is
	// inert on big-window models. The agent reads its own copy of this field via
	// the agent's models.Project — keep the two definitions in sync.
	SmartOverflowEnabled *bool `bson:"smart_overflow_enabled,omitempty" json:"smart_overflow_enabled,omitempty"`

	// ReasoningEnabled is the model-agnostic per-project "Enable reasoning"
	// toggle. Nil / false = off (= today, opt-in). When true the discovery run
	// treats the model as reasoning-effective for every provider (exploration
	// output headroom + ReasoningEffort=on). The agent reads its own copy via
	// the agent's models.Project — keep the two definitions in sync.
	ReasoningEnabled *bool `bson:"reasoning_enabled,omitempty" json:"reasoning_enabled,omitempty"`

	// PromptCacheEnabled is the per-project prompt-caching toggle for the
	// providers that implement it (the Anthropic wire). Nil means "not set
	// here", which falls back to the legacy LLM.Config["prompt_cache"] value
	// and then to on — caching has always been opt-out, and a project that
	// predates this field must not have it silently switched off.
	//
	// It is a project field rather than an LLM.Config entry because Update
	// replaces the whole LLM block, so a config-only setting cannot be
	// changed without restating the provider, model and credentials — which
	// races with anything else editing them. Resolve it with
	// EffectivePromptCacheEnabled, never by reading the field directly.
	// The agent reads its own copy via the agent's models.Project — keep the
	// two definitions in sync.
	PromptCacheEnabled *bool `bson:"prompt_cache_enabled,omitempty" json:"prompt_cache_enabled,omitempty"`

	// AskSuggestionsEnabled is the per-project toggle for LLM-generated suggested
	// starter questions on insight / recommendation pages (the "Ask about this"
	// nudge). It makes an automatic LLM call on page entry, so it is user-
	// controllable; nil means "use the default" (true) — default-on, users opt
	// out in Settings. API-only (Q&A time) — the discovery agent does not read it.
	AskSuggestionsEnabled *bool `bson:"ask_suggestions_enabled,omitempty" json:"ask_suggestions_enabled,omitempty"`

	// RecommendationVerdicts is the per-project set of validation verdicts that
	// make an insight eligible for recommendation generation. Empty / unset →
	// default {confirmed, supported} (today's hardcoded IsTerminalPositive
	// filter). Selectable values: confirmed, supported, partial, unverifiable,
	// rejected. The agent reads its own copy via the agent's models.Project —
	// keep the two definitions in sync.
	RecommendationVerdicts []string `bson:"recommendation_verdicts,omitempty" json:"recommendation_verdicts,omitempty"`

	CreatedAt time.Time `bson:"created_at" json:"created_at"`
	UpdatedAt time.Time `bson:"updated_at" json:"updated_at"`
}

type ProjectPrompts struct {
	Exploration     string                        `bson:"exploration" json:"exploration"`
	Recommendations string                        `bson:"recommendations" json:"recommendations"`
	BaseContext     string                        `bson:"base_context" json:"base_context"`
	AnalysisAreas   map[string]AnalysisAreaConfig `bson:"analysis_areas" json:"analysis_areas"`

	// RiskTaxonomy is the risk classes this project's pack declared, copied
	// here at project creation like every other seeded prompt field.
	//
	// Warehouse-scoped, which is why it is here rather than on Project: each
	// datasource can be bound to a different pack, so the taxonomy is a
	// property of the pack behind the prompts, not of the project. The
	// per-datasource mirror is WarehouseConfig.Prompts, which already exists.
	RiskTaxonomy []gomodels.RiskCategory `bson:"risk_taxonomy,omitempty" json:"risk_taxonomy,omitempty"`
}

type AnalysisAreaConfig struct {
	Name        string   `bson:"name" json:"name"`
	Description string   `bson:"description" json:"description"`
	Keywords    []string `bson:"keywords" json:"keywords"`
	Prompt      string   `bson:"prompt" json:"prompt"`
	IsBase      bool     `bson:"is_base" json:"is_base"`
	IsCustom    bool     `bson:"is_custom" json:"is_custom"`
	Priority    int      `bson:"priority" json:"priority"`
	Enabled     bool     `bson:"enabled" json:"enabled"`

	// RiskCategories and SeverityWeight are the area's half of the severity
	// weight: which risk classes a finding here belongs to, and the override
	// for an area weighted differently from the rest of its categories.
	// Seeded from the pack and editable per project. See PackAnalysisArea for
	// why the override is a pointer.
	RiskCategories []string `bson:"risk_categories,omitempty" json:"risk_categories,omitempty"`
	SeverityWeight *float64 `bson:"severity_weight,omitempty" json:"severity_weight,omitempty"`
}

// EnabledAnalysisAreaIDs returns the ids of the analysis areas a discovery run
// of this project can actually execute, sorted so the list reads the same on
// every call.
//
// A project's areas are seeded from its domain pack once, at creation, and
// diverge from the pack from then on — that divergence is what the playbook is
// for. It adds areas the pack never had, switches areas off, and deletes custom
// ones. The agent builds its run list from exactly this set and skips every
// area with enabled: false, so this, and not the pack, is what a run can be
// asked for.
//
// Nil-receiver safe: a project created before prompts were seeded has none,
// and that is an empty list rather than a crash.
func (pp *ProjectPrompts) EnabledAnalysisAreaIDs() []string {
	if pp == nil {
		return nil
	}
	ids := make([]string, 0, len(pp.AnalysisAreas))
	for id, cfg := range pp.AnalysisAreas {
		if cfg.Enabled {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

type WarehouseConfig struct {
	// ID is the stable identifier of this warehouse within the project
	// ("default" for the primary of a migrated/legacy project, or a
	// generated id like "wh_snowflake" for additional warehouses). It
	// keys the per-warehouse secret, schema cache, Qdrant points, and
	// discovery scope, so it must be unique per project and immutable
	// after creation. Empty is treated as "default" by the accessors.
	ID string `bson:"id,omitempty" json:"id,omitempty"`
	// Label is the human-readable name shown in the UI ("Snowflake — Sales").
	Label string `bson:"label,omitempty" json:"label,omitempty"`
	// Description is the warehouse-card headline — the primary routing
	// signal used to pick the right datasource for a question.
	Description string `bson:"description,omitempty" json:"description,omitempty"`
	// Card is the structured routing card (subject areas / key entities /
	// key metrics), authored in the UI and auto-filled by packgen.
	Card *WarehouseCard `bson:"card,omitempty" json:"card,omitempty"`
	// Domain is the per-warehouse domain-pack binding (moved from
	// Project.Domain for multi-warehouse; packgen generates one pack per
	// warehouse). Empty falls back to Project.Domain for the primary.
	Domain string `bson:"domain,omitempty" json:"domain,omitempty"`
	// Category is the per-warehouse domain-pack category id — the pack's
	// first category, picked when this datasource's pack is accepted.
	// Empty falls back to Project.Category for the primary / legacy
	// warehouse. Discovery scoped to this datasource reads it.
	Category string `bson:"category,omitempty" json:"category,omitempty"`
	// Prompts are the per-warehouse discovery prompts, seeded from this
	// datasource's domain pack when its pack is accepted (mirrors how the
	// primary seeds Project.Prompts). Empty falls back to Project.Prompts
	// for the primary / legacy warehouse. Discovery scoped to this
	// datasource reads these instead of the project-level prompts.
	Prompts *ProjectPrompts `bson:"prompts,omitempty" json:"prompts,omitempty"`
	// Profile is the per-warehouse project profile, seeded from this
	// datasource's domain pack when its pack is accepted. Empty falls back
	// to Project.Profile for the primary / legacy warehouse.
	Profile map[string]interface{} `bson:"profile,omitempty" json:"profile,omitempty"`

	Provider    string   `bson:"provider" json:"provider"`
	ProjectID   string   `bson:"project_id,omitempty" json:"project_id,omitempty"`
	Datasets    []string `bson:"datasets" json:"datasets"`
	Location    string   `bson:"location,omitempty" json:"location,omitempty"`
	FilterField string   `bson:"filter_field,omitempty" json:"filter_field,omitempty"`
	FilterValue string   `bson:"filter_value,omitempty" json:"filter_value,omitempty"`
	// Anchoring is the per-datasource override of whether this source may
	// carry the project by itself. Nil means "not set" — the provider's own
	// capability decides. It may only DEMOTE: a provider that declares it
	// cannot anchor is never promoted by this field. Resolve it with
	// warehouse.EffectiveAnchoring(Provider, Anchoring) rather than reading it
	// directly, so the provider ceiling is always applied.
	//
	// Deliberately not called "primary": a project's primary datasource is a
	// selection among the ones connected, which is a different concept already
	// in use here.
	Anchoring *bool             `bson:"anchoring,omitempty" json:"anchoring,omitempty"`
	Config    map[string]string `bson:"config,omitempty" json:"config,omitempty"` // provider-specific: workgroup, database, region, cluster_id, etc.
}

// WarehouseCard is the structured "what this warehouse holds" summary
// used as the primary routing signal (design §5.5.2). Authored in the
// Data Sources UI and auto-filled by a packgen summarisation pass.
type WarehouseCard struct {
	SubjectAreas []string `bson:"subject_areas,omitempty" json:"subject_areas,omitempty"`
	KeyEntities  []string `bson:"key_entities,omitempty" json:"key_entities,omitempty"`
	KeyMetrics   []string `bson:"key_metrics,omitempty" json:"key_metrics,omitempty"`
}

// DefaultWarehouseID is the reserved id of the primary warehouse for
// legacy / migrated single-warehouse projects. The per-warehouse secret
// key for this id is the legacy "warehouse-credentials" (no migration),
// see warehouse.CredentialsKey.
const DefaultWarehouseID = "default"

type LLMConfig struct {
	Provider string            `bson:"provider" json:"provider"`
	Model    string            `bson:"model" json:"model"`
	Config   map[string]string `bson:"config,omitempty" json:"config,omitempty"` // provider-specific: project_id, location, host, etc.
}

// Project lifecycle state — the only value community knows about.
// Plugins may decode additional state strings via their own model
// types and may gate behavior on those; the community API treats
// non-"ready"/non-empty values as opaque and refuses discovery
// transitions.
const (
	// ProjectStateReady — normal project, discovery + analysis flows
	// behave the same as for any other project.
	ProjectStateReady = "ready"
)

// EffectiveState returns the state the runtime should treat the project
// as being in. Empty State is mapped to ProjectStateReady so legacy
// projects (created before this feature shipped) continue to work
// without a backfill migration.
func (p *Project) EffectiveState() string {
	if p.State == "" {
		return ProjectStateReady
	}
	return p.State
}

// EffectiveLanguage returns the configured output language for narrative
// fields (insight text, recommendation text, /ask answers). Empty is
// mapped to "English" so legacy projects keep their pre-feature
// behavior without a backfill migration.
func (p *Project) EffectiveLanguage() string {
	if p.Language == "" {
		return "English"
	}
	return p.Language
}

// EffectiveValidationEnabled resolves the per-project validation
// toggle. Nil pointer → true (default-on for legacy projects). The
// matching helper on the agent's models.Project must stay in sync.
func (p *Project) EffectiveValidationEnabled() bool {
	if p.ValidationEnabled == nil {
		return true
	}
	return *p.ValidationEnabled
}

// EffectiveClarifyingQuestionsEnabled resolves the per-project clarifying-
// questions toggle. Nil pointer → true (default-on; users opt out). The
// matching helper on the agent's models.Project must stay in sync.
func (p *Project) EffectiveClarifyingQuestionsEnabled() bool {
	if p.ClarifyingQuestionsEnabled == nil {
		return true
	}
	return *p.ClarifyingQuestionsEnabled
}

// EffectiveReflectionEnabled resolves the per-project reflection / Discovery
// Ledger toggle. Nil pointer → true (default-on; users opt out). The matching
// helper on the agent's models.Project must stay in sync.
func (p *Project) EffectiveReflectionEnabled() bool {
	if p.ReflectionEnabled == nil {
		return true
	}
	return *p.ReflectionEnabled
}

// EffectiveAskSuggestionsEnabled resolves the per-project suggested-questions
// toggle. Nil pointer → true (default-on; users opt out because it makes
// automatic LLM calls).
func (p *Project) EffectiveAskSuggestionsEnabled() bool {
	if p.AskSuggestionsEnabled == nil {
		return true
	}
	return *p.AskSuggestionsEnabled
}

// EffectiveSmartOverflowEnabled resolves the per-project smart-overflow toggle.
// Nil pointer → true (default-on). The matching helper on the agent's
// models.Project must stay in sync.
func (p *Project) EffectiveSmartOverflowEnabled() bool {
	if p.SmartOverflowEnabled == nil {
		return true
	}
	return *p.SmartOverflowEnabled
}

// EffectivePromptCacheEnabled resolves prompt caching for this project:
// the project field when set, else the legacy LLM.Config["prompt_cache"]
// entry, else on. Matches gollm.PromptCacheEnabled's rule for the legacy
// value — anything that is not a case-insensitive "false" means on.
func (p *Project) EffectivePromptCacheEnabled() bool {
	if p == nil {
		return true
	}
	if p.PromptCacheEnabled != nil {
		return *p.PromptCacheEnabled
	}
	return !strings.EqualFold(strings.TrimSpace(p.LLM.Config[gollm.PromptCacheKey]), "false")
}

// EffectiveReasoningEnabled resolves the per-project reasoning toggle.
// Nil -> false (opt-in). Since #407 this is the MIGRATION SEED for every
// layer and then the dual-write mirror of the default layer; per-layer
// reasoning is resolved through LayerSpec. Keep the two copies in sync.
func (p *Project) EffectiveReasoningEnabled() bool {
	if p.ReasoningEnabled == nil {
		return false
	}
	return *p.ReasoningEnabled
}

// EffectiveRecommendationVerdicts resolves the per-project set of validation
// verdicts eligible for recommendation generation. Sanitises the stored
// strings and falls back to {confirmed, supported} when unset/empty — today's
// hardcoded IsTerminalPositive filter. The matching helper on the agent's
// models.Project must stay in sync.
func (p *Project) EffectiveRecommendationVerdicts() []valmodels.Status {
	parsed := valmodels.ParseStatuses(p.RecommendationVerdicts)
	if len(parsed) == 0 {
		return valmodels.DefaultRecommendationVerdicts()
	}
	return parsed
}

// EffectiveWarehouses returns the project's warehouses, synthesising a
// single "default" warehouse from the legacy Warehouse field when the
// Warehouses slice is empty. This lets multi-warehouse code treat legacy
// / single-warehouse projects uniformly with no data migration. Returns
// nil when the project has no warehouse configured at all.
func (p *Project) EffectiveWarehouses() []WarehouseConfig {
	if len(p.Warehouses) > 0 {
		return p.Warehouses
	}
	if p.Warehouse.Provider != "" {
		wh := p.Warehouse
		// The legacy singular warehouse IS the default/primary datasource; force
		// its id to the reserved default (never honour a stray incoming
		// warehouse.id). This keeps its credentials on the legacy
		// "warehouse-credentials" key — CredentialsKey(default) == that key — so
		// existing single-warehouse projects keep working; a non-default id would
		// send the agent to a namespaced key the UI/API never wrote.
		wh.ID = DefaultWarehouseID
		return []WarehouseConfig{wh}
	}
	return nil
}

// PrimaryWarehouse returns the project's primary warehouse — the entry
// whose ID matches PrimaryWarehouseID, or the first warehouse when the
// primary id is unset/unknown. Returns a zero WarehouseConfig (Provider
// == "") when the project has no warehouse configured.
func (p *Project) PrimaryWarehouse() WarehouseConfig {
	whs := p.EffectiveWarehouses()
	if len(whs) == 0 {
		return WarehouseConfig{}
	}
	if p.PrimaryWarehouseID != "" {
		for _, w := range whs {
			// Normalize an empty stored id to the reserved default before
			// comparing, matching WarehouseByID — else a project whose primary
			// is an id-less default entry (with PrimaryWarehouseID="default")
			// would miss here and fall back to the first warehouse.
			wid := w.ID
			if wid == "" {
				wid = DefaultWarehouseID
			}
			if wid == p.PrimaryWarehouseID {
				return w
			}
		}
	}
	return whs[0]
}

// WarehouseByID returns the warehouse with the given id. An empty id
// resolves to the primary warehouse. The bool is false when no matching
// warehouse exists (or the project has none configured).
func (p *Project) WarehouseByID(id string) (WarehouseConfig, bool) {
	if id == "" {
		wh := p.PrimaryWarehouse()
		return wh, wh.Provider != ""
	}
	for _, w := range p.EffectiveWarehouses() {
		wid := w.ID
		if wid == "" {
			wid = DefaultWarehouseID
		}
		if wid == id {
			return w, true
		}
	}
	return WarehouseConfig{}, false
}

// CacheHash identifies this datasource's CONFIGURATION — everything that
// decides what discovery would find in it.
//
// It is the key the schema cache is written under, and the only thing telling
// a cached row that describes this datasource as it is now from one describing
// it as it used to be. Anything reading that cache has to filter by it, or it
// reads a previous configuration's answer and presents it as current.
//
// The status on the project is not a substitute. An index run can finish ready
// while one datasource failed to re-index — the primary is mandatory and the
// rest are best-effort — and that datasource's rows then still describe the
// configuration it had before the edit.
func (w WarehouseConfig) CacheHash() string {
	return warehouse.ConfigHash(
		w.Provider, w.ProjectID, w.Location,
		w.Datasets, w.FilterField, w.FilterValue, w.Config,
	)
}

// --- Per-layer LLM providers and models (#407) ---

// LLMLayerConfig packages the project's LLM configuration for llmlayer, which
// owns the legacy-versus-plural reading rules.
//
// The rules live there, not here, because both copies of this struct — the
// API's and the agent's — have to agree on three-branch blurb semantics, the
// default-row inheritance and the per-layer reasoning and prompt-cache
// resolution. Duplicating that logic is how two surfaces end up resolving the
// same document differently.
func (p *Project) LLMLayerConfig() llmlayer.ProjectConfig {
	if p == nil {
		return llmlayer.ProjectConfig{}
	}
	cfg := llmlayer.ProjectConfig{
		Providers:   p.LLMProviders,
		LayerModels: p.LayerModels,
		Version:     p.LLMConfigVersion,
		Legacy: llmlayer.Legacy{
			Provider:    p.LLM.Provider,
			Model:       p.LLM.Model,
			Config:      p.LLM.Config,
			Reasoning:   p.ReasoningEnabled,
			PromptCache: p.PromptCacheEnabled,
		},
	}
	if p.BlurbLLM != nil {
		cfg.Legacy.Blurb = &llmlayer.LegacyBlurb{
			Provider: p.BlurbLLM.Provider,
			Model:    p.BlurbLLM.Model,
			Config:   p.BlurbLLM.Config,
		}
	}
	return cfg
}

// LLMConfigured reports whether this project has been configured for
// per-layer models. A project that has not been is refused at StartRun and by
// every layer resolver, and the dashboard sends the user to settings.
func (p *Project) LLMConfigured() bool {
	return p.LLMLayerConfig().Configured()
}

// EffectiveLLMProviders returns the project's provider entries, synthesising
// them from the legacy LLM / BlurbLLM fields for a project that predates
// per-layer models — the same read-time synthesis EffectiveWarehouses does,
// so no backfill migration is needed to READ an old document.
func (p *Project) EffectiveLLMProviders() []llmlayer.ProviderEntry {
	return p.LLMLayerConfig().EffectiveProviders()
}

// LLMProviderByID returns the provider entry with the given id; an empty id
// resolves to the reserved default entry.
func (p *Project) LLMProviderByID(id string) (llmlayer.ProviderEntry, bool) {
	return p.LLMLayerConfig().ProviderByID(id)
}

// DefaultLLMProvider returns the project's default provider entry — always
// the reserved id "default", which is why an older image reading
// llm-credentials still finds the right key.
func (p *Project) DefaultLLMProvider() llmlayer.ProviderEntry {
	return p.LLMLayerConfig().DefaultProvider()
}

// EffectiveLayerModel resolves one layer's (provider entry, model) pair.
func (p *Project) EffectiveLayerModel(layer string) llmlayer.LayerModel {
	return p.LLMLayerConfig().EffectiveLayerModel(layer)
}

// LayerSpec resolves a layer to a fully merged provider spec, refusing an
// unconfigured project with llmlayer.ErrLLMNotConfigured. Every path that
// runs product work uses this.
func (p *Project) LayerSpec(layer string) (llmlayer.LayerSpec, error) {
	return p.LLMLayerConfig().Spec(layer)
}

// LayerSpecUnchecked resolves a layer WITHOUT the configuration gate, for the
// paths that must work on an unconfigured project: the settings pre-fill, the
// per-layer connection test, schema indexing and the support bundle.
func (p *Project) LayerSpecUnchecked(layer string) (llmlayer.LayerSpec, error) {
	return p.LLMLayerConfig().SpecUnchecked(layer)
}

// SeedLLMLayersFromLegacy fills LLMProviders and LayerModels from the
// project's current single-provider configuration and stamps the config
// version, so the forced trip through settings is a review-and-confirm rather
// than a seventeen-row data-entry exercise.
//
// A no-op when the project has no provider to seed from.
func (p *Project) SeedLLMLayersFromLegacy() {
	providers, layers := p.LLMLayerConfig().SeedFromLegacy()
	if len(providers) == 0 {
		return
	}
	p.LLMProviders = providers
	p.LayerModels = layers
	p.LLMConfigVersion = llmlayer.ConfigVersion
}
