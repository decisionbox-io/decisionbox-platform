package models

import (
	"os"
	"strconv"
	"strings"
	"time"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	valmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models/validation"
)

// Project represents a DecisionBox project configuration.
// Stored in MongoDB "projects" collection.
type Project struct {
	ID          string `bson:"_id,omitempty" json:"id"`
	Name        string `bson:"name" json:"name"`
	Description string `bson:"description,omitempty" json:"description,omitempty"`
	Domain      string `bson:"domain" json:"domain"`
	Category    string `bson:"category" json:"category"`

	// OrgID / AllowedRoles mirror the API model's project-ACL fields (#321) so
	// the two struct definitions stay in sync (see services/api/models/project.go).
	// The agent does not enforce project access itself — it runs a run it was
	// handed — but decoding these fields keeps round-trips lossless.
	OrgID        string   `bson:"org_id,omitempty" json:"org_id,omitempty"`
	AllowedRoles []string `bson:"allowed_roles,omitempty" json:"allowed_roles,omitempty"`

	// Warehouse is the LEGACY single-warehouse field, dual-written to the
	// primary and read by all existing agent code. Multi-warehouse code
	// reads through EffectiveWarehouses()/PrimaryWarehouse(), which fall
	// back to this field when Warehouses is empty (no data migration
	// needed). Keep in sync with the API model.
	Warehouse WarehouseConfig `bson:"warehouse" json:"warehouse"`

	// Warehouses is the full set of SQL data sources (enterprise
	// multi-warehouse). Empty for legacy / single-warehouse projects.
	Warehouses []WarehouseConfig `bson:"warehouses,omitempty" json:"warehouses,omitempty"`

	// PrimaryWarehouseID names the default warehouse. Empty resolves to
	// the first entry (or the synthesised "default" for legacy projects).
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
	// LLMConfigRevision is the API's conditional-write pin for the per-layer
	// configuration. The agent never writes it and resolves nothing from it;
	// it is decoded so the two copies of this document do not drift, which is
	// the same reason the rest of the LLM fields are duplicated here.
	LLMConfigRevision int `bson:"llm_config_revision,omitempty" json:"llm_config_revision,omitempty"`

	Profile map[string]interface{} `bson:"profile,omitempty" json:"profile,omitempty"`

	// BusinessSummary is the LLM-authored "what this business does" summary
	// distilled from the project's knowledge sources (written by the API/sources
	// pipeline). The agent reads it as a compact "what is this project" anchor for
	// ask-serve. Empty until the first source is indexed. Keep in sync with the
	// API's models.Project copy.
	BusinessSummary string `bson:"business_summary,omitempty" json:"business_summary,omitempty"`

	// Prompts — editable by the user. Seeded from domain pack defaults on creation.
	// Agent reads prompts from here (not from the domain pack binary).
	Prompts *ProjectPrompts `bson:"prompts,omitempty" json:"prompts,omitempty"`

	// CategoryWeights is the project-wide override of a risk category's
	// pack-declared weight. Mirrors the API model's field, which carries the
	// reasoning for the scope; the agent folds it into the scoring config it
	// pins on the run.
	CategoryWeights map[string]float64 `bson:"category_weights,omitempty" json:"category_weights,omitempty"`

	// Language is the human-readable output language for narrative
	// fields (insight names/descriptions, recommendation titles, etc).
	// Substituted into prompts as {{LANGUAGE}}. Empty resolves to
	// "English" via EffectiveLanguage so legacy projects keep their
	// pre-feature behavior.
	Language string `bson:"language,omitempty" json:"language,omitempty"`

	// State tracks the project's lifecycle stage. Empty State is treated
	// as ProjectStateReady — see EffectiveState. Plugins may decode
	// additional state strings via their own model types.
	State string `bson:"state,omitempty" json:"state,omitempty"`

	Status        string     `bson:"status" json:"status"`
	LastRunAt     *time.Time `bson:"last_run_at,omitempty" json:"last_run_at,omitempty"`
	LastRunStatus string     `bson:"last_run_status,omitempty" json:"last_run_status,omitempty"`

	SchemaIndexStatus    string     `bson:"schema_index_status,omitempty" json:"schema_index_status,omitempty"`
	SchemaIndexError     string     `bson:"schema_index_error,omitempty" json:"schema_index_error,omitempty"`
	SchemaIndexUpdatedAt *time.Time `bson:"schema_index_updated_at,omitempty" json:"schema_index_updated_at,omitempty"`

	// ValidationEnabled is the per-project toggle for the LLM-native
	// verifier + refuter pipeline (Phase 4.5 / 5.5 of the orchestrator).
	// Nil pointer means "use the deployment default" — see
	// EffectiveValidationEnabled. When false, the orchestrator skips
	// validation and stamps every insight + recommendation with
	// combined: "validation_disabled" (cost saver). The user can still
	// trigger manual validation per item from the dashboard; that path
	// reads the same field via EffectiveValidationEnabled at click time.
	ValidationEnabled *bool `bson:"validation_enabled,omitempty" json:"validation_enabled,omitempty"`

	// ClarifyingQuestionsEnabled is the per-project toggle for the discovery
	// clarifying-questions loop. Nil pointer means "use the deployment default"
	// — see EffectiveClarifyingQuestionsEnabled (default-on; users opt out in
	// Settings). When false, the orchestrator skips question generation. The
	// api's models.Project holds the matching field — keep the two in sync.
	ClarifyingQuestionsEnabled *bool `bson:"clarifying_questions_enabled,omitempty" json:"clarifying_questions_enabled,omitempty"`

	// ReflectionEnabled is the per-project toggle for the end-of-run reflection /
	// Discovery Ledger phase. Nil pointer means "use the deployment default" —
	// see EffectiveReflectionEnabled (default-on; users opt out in Settings). The
	// api's models.Project holds the matching field — keep the two in sync.
	ReflectionEnabled *bool `bson:"reflection_enabled,omitempty" json:"reflection_enabled,omitempty"`

	// SmartOverflowEnabled is the per-project toggle for the analysis picker's
	// smart budget-overflow handling (dedup + "also examined" breadcrumb +
	// tighter re-compaction of survivors, instead of plainly dropping the
	// lowest-scored steps). Nil pointer means "use the default" — see
	// EffectiveSmartOverflowEnabled (default on). It only changes behaviour when
	// picked evidence exceeds the model-window budget, so on big-window models
	// it is inert regardless of the setting.
	SmartOverflowEnabled *bool `bson:"smart_overflow_enabled,omitempty" json:"smart_overflow_enabled,omitempty"`

	// ReasoningEnabled is the model-agnostic per-project "Enable reasoning"
	// toggle. Nil / false means "off" (= today, no reasoning param, no
	// exploration headroom) — reasoning is opt-in, so unlike the validation /
	// smart-overflow toggles this defaults OFF. When true the model is treated
	// as reasoning-effective for every provider: it gets window-budgeted
	// exploration output headroom (so a long hidden chain-of-thought doesn't
	// truncate the action) and the request carries ReasoningEffort=on (which
	// providers that wire native thinking, e.g. Ollama, act on — capability-
	// gated — and others ignore).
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

	// RecommendationVerdicts is the per-project set of validation verdicts
	// that make an insight eligible for recommendation generation. Empty /
	// unset means "use the default" ({confirmed, supported} — today's
	// hardcoded IsTerminalPositive filter). Selectable values are the five
	// user-facing per-claim verdicts (confirmed, supported, partial,
	// unverifiable, rejected); insights whose validation never ran
	// (validation_disabled / nil) stay eligible fail-open regardless. The
	// agent reads its own copy of this field via the agent's models.Project —
	// keep the API models.Project definition in sync.
	RecommendationVerdicts []string `bson:"recommendation_verdicts,omitempty" json:"recommendation_verdicts,omitempty"`

	CreatedAt time.Time `bson:"created_at" json:"created_at"`
	UpdatedAt time.Time `bson:"updated_at" json:"updated_at"`
}

// ProjectPrompts holds all prompts for a project.
// Seeded from domain pack defaults. Editable by the user.
type ProjectPrompts struct {
	// Exploration is the main autonomous exploration system prompt.
	Exploration string `bson:"exploration" json:"exploration"`

	// Recommendations is the prompt for generating actionable recommendations.
	Recommendations string `bson:"recommendations" json:"recommendations"`

	// BaseContext is shared context prepended to exploration, analysis, and recommendation prompts.
	BaseContext string `bson:"base_context" json:"base_context"`

	// AnalysisAreas maps area ID to its config + prompt.
	// Includes both domain pack defaults and user-added custom areas.
	AnalysisAreas map[string]AnalysisAreaConfig `bson:"analysis_areas" json:"analysis_areas"`

	// RiskTaxonomy is the pack's risk classes as seeded onto this project.
	// Warehouse-scoped, for the reason the API model's copy states. Read by
	// the agent to resolve each area's severity weight and risk flags.
	RiskTaxonomy []gomodels.RiskCategory `bson:"risk_taxonomy,omitempty" json:"risk_taxonomy,omitempty"`
}

// AnalysisAreaConfig holds the configuration for a single analysis area.
// Stored per-project so users can edit prompts and add custom areas.
type AnalysisAreaConfig struct {
	Name        string   `bson:"name" json:"name"`
	Description string   `bson:"description" json:"description"`
	Keywords    []string `bson:"keywords" json:"keywords"`
	Prompt      string   `bson:"prompt" json:"prompt"`
	IsBase      bool     `bson:"is_base" json:"is_base"`     // true = came from domain pack
	IsCustom    bool     `bson:"is_custom" json:"is_custom"` // true = user-created
	Priority    int      `bson:"priority" json:"priority"`
	Enabled     bool     `bson:"enabled" json:"enabled"` // user can disable areas

	// RiskCategories and SeverityWeight are the area's half of the severity
	// weight — which risk classes a finding here belongs to, and the override
	// for an area weighted differently from the rest of its categories.
	// Mirrors the API model; see PackAnalysisArea for why the override is a
	// pointer.
	RiskCategories []string `bson:"risk_categories,omitempty" json:"risk_categories,omitempty"`
	SeverityWeight *float64 `bson:"severity_weight,omitempty" json:"severity_weight,omitempty"`
}

// WarehouseConfig holds data warehouse connection settings.
// Keep in sync with the API model's WarehouseConfig.
type WarehouseConfig struct {
	// ID is the stable, immutable identifier of this warehouse within the
	// project ("default" for a legacy/migrated primary). Keys the
	// per-warehouse secret, schema cache, Qdrant points, and scope.
	ID string `bson:"id,omitempty" json:"id,omitempty"`
	// Label is the human-readable UI name.
	Label string `bson:"label,omitempty" json:"label,omitempty"`
	// Description is the warehouse-card headline (primary routing signal).
	Description string `bson:"description,omitempty" json:"description,omitempty"`
	// Card is the structured routing card (subject areas/entities/metrics).
	Card *WarehouseCard `bson:"card,omitempty" json:"card,omitempty"`
	// Domain is the per-warehouse domain-pack binding.
	Domain string `bson:"domain,omitempty" json:"domain,omitempty"`
	// Category is the per-warehouse domain-pack category id, seeded when
	// this datasource's pack is accepted. Empty falls back to
	// Project.Category. Keep in sync with the API model.
	Category string `bson:"category,omitempty" json:"category,omitempty"`
	// Prompts are the per-warehouse discovery prompts, seeded from this
	// datasource's domain pack at accept. Empty falls back to
	// Project.Prompts. Discovery scoped to this datasource reads these.
	// Keep in sync with the API model.
	Prompts *ProjectPrompts `bson:"prompts,omitempty" json:"prompts,omitempty"`
	// Profile is the per-warehouse project profile, seeded at accept.
	// Empty falls back to Project.Profile. Keep in sync with the API model.
	Profile map[string]interface{} `bson:"profile,omitempty" json:"profile,omitempty"`

	Provider  string `bson:"provider" json:"provider"`
	ProjectID string `bson:"project_id,omitempty" json:"project_id,omitempty"`
	Location  string `bson:"location,omitempty" json:"location,omitempty"`

	Datasets []string `bson:"datasets" json:"datasets"`

	FilterField string `bson:"filter_field,omitempty" json:"filter_field,omitempty"`
	FilterValue string `bson:"filter_value,omitempty" json:"filter_value,omitempty"`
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

// WarehouseCard mirrors the API model — the structured routing card.
type WarehouseCard struct {
	SubjectAreas []string `bson:"subject_areas,omitempty" json:"subject_areas,omitempty"`
	KeyEntities  []string `bson:"key_entities,omitempty" json:"key_entities,omitempty"`
	KeyMetrics   []string `bson:"key_metrics,omitempty" json:"key_metrics,omitempty"`
}

// DefaultWarehouseID is the reserved id of the primary warehouse for
// legacy / single-warehouse projects (secret under the legacy
// "warehouse-credentials" key — see warehouse.CredentialsKey).
const DefaultWarehouseID = "default"

func (w *WarehouseConfig) GetDatasets() []string {
	return w.Datasets
}

type LLMConfig struct {
	Provider string            `bson:"provider" json:"provider"`
	Model    string            `bson:"model" json:"model"`
	Config   map[string]string `bson:"config,omitempty" json:"config,omitempty"` // provider-specific: project_id, location, host, etc.
}

// Project lifecycle state — the only value the agent knows about.
// Mirrored from the API model so both processes can refer to it by
// name without importing across module boundaries.
const (
	ProjectStateReady = "ready"
)

// EffectiveState returns the state the runtime should treat the project
// as being in. Empty State is mapped to ProjectStateReady so legacy
// projects (created before pack generation existed) continue to work.
func (p *Project) EffectiveState() string {
	if p.State == "" {
		return ProjectStateReady
	}
	return p.State
}

// EffectiveLanguage returns the configured output language for narrative
// fields. Empty is mapped to "English" so legacy projects keep their
// pre-feature behavior without a backfill migration.
func (p *Project) EffectiveLanguage() string {
	if p.Language == "" {
		return "English"
	}
	return p.Language
}

// EffectiveValidationEnabled resolves the per-project validation toggle.
// Returns true when the field is unset (default-on for legacy projects
// that pre-date the toggle, and for any project the user has not
// explicitly opted out of). Returns the stored value when set.
//
// The deployment-wide VALIDATION_ENABLED=false (forwarded from the API) wins
// over the project setting; it must match the API's models.ValidationSwitchedOff.
func (p *Project) EffectiveValidationEnabled() bool {
	if on, err := strconv.ParseBool(strings.TrimSpace(os.Getenv("VALIDATION_ENABLED"))); err == nil && !on {
		return false
	}
	if p.ValidationEnabled == nil {
		return true
	}
	return *p.ValidationEnabled
}

// EffectiveClarifyingQuestionsEnabled resolves the per-project clarifying-
// questions toggle. Returns true when unset (default-on for legacy projects and
// any project the user has not explicitly opted out of); returns the stored
// value when set. The api's models.Project holds the matching helper.
func (p *Project) EffectiveClarifyingQuestionsEnabled() bool {
	if p.ClarifyingQuestionsEnabled == nil {
		return true
	}
	return *p.ClarifyingQuestionsEnabled
}

// EffectiveReflectionEnabled resolves the per-project reflection / Discovery
// Ledger toggle. Returns true when unset (default-on) and the stored value when
// set. The api's models.Project holds the matching helper.
func (p *Project) EffectiveReflectionEnabled() bool {
	if p.ReflectionEnabled == nil {
		return true
	}
	return *p.ReflectionEnabled
}

// EffectiveSmartOverflowEnabled resolves the per-project smart-overflow toggle.
// Returns true when unset (default-on for legacy projects and any project the
// user has not explicitly opted out of); returns the stored value when set.
func (p *Project) EffectiveSmartOverflowEnabled() bool {
	if p.SmartOverflowEnabled == nil {
		return true
	}
	return *p.SmartOverflowEnabled
}

// EffectivePromptCacheEnabled resolves prompt caching for this project: the
// project field when set, else the legacy LLM.Config["prompt_cache"] entry,
// else on. Mirrors the API-side helper — keep the two in sync.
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
// verdicts that make an insight eligible for recommendation generation.
// Sanitises the stored strings (case-insensitive, unknowns/dupes dropped)
// and falls back to the default {confirmed, supported} when unset or empty —
// so legacy projects reproduce today's hardcoded IsTerminalPositive filter
// exactly. The matching helper on the API's models.Project must stay in sync.
func (p *Project) EffectiveRecommendationVerdicts() []valmodels.Status {
	parsed := valmodels.ParseStatuses(p.RecommendationVerdicts)
	if len(parsed) == 0 {
		return valmodels.DefaultRecommendationVerdicts()
	}
	return parsed
}

// EffectiveWarehouses returns the project's warehouses, synthesising a
// single "default" warehouse from the legacy Warehouse field when the
// Warehouses slice is empty (no data migration needed). Returns nil when
// no warehouse is configured. Keep in sync with the API model.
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

// PrimaryWarehouse returns the primary warehouse (matching
// PrimaryWarehouseID, else the first). Zero WarehouseConfig when none.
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

// WarehouseByID returns the warehouse with the given id; an empty id
// resolves to the primary. The bool is false when no match exists.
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
