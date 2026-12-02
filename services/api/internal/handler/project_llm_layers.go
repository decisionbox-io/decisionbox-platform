package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/libs/go-common/policy"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/managedai"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// normalizeLLMLayerConfig canonicalises a request's per-layer configuration
// in place: provider-entry ids and layer provider references are normalised
// so an id-less entry and an explicit "default" are one entry everywhere, and
// empty maps become nil so the repository's clear path can fire.
func normalizeLLMLayerConfig(p *models.Project) {
	for i := range p.LLMProviders {
		p.LLMProviders[i].ID = llmlayer.NormalizeProviderID(strings.TrimSpace(p.LLMProviders[i].ID))
		p.LLMProviders[i].Provider = strings.TrimSpace(p.LLMProviders[i].Provider)
	}
	if len(p.LLMProviders) == 0 {
		p.LLMProviders = nil
	}
	if len(p.LayerModels) == 0 {
		p.LayerModels = nil
		return
	}
	for key, lm := range p.LayerModels {
		lm.ProviderID = llmlayer.NormalizeProviderID(strings.TrimSpace(lm.ProviderID))
		lm.Model = strings.TrimSpace(lm.Model)
		p.LayerModels[key] = lm
	}
}

// validateLLMLayerConfig checks a project's per-layer LLM configuration and
// returns a user-facing message, or "" when it is acceptable.
//
// Everything here is a client error worth naming precisely: a layer key typo
// would otherwise be stored and silently ignored forever, and a layer pointing
// at an entry that does not exist would quietly run on the default model.
// layerSpecForRequest resolves a layer's spec for a request path, applying the
// per-layer configuration gate only where it can be true.
//
// A managed deployment owns the whole AI configuration: managedai.Apply
// replaces it on every write, the dashboard hides the surface, and
// GetProject reports llm_config_required=false. So there is nothing for a
// user to review and nowhere to send them — and a project last written before
// #407 carries no version stamp at all, which would otherwise turn every
// existing cloud tenant's Ask into a 412 on upgrade. StartRun makes the same
// exemption; this is the read path's half of it.
func layerSpecForRequest(p *models.Project, layer string) (llmlayer.LayerSpec, error) {
	if managedai.Enabled() {
		return p.LayerSpecUnchecked(layer)
	}
	return p.LayerSpec(layer)
}

// validateEnvVarFallback rejects an env_var a project document may not name.
//
// Refusing it on write is what makes the rule visible: llmlayer drops an
// unsanctioned name silently on the read path (it has to — a refusal there
// would have to mean "use some other credential"), so without this the user
// would configure a fallback, get a 200, and find out at run time that it
// does nothing.
func validateEnvVarFallback(cfg map[string]string) string {
	name := strings.TrimSpace(cfg[llmlayer.EnvVarConfigKey])
	if name == "" || llmlayer.AllowedEnvVar(name) {
		return ""
	}
	return fmt.Sprintf("%s: %q is not a variable a project may read — name one the deployment exported for this purpose, starting %q",
		llmlayer.EnvVarConfigKey, name, llmlayer.EnvVarPrefix)
}

func validateLLMLayerConfig(p *models.Project) string {
	if len(p.LLMProviders) == 0 && len(p.LayerModels) == 0 {
		return ""
	}

	// --- provider entries ---
	seen := map[string]bool{}
	hasDefault := false
	for _, e := range p.LLMProviders {
		if err := llmlayer.ValidateProviderID(e.ID); err != nil {
			return "llm_providers: " + err.Error()
		}
		if seen[e.ID] {
			return fmt.Sprintf("llm_providers: duplicate provider id %q (an id-less entry and %q are the same entry)", e.ID, llmlayer.DefaultProviderID)
		}
		seen[e.ID] = true
		if e.ID == llmlayer.DefaultProviderID {
			hasDefault = true
		}
		if e.Provider == "" {
			return fmt.Sprintf("llm_providers: entry %q has no provider", e.ID)
		}
		if msg := validateLLMConfig(e.Provider, e.Config); msg != "" {
			return fmt.Sprintf("llm_providers[%s].config: %s", e.ID, strings.TrimPrefix(msg, "llm.config."))
		}
		if msg := validateEnvVarFallback(e.Config); msg != "" {
			return fmt.Sprintf("llm_providers[%s].config: %s", e.ID, msg)
		}
	}
	if len(p.LLMProviders) > 0 && !hasDefault {
		// The default entry is reserved, not a pointer: an older agent,
		// or a background worker resolves its credential from
		// the fixed "llm-credentials" key, so there must always be an entry
		// that owns it.
		return fmt.Sprintf("llm_providers: one entry must have the reserved id %q — it is the default every layer inherits and the only entry an older agent image can read credentials for", llmlayer.DefaultProviderID)
	}

	// --- layer rows ---
	if len(p.LayerModels) > 0 {
		def, ok := p.LayerModels[llmlayer.DefaultLayer]
		if !ok {
			return fmt.Sprintf("layer_models: a %q row is required — it is what every layer without its own row uses", llmlayer.DefaultLayer)
		}
		// The default row must name the reserved entry, which dualWriteLegacy
		// LLM depends on and only documented until now. The legacy mirror
		// copies the default row's endpoint into project.llm, while the
		// credential an older agent reads for it is fixed at
		// "llm-credentials" — the reserved entry's key. Pointing the row at a
		// secondary entry would therefore hand the reserved entry's
		// credential to the secondary entry's base_url on every mixed-version
		// deployment. Reconciling the secrets instead is not an option: it
		// would overwrite a stored credential behind the user's back.
		if id := llmlayer.NormalizeProviderID(def.ProviderID); id != llmlayer.DefaultProviderID {
			return fmt.Sprintf("layer_models[%s]: must use the %q provider entry, not %q — edit that entry to change what every layer inherits, or give the layers you want on %q their own rows",
				llmlayer.DefaultLayer, llmlayer.DefaultProviderID, id, id)
		}
	}
	cfg := p.LLMLayerConfig()
	for _, key := range sortedLayerKeys(p.LayerModels) {
		lm := p.LayerModels[key]
		if !llmlayer.ValidateLayerKey(key) {
			return fmt.Sprintf("layer_models: unknown layer %q", key)
		}
		if _, ok := cfg.ProviderByID(lm.ProviderID); !ok {
			return fmt.Sprintf("layer_models[%s]: no provider entry with id %q", key, lm.ProviderID)
		}
		spec, err := cfg.SpecUnchecked(key)
		if err != nil {
			return fmt.Sprintf("layer_models[%s]: %s", key, err.Error())
		}
		if msg := validateLLMConfig(spec.Provider, lm.Config); msg != "" {
			return fmt.Sprintf("layer_models[%s].config: %s", key, strings.TrimPrefix(msg, "llm.config."))
		}
		// The credential chain reads the MERGED config, so a layer row can
		// name an environment variable too and is held to the same rule.
		if msg := validateEnvVarFallback(lm.Config); msg != "" {
			return fmt.Sprintf("layer_models[%s].config: %s", key, msg)
		}
		// The layer's own pre-flight rule. Validate() applies it for a real
		// layer key; the default row is checked against every layer that would
		// inherit it, so "apply to all" with a reasoning model cannot sneak a
		// refused model into table descriptions.
		if err := spec.Validate(); err != nil {
			return fmt.Sprintf("layer_models[%s]: %s", key, err.Error())
		}
	}
	// Whatever the default row resolves to is also what an un-overridden
	// table-description layer will use, so it has to satisfy that layer's rule.
	if _, ok := p.LayerModels[llmlayer.DefaultLayer]; ok {
		if _, overridden := p.LayerModels[llmlayer.LayerTableDescriptions]; !overridden {
			spec, err := cfg.SpecUnchecked(llmlayer.LayerTableDescriptions)
			if err == nil {
				if err := spec.Validate(); err != nil {
					return fmt.Sprintf("layer_models[%s]: %s (set a separate %s model, or pick a non-reasoning default)",
						llmlayer.DefaultLayer, err.Error(), llmlayer.LayerTableDescriptions)
				}
			}
		}
	}
	return ""
}

// sortedLayerKeys gives validation a deterministic order so the SAME bad
// request always produces the same message — otherwise map iteration makes
// the error the client sees depend on chance.
func sortedLayerKeys(m map[string]llmlayer.LayerModel) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// checkLLMProviderEntriesAllowed runs the plan's provider allow-list for
// EVERY provider entry, not just the legacy llm.provider.
//
// Without the loop a tenant adds a disallowed provider as a secondary entry
// and uses it for every layer. It also closes a gap that predates this
// feature: blurb_llm.provider was never allow-listed at all.
func checkLLMProviderEntriesAllowed(ctx context.Context, p *models.Project) error {
	checker := policy.GetChecker()
	checked := map[string]bool{}
	for _, e := range p.EffectiveLLMProviders() {
		if e.Provider == "" || checked[e.Provider] {
			continue
		}
		checked[e.Provider] = true
		if err := checker.CheckLLMProviderAllowed(ctx, "", e.Provider); err != nil {
			return err
		}
	}
	return nil
}

// llmProviderRemovalConflict reports the layers that still reference a
// provider entry the request removes, so the user is told what to reassign
// rather than discovering later that a layer silently fell back.
//
// Returns "" when the removal is acceptable.
func llmProviderRemovalConflict(existing, incoming *models.Project) string {
	if len(incoming.LLMProviders) == 0 {
		// Clearing the whole configuration also clears the layer rows; there
		// is nothing left to dangle.
		return ""
	}
	kept := map[string]bool{}
	for _, e := range incoming.LLMProviders {
		kept[llmlayer.NormalizeProviderID(e.ID)] = true
	}
	// Only entries that actually EXISTED can be removed. A layer naming an id
	// that was never there is a different mistake with a different message,
	// and validateLLMLayerConfig reports that one.
	existed := map[string]bool{}
	for _, e := range existing.LLMProviders {
		existed[llmlayer.NormalizeProviderID(e.ID)] = true
	}

	// Check against the layer set the write will leave behind.
	layers := incoming.LayerModels
	if layers == nil {
		layers = existing.LayerModels
	}
	orphaned := map[string][]string{}
	for key, lm := range layers {
		id := llmlayer.NormalizeProviderID(lm.ProviderID)
		if !kept[id] && existed[id] {
			orphaned[id] = append(orphaned[id], key)
		}
	}
	if len(orphaned) == 0 {
		return ""
	}
	ids := make([]string, 0, len(orphaned))
	for id := range orphaned {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		sort.Strings(orphaned[id])
		parts = append(parts, fmt.Sprintf("%q is still used by %s", id, strings.Join(orphaned[id], ", ")))
	}
	return "cannot remove a provider still in use: " + strings.Join(parts, "; ") + " — reassign those layers first"
}

// llmProviderRepointConflict reports the STORED layer rows a providers-only
// write would leave naming a model their connection no longer serves.
//
// The sibling of llmProviderRemovalConflict, for the edit that keeps an entry
// and moves the deployment underneath it. Repointing a connection does not
// touch the rows on it, and validation only asks that a model be non-empty,
// so the write succeeded and every layer on that entry asked the new endpoint
// for the old endpoint's model — on a project that stayed runnable, because
// rows are present and so the version stamp survives. Measured on a
// configured Bedrock project repointed to Ollama: configured stayed true and
// the row kept anthropic.claude-haiku-4-5-20251001-v1:0.
//
// Returns "" when the repoint is acceptable.
func llmProviderRepointConflict(
	storedEntries []llmlayer.ProviderEntry,
	storedRows map[string]llmlayer.LayerModel,
	incoming *models.Project,
	// afterMerge is what the entries resolve to once this write lands, for a
	// request that clears the list and leaves the resolver to synthesise them
	// from the legacy block.
	afterMerge []llmlayer.ProviderEntry,
) string {
	// Only STORED rows can be stranded. With none, "connections stored, no
	// models" is the gated, unrunnable state the settings page opens in, and
	// there is nothing pointing at the connection to invalidate.
	if len(storedRows) == 0 {
		return ""
	}

	// Trimmed as well as normalised, because normalizeLLMLayerConfig has not
	// run yet: NormalizeProviderID only maps "" onto the reserved id, and its
	// caller is what trims. An id arriving as " default" would miss here and
	// then become "default" on the way to storage, so the guard would skip
	// the very row the write strands.
	canonical := func(id string) string {
		return llmlayer.NormalizeProviderID(strings.TrimSpace(id))
	}
	// The entries as STORED, captured before the caller merged this request's
	// legacy fields onto the project. A document with rows and no entries of
	// its own resolves them through project.llm — which the merge has already
	// overwritten — so reading them now would compare the request against
	// itself and wave through a repoint that strands every row.
	before := map[string]llmlayer.ProviderEntry{}
	for _, e := range storedEntries {
		before[canonical(e.ID)] = e
	}
	// What the rows will resolve through AFTER this write, which is not
	// always what the request listed: clearing llm_providers leaves the
	// resolver synthesising entries from the legacy block, and
	// applyLLMLayerUpdate materialises exactly those when rows are present.
	// Reading the request's list alone meant an empty one skipped every row,
	// and a cleared list plus a different legacy block repointed a configured
	// project while keeping its old model ids.
	resolved := incoming.LLMProviders
	if len(resolved) == 0 {
		resolved = afterMerge
	}
	after := map[string]llmlayer.ProviderEntry{}
	for _, e := range resolved {
		after[canonical(e.ID)] = e
	}

	stranded := map[string][]string{}
	for key, lm := range storedRows {
		id := canonical(lm.ProviderID)
		b, had := before[id]
		a, kept := after[id]
		// A removal is a different mistake with a different message, and
		// llmProviderRemovalConflict reports that one.
		if !had || !kept {
			continue
		}
		if !entryRepointsRow(b, a, lm) {
			continue
		}
		stranded[id] = append(stranded[id], key)
	}
	if len(stranded) == 0 {
		return ""
	}

	ids := make([]string, 0, len(stranded))
	for id := range stranded {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		sort.Strings(stranded[id])
		parts = append(parts, fmt.Sprintf("%q is still used by %s", id, strings.Join(stranded[id], ", ")))
	}
	return "cannot repoint a provider still in use: " + strings.Join(parts, "; ") +
		" — send layer_models with this write so those layers name a model the new connection serves"
}

// entryRepointsRow reports whether an entry's edit moves the deployment a
// row's model was chosen from.
//
// The provider slug and the endpoint, and nothing else. A model belongs to
// the provider it was picked from, and an endpoint serves its own model, so
// either change leaves the stored model describing something that is no
// longer there. A region, a base URL or a TLS setting does not: it reaches
// the same catalogue, and refusing those would reject providers-only writes
// that are correct today.
//
// The same partition the dashboard applies when it clears a row's model on an
// entry edit, so the two ends agree on what invalidates a model.
func entryRepointsRow(before, after llmlayer.ProviderEntry, row llmlayer.LayerModel) bool {
	if strings.TrimSpace(before.Provider) != strings.TrimSpace(after.Provider) {
		return true
	}
	// The endpoint the row RESOLVES to, before and after. The row's config is
	// merged over the entry's, so a row that sets the key at all wins —
	// including setting it to empty, which is how a row opts out of an
	// entry's dedicated endpoint. Asking only whether the row's value is
	// non-empty read that opt-out as "absent" and refused a providers-only
	// change whose effective endpoint for this row did not move.
	return mergedEndpoint(before, row) != mergedEndpoint(after, row)
}

func mergedEndpoint(entry llmlayer.ProviderEntry, row llmlayer.LayerModel) string {
	if v, set := row.Config[llmlayer.EndpointIDConfigKey]; set {
		return strings.TrimSpace(v)
	}
	return strings.TrimSpace(entry.Config[llmlayer.EndpointIDConfigKey])
}

// dualWriteLegacyLLM mirrors the resolved layer configuration back onto the
// legacy fields, so an agent or background worker image
// older than this release keeps reading a truthful single-provider setup.
//
//	llm                  <- the default layer's (provider, model, merged config)
//	blurb_llm            <- the table-description layer, when it differs
//	reasoning_enabled    <- the default layer's resolved value
//	prompt_cache_enabled <- the default layer's resolved value
//
// It holds only because the default entry is always the reserved id "default",
// so llm-credentials is still its secret key.
func dualWriteLegacyLLM(p *models.Project) {
	if len(p.LayerModels) == 0 {
		return
	}
	cfg := p.LLMLayerConfig()
	def, err := cfg.SpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		return
	}

	p.LLM = models.LLMConfig{
		Provider: def.Provider,
		Model:    def.Model,
		Config:   legacyConfigFrom(def),
	}
	reasoning := def.Reasoning
	promptCache := def.PromptCache
	p.ReasoningEnabled = &reasoning
	p.PromptCacheEnabled = &promptCache

	// Re-resolved from the UPDATED project: the toggles above replaced
	// p.ReasoningEnabled / p.PromptCacheEnabled, and cfg still holds the
	// pointers it was built with. A table-description row that sets its own
	// model but inherits caching would otherwise be mirrored with the
	// previous value, so an older agent image indexed with a different
	// caching setting from the one a current image resolves.
	td, err := p.LLMLayerConfig().SpecUnchecked(llmlayer.LayerTableDescriptions)
	switch {
	case err != nil:
		// Leave the mirror as it is rather than guessing.
	case td.Target() == def.Target():
		// The same deployment as the default — compared on the whole target,
		// configuration included, because two rows can share a provider and
		// model while naming different endpoint_ids. An older image reusing
		// the analysis slot is then correct, and a stale override would make
		// it wrong.
		p.BlurbLLM = nil
	case !llmlayer.IsReservedProviderID(td.ProviderID):
		// The table-description layer is on a SECONDARY entry, whose
		// credential lives under a namespaced key an older image has never
		// heard of: it reads blurb-llm-credentials, then llm-credentials. So
		// a mirror here would point that image at a third-party endpoint
		// while handing it the primary credential.
		//
		// Clearing the mirror makes the older image fall back to the
		// analysis slot — the wrong MODEL, but an authorised call with a
		// credential that belongs to the endpoint receiving it. Current
		// images read the layer rows and are unaffected.
		p.BlurbLLM = nil
	default:
		p.BlurbLLM = &models.BlurbLLMConfig{
			Provider: td.Provider,
			Model:    td.Model,
			Config:   legacyConfigFrom(td),
		}
	}
}

// isNonNullJSON reports whether a field was sent with a real value, as
// opposed to absent or explicitly null.
func isNonNullJSON(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null"
}

// mirrorLegacyBlurbOntoTableDescriptions moves a legacy blurb_llm write onto
// the table-description ROW, which is what the product reads.
//
// An empty provider is the documented CLEAR: it has always meant "use the
// analysis model for table descriptions", so the row goes with it.
func mirrorLegacyBlurbOntoTableDescriptions(p *models.Project) {
	if p.LayerModels == nil {
		p.LayerModels = map[string]llmlayer.LayerModel{}
	}
	b := p.BlurbLLM
	if b == nil || b.Provider == "" {
		delete(p.LayerModels, llmlayer.LayerTableDescriptions)
		return
	}

	// A project can be configured on its ROWS while its entries were never
	// stored — the resolver synthesises them from the legacy fields. Appending
	// a blurb entry to that empty slice would produce a one-entry project with
	// no reserved default, which validation refuses with a message about an id
	// the user never typed. Materialise what the resolver already resolves to
	// first, so the append lands beside a real default entry.
	if len(p.LLMProviders) == 0 {
		p.LLMProviders = p.EffectiveLLMProviders()
	}

	// The entry the row will name: the reserved blurb slot, whose credential
	// key an older image already reads.
	entry := llmlayer.ProviderEntry{
		ID:       llmlayer.BlurbProviderID,
		Provider: b.Provider,
		Config:   llmlayer.ConnectionConfig(b.Config),
	}
	replaced := false
	providerChanged := false
	for i := range p.LLMProviders {
		if llmlayer.NormalizeProviderID(p.LLMProviders[i].ID) == llmlayer.BlurbProviderID {
			entry.Label = p.LLMProviders[i].Label
			providerChanged = p.LLMProviders[i].Provider != "" && p.LLMProviders[i].Provider != entry.Provider
			p.LLMProviders[i] = entry
			replaced = true
		}
	}
	if !replaced {
		p.LLMProviders = append(p.LLMProviders, entry)
	}

	// A blank model on a non-endpoint blurb override INHERITS the analysis
	// model — that is what the legacy resolver has always done, and it is a
	// shape clients still send. Writing the blank through produced a row
	// with no model and a 400 on a request that used to work.
	model := b.Model
	if strings.TrimSpace(model) == "" && strings.TrimSpace(b.Config[llmlayer.EndpointIDConfigKey]) == "" {
		model = p.LLM.Model
	}
	p.LayerModels[llmlayer.LayerTableDescriptions] = llmlayer.LayerModel{
		ProviderID: llmlayer.BlurbProviderID,
		Model:      model,
		Config:     llmlayer.ModelConfig(b.Config),
	}

	// The blurb entry is a SHARED entry, not a private slot, so its provider
	// change moves every row on it — exactly as the default entry's does.
	//
	// Nothing stops a project pointing SQL repair at the blurb entry; the
	// dashboard lists it like any other. A legacy client then switching
	// blurb_llm from Bedrock to OpenAI rewrote the entry and the
	// table-description row, and left SQL repair resolving to
	// openai + qwen.qwen3-32b-v1:0 — a 200 on the write and a provider
	// rejection on every repair afterwards. Rows on other entries are
	// explicitly elsewhere and are untouched.
	if !providerChanged {
		return
	}
	for key, lm := range p.LayerModels {
		if key == llmlayer.LayerTableDescriptions {
			continue
		}
		if llmlayer.NormalizeProviderID(lm.ProviderID) != llmlayer.BlurbProviderID {
			continue
		}
		lm.Model = model
		p.LayerModels[key] = lm
	}
}

// setDefaultRowToggle writes one of the two legacy project toggles onto the
// default row, where the per-layer resolution reads it. A nil pointer is the
// field being cleared, which removes the row entry rather than writing a
// value the user did not choose.
func setDefaultRowToggle(p *models.Project, key string, value *bool) {
	if p.LayerModels == nil {
		p.LayerModels = map[string]llmlayer.LayerModel{}
	}
	row := p.LayerModels[llmlayer.DefaultLayer]
	cfg := map[string]string{}
	for k, v := range row.Config {
		cfg[k] = v
	}
	if value == nil {
		delete(cfg, key)
	} else {
		cfg[key] = strconv.FormatBool(*value)
	}
	if len(cfg) == 0 {
		cfg = nil
	}
	row.Config = cfg
	if row.ProviderID == "" {
		row.ProviderID = llmlayer.DefaultProviderID
	}
	p.LayerModels[llmlayer.DefaultLayer] = row
}

// legacyConfigFrom renders a resolved spec's merged config for the legacy
// mirror.
//
// prompt_cache and reasoning_enabled are written in as config entries too,
// not only onto the project fields, because that is where an older image's
// provider factory reads prompt caching from and where the orchestrator ORs
// reasoning in from.
func legacyConfigFrom(spec llmlayer.LayerSpec) map[string]string {
	if len(spec.Config) == 0 && !spec.Reasoning && spec.PromptCache {
		return nil
	}
	out := make(map[string]string, len(spec.Config)+2)
	for k, v := range spec.Config {
		out[k] = v
	}
	out[gollm.PromptCacheKey] = boolConfigValue(spec.PromptCache)
	if spec.Reasoning {
		out[gollm.ReasoningEnabledKey] = "true"
	} else {
		delete(out, gollm.ReasoningEnabledKey)
	}
	return out
}

func boolConfigValue(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// layerDescriptorsResponse is the body of GET /api/v1/llm/layers.
type layerDescriptorsResponse struct {
	// Version is llmlayer.ConfigVersion — the generation a project must be
	// configured at. The dashboard compares it with the project's own.
	Version int                   `json:"version"`
	Layers  []llmlayer.Descriptor `json:"layers"`
	// DefaultLayerKey is the reserved layer_models key holding the pair every
	// layer without its own row inherits.
	DefaultLayerKey string `json:"default_layer_key"`
}

// ListLLMLayers returns the layer vocabulary as DATA, so the dashboard holds
// no copy of the list and a layer added server-side appears in the UI without
// a front-end release.
//
// GET /api/v1/llm/layers
func (h *ProvidersHandler) ListLLMLayers(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, layerDescriptorsResponse{
		Version:         llmlayer.ConfigVersion,
		Layers:          llmlayer.Layers(),
		DefaultLayerKey: llmlayer.DefaultLayer,
	})
}

// projectLLMConfigResponse is the body of GET
// /api/v1/projects/{id}/llm/config: the project's per-layer configuration as
// the settings page should render it.
type projectLLMConfigResponse struct {
	// Configured is false for a project that has never been through settings.
	Configured bool `json:"configured"`
	// Version is the project's stored llm_config_version.
	Version int `json:"version"`
	// RequiredVersion is llmlayer.ConfigVersion.
	RequiredVersion int `json:"required_version"`
	// Revision is the project's llm_config_revision — the conditional-write
	// pin. A client sends it back as if_llm_config_revision so a save made
	// from a stale page is refused rather than applied over whatever has
	// landed since.
	Revision int `json:"revision"`
	// Providers and LayerModels are the project's stored configuration, or —
	// for an unconfigured project — the values SEEDED from its legacy fields,
	// which is what makes the forced trip through settings a review rather
	// than a seventeen-row data-entry exercise.
	Providers   []llmlayer.ProviderEntry       `json:"providers"`
	LayerModels map[string]llmlayer.LayerModel `json:"layer_models"`
	// Seeded reports that EITHER half above is derived and not yet saved.
	// Kept as one flag because that is what it has always meant to a client;
	// the two below say which.
	Seeded bool `json:"seeded"`
	// SeededProviders and SeededLayerModels report the halves separately.
	//
	// The halves are seeded independently, so a project can have stored
	// connections and a derived default model, or the reverse. Reporting one
	// flag for both left a client unable to tell the user which values it
	// was asking them to review.
	SeededProviders   bool `json:"seeded_providers"`
	SeededLayerModels bool `json:"seeded_layer_models"`
}

// seedProjectLLMConfig fills whichever half of the configuration is not
// stored from the project's legacy fields.
//
// Each half independently, because they are stored independently: a PUT may
// carry llm_providers alone, and seeding only while BOTH halves were empty
// meant storing either one stood the other's seed down permanently. A legacy
// project whose connections had been written that way then lost the
// pre-filled model the seed was there to let someone review, and had to pick
// one nobody had chosen.
//
// The ROWS half additionally requires that the legacy model can belong to the
// connection the seeded row would name. The seeded default row names the
// reserved entry, and the legacy model was chosen for whatever project.llm
// pointed at — so where stored connections have since moved off that
// provider, pre-filling it would offer one provider's model id against
// another's endpoint. Leaving it blank asks the one question that has an
// honest answer.
func seedProjectLLMConfig(project *models.Project, resp *projectLLMConfigResponse) {
	if len(resp.Providers) > 0 && len(resp.LayerModels) > 0 {
		return
	}
	// Derived from a configuration whose entries still carry the legacy
	// model-scoped settings.
	//
	// SeedFromLegacy partitions the entries it resolves and materialises the
	// two toggles from what the layer RESOLVES to — both of which read the
	// stored entries. A providers-only write stores connection fields only,
	// so a legacy blurb_llm.config.prompt_cache of false resolved as the
	// project default of true and the pre-fill offered to turn caching ON for
	// table descriptions. Restoring the settings before the derivation lets
	// the partition and the resolution both see them, instead of putting them
	// back afterwards and racing the toggles.
	derive := project.LLMLayerConfig()
	derive.Providers = withLegacyModelConfig(derive.Providers, project)
	entries, rows := derive.SeedFromLegacy()

	if len(resp.Providers) == 0 && len(entries) > 0 {
		// Unstripped when the ROWS are stored. SeedFromLegacy partitions the
		// pair it returns, moving each entry's model-scoped half onto the
		// rows it also derives — but those rows are not used when real ones
		// exist, so a legacy token cap ended up in neither half of the form
		// and an unchanged save deleted a live setting. Handing the entries
		// over whole lets the dashboard's own materialisation move them onto
		// the stored rows, which is what it is for.
		if len(resp.LayerModels) > 0 {
			resp.Providers = project.EffectiveLLMProviders()
		} else {
			resp.Providers = entries
		}
		resp.SeededProviders = true
	}
	if len(resp.LayerModels) == 0 && len(rows) > 0 {
		if kept := seedableRows(project, resp.Providers, rows); len(kept) > 0 {
			// The default row's two toggles come from what the layer
			// RESOLVES to, which merges the entry's config over the
			// project-level fields. SeedFromLegacy reads only the latter, so
			// a stored default entry carrying prompt_cache=false was
			// pre-filled as true and saving the untouched form turned
			// caching back on.
			if row, ok := kept[llmlayer.DefaultLayer]; ok {
				// The project as STORED, not `derive`: the legacy model
				// config has been merged onto derive's entries so the
				// partition can recover settings a providers-only write
				// dropped, and an override taken from there would be the
				// legacy value wearing a stored entry's clothes.
				row.Config = withEntryToggles(row.Config, project.LLMLayerConfig())
				kept[llmlayer.DefaultLayer] = row
			}
			resp.LayerModels = kept
			resp.SeededLayerModels = true
		}
	}
	resp.Seeded = resp.SeededProviders || resp.SeededLayerModels
}

// sameConnection reports whether two entries describe the same deployment,
// comparing the WHOLE connection rather than the provider and endpoint alone.
//
// Stricter than the repoint guard on purpose, and for the opposite reason. The
// guard is a REFUSAL, so it only fires where a model is certainly invalidated
// and a region change is left alone. This is a SUGGESTION, and the cost of
// withholding one is a blank field the user fills in, while the cost of a
// wrong one is a model id saved against a deployment that cannot serve it —
// two Ollama hosts serve whatever each has installed, so they are not
// interchangeable however alike their entries look.
func sameConnection(a, b llmlayer.ProviderEntry) bool {
	if strings.TrimSpace(a.Provider) != strings.TrimSpace(b.Provider) {
		return false
	}
	return llmlayer.ConfigKey(gollm.ProviderConfig(llmlayer.ConnectionConfig(a.Config))) ==
		llmlayer.ConfigKey(gollm.ProviderConfig(llmlayer.ConnectionConfig(b.Config)))
}

// withLegacyModelConfig restores onto each stored entry the model-scoped
// settings the legacy fields still carry for the same connection.
//
// A providers-only write stores an entry's connection fields only — the
// dashboard's partition strips the rest — while project.llm.config and
// project.blurb_llm.config keep what was there before. Those settings are
// still LIVE: the resolver merges an entry's config under every row on it. So
// deriving a pre-fill from the stored entries alone dropped a token cap or a
// wire override, and resolved a toggle to the project default instead of the
// value the slot actually ran with.
//
// Only where the entry says nothing itself, and only for a connection the
// legacy fields describe: a stored value is newer and wins.
func withLegacyModelConfig(entries []llmlayer.ProviderEntry, project *models.Project) []llmlayer.ProviderEntry {
	if len(entries) == 0 {
		return entries
	}
	legacy := map[string]map[string]string{
		llmlayer.DefaultProviderID: llmlayer.ModelConfig(project.LLM.Config),
	}
	legacyProvider := map[string]string{
		llmlayer.DefaultProviderID: project.LLM.Provider,
	}
	if b := project.BlurbLLM; b != nil {
		legacy[llmlayer.BlurbProviderID] = llmlayer.ModelConfig(b.Config)
		legacyProvider[llmlayer.BlurbProviderID] = b.Provider
	}

	out := make([]llmlayer.ProviderEntry, 0, len(entries))
	for _, e := range entries {
		id := llmlayer.NormalizeProviderID(e.ID)
		source := legacy[id]
		if len(source) > 0 && strings.TrimSpace(legacyProvider[id]) == strings.TrimSpace(e.Provider) {
			cfg := make(map[string]string, len(source)+len(e.Config))
			for k, v := range source {
				cfg[k] = v
			}
			for k, v := range e.Config {
				cfg[k] = v
			}
			e.Config = cfg
		}
		out = append(out, e)
	}
	return out
}

// seedableRows keeps the derived rows whose model was chosen for the
// connection the row would name, and drops the rest.
//
// Per row, not once for the default. Each derived row carries a model taken
// from the legacy fields, and the connection it names may be a STORED one
// that has moved since: a providers-only write that gives Vertex AI a
// dedicated endpoint leaves project.llm naming the publisher catalogue, and
// pre-filling that publisher model id against the endpoint offers a value
// that cannot serve. A row naming an entry the project does not have at all —
// the legacy blurb slot, where the stored entries have no "blurb" — would be
// refused on save with a message about an id nobody typed.
//
// Everything is kept by construction when the entries were seeded from the
// same legacy fields, so this only withholds a pre-fill that would be wrong.
func seedableRows(
	project *models.Project,
	entries []llmlayer.ProviderEntry,
	rows map[string]llmlayer.LayerModel,
) map[string]llmlayer.LayerModel {
	byID := map[string]llmlayer.ProviderEntry{}
	for _, e := range entries {
		byID[llmlayer.NormalizeProviderID(e.ID)] = e
	}
	// What the LEGACY fields say each reserved slot's connection is, which is
	// what the derived models were chosen against. EffectiveProviders answers
	// with the stored entries when there are any, so the synthesis is asked
	// for explicitly by clearing them on a copy.
	legacyOnly := project.LLMLayerConfig()
	legacyOnly.Providers = nil
	legacy := map[string]llmlayer.ProviderEntry{}
	for _, e := range legacyOnly.EffectiveProviders() {
		legacy[llmlayer.NormalizeProviderID(e.ID)] = e
	}

	out := map[string]llmlayer.LayerModel{}
	for key, lm := range rows {
		id := llmlayer.NormalizeProviderID(lm.ProviderID)
		entry, present := byID[id]
		if !present {
			continue
		}
		was, known := legacy[id]
		if !known {
			continue
		}
		if !sameConnection(entry, was) {
			continue
		}
		out[key] = lm
	}
	// A row set without the default row is not a configuration the settings
	// page can show, and validation requires that row — so an incomplete
	// pre-fill is no pre-fill.
	if _, ok := out[llmlayer.DefaultLayer]; !ok {
		return nil
	}
	return out
}

// GetProjectLLMConfig returns the per-layer configuration for the settings
// page, seeding it from the legacy fields when the project has never been
// configured.
//
// The seed is returned here rather than in the project document so that a
// client which round-trips GET /projects/{id} into a PUT cannot silently
// configure the project and skip the review the gate exists to force.
//
// GET /api/v1/projects/{id}/llm/config
func (h *ProjectsHandler) GetProjectLLMConfig(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	project, err := h.repo.GetByID(r.Context(), id)
	if err != nil || project == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	writeJSON(w, http.StatusOK, projectLLMConfigFor(project))
}

// projectLLMConfigFor builds the per-layer configuration as this endpoint
// reports it: the stored halves, each seeded from the legacy fields where it
// is not stored, with the default row's toggles stated explicitly.
//
// Extracted because the REVISION is a fingerprint of exactly this. The
// revision has to move when the configuration a client is SHOWN changes, and
// a second rendering built to mirror this one drifted from it in both
// directions, round after round — a legacy toggle write that moved the shown
// value without moving the revision, a client echoing this response back and
// bumping it for no change, a seeded half, a resolved toggle, a synthesised
// entry. Two renderings cannot be kept in agreement by care. One can only
// agree with itself.
func projectLLMConfigFor(project *models.Project) projectLLMConfigResponse {
	resp := projectLLMConfigResponse{
		Configured:      project.LLMConfigured(),
		Version:         project.LLMConfigVersion,
		RequiredVersion: llmlayer.ConfigVersion,
		Revision:        project.LLMConfigRevision,
		Providers:       project.LLMProviders,
		LayerModels:     project.LayerModels,
	}
	seedProjectLLMConfig(project, &resp)
	if resp.LayerModels == nil {
		resp.LayerModels = map[string]llmlayer.LayerModel{}
	}
	if resp.Providers == nil {
		resp.Providers = []llmlayer.ProviderEntry{}
	}
	resp.LayerModels = withEffectiveDefaultToggles(project, resp.LayerModels)
	return resp
}

// withEffectiveDefaultToggles states the default row's two booleans
// explicitly, because the form's fallback is not the backend's.
//
// A configured project whose default row omits them still resolves them
// from the legacy project fields — that is what those fields have always
// meant — while the Models tab falls back to caching ON and reasoning OFF.
// A project running with caching off and reasoning on therefore showed the
// exact opposite in both controls, and every override inheriting from that
// row showed it too. A control that reports the opposite of what runs is
// worse than no control.
//
// Resolved rather than guessed, so the value shown is the value that runs
// and saving the untouched form changes nothing. Only an EXISTING default
// row is touched: inventing one would put a model-less row in front of a
// project that has no provider at all.
func withEffectiveDefaultToggles(p *models.Project, rows map[string]llmlayer.LayerModel) map[string]llmlayer.LayerModel {
	row, ok := rows[llmlayer.DefaultLayer]
	if !ok {
		return rows
	}
	spec, err := p.LayerSpecUnchecked(llmlayer.DefaultLayer)
	if err != nil {
		return rows
	}
	cfg := make(map[string]string, len(row.Config)+2)
	for k, v := range row.Config {
		cfg[k] = v
	}
	if _, set := cfg[gollm.PromptCacheKey]; !set {
		cfg[gollm.PromptCacheKey] = strconv.FormatBool(spec.PromptCache)
	}
	if _, set := cfg[gollm.ReasoningEnabledKey]; !set {
		cfg[gollm.ReasoningEnabledKey] = strconv.FormatBool(spec.Reasoning)
	}
	row.Config = cfg

	// Copied, not mutated: rows may be the stored project's own map.
	out := make(map[string]llmlayer.LayerModel, len(rows))
	for k, v := range rows {
		out[k] = v
	}
	out[llmlayer.DefaultLayer] = row
	return out
}

// applyLLMLayerUpdate merges the request's per-layer LLM configuration onto
// the stored project, runs every guard the plural shape newly requires,
// stamps the configuration version and dual-writes the legacy mirror.
//
// Writes the error response and returns false on refusal, following the
// rejectAnchoringPromotion idiom already used in this handler. The returned
// slice names the provider entries this write removed, so their credentials
// can be neutralised once the save succeeds.
func (h *ProjectsHandler) applyLLMLayerUpdate(
	w http.ResponseWriter,
	r *http.Request,
	existing, incoming *models.Project,
	sentFields map[string]json.RawMessage,
	// before is the stored configuration as it was BEFORE the caller merged
	// the request's legacy fields onto `existing`. Taking it here would be
	// too late: project.llm has already moved, and both the fingerprint and
	// the repoint guard read through it.
	before llmPreMergeState,
) (bool, []llmlayer.ProviderEntry) {
	// Managed mode: managedai.Apply has already replaced the incoming
	// per-layer configuration with the gateway preset wholesale, so there is
	// nothing user-supplied left to guard and nothing optional about applying
	// it — a managed project is configured by construction whether or not the
	// request mentioned the fields.
	// The precondition is judged before the managed-mode return: a malformed
	// one is a client error whatever the deployment does with the
	// configuration afterwards, and documenting a 400 that a managed
	// deployment answers 200 to would be a lie about the API.
	if status, msg := llmConfigRevisionConflict(existing, before.pin); msg != "" {
		writeError(w, status, msg)
		return false, nil
	}

	if managedai.Enabled() {
		existing.LLMProviders = incoming.LLMProviders
		existing.LayerModels = incoming.LayerModels
		existing.LLMConfigVersion = incoming.LLMConfigVersion
		// The gateway preset replaces the configuration wholesale, and the
		// first write after it is enabled or changed moves what every client
		// is shown. Skipping the bump here left a client holding the old
		// revision able to pass a precondition against a configuration it
		// has never seen. The advance itself happens in the write.
		return true, nil
	}

	_, providersSent := sentFields["llm_providers"]
	_, layersSent := sentFields["layer_models"]

	// The conditional write, checked before anything is merged.
	//
	// Honoured whenever a pin is SENT, whatever else the body carries. It is
	// tempting to scope this to requests that name an LLM field, on the
	// grounds that nothing else can disturb the configuration — but the
	// update handler reads the project, merges the request onto it and writes
	// the whole document back, so an unrelated edit made from a stale read
	// writes its stale copy of the LLM fields too. A pin on such a request is
	// therefore a meaningful assertion, and refusing it is what makes the
	// guard cover the write rather than only the fields.
	//
	// A client that sends no pin keeps the unconditional behaviour it has
	// always had. Judged above, before the managed-mode return.

	if !providersSent && !layersSent {
		// Nothing per-layer in this request — but a client may still have
		// sent the LEGACY llm block, and on a configured project that block
		// is only a mirror. Changing it alone would move the mirror and
		// nothing the product reads: the user picks a model, gets a 200, and
		// every layer keeps running the old one.
		//
		// So a legacy write on a configured project moves the DEFAULT LAYER
		// too, which is what "set this project's model" has always meant. An
		// older dashboard build, a script, or a curl keeps working rather
		// than silently doing nothing.
		//
		// The same holds for the other three legacy fields, each of which is
		// now a row setting: blurb_llm is the table-description row, and the
		// two toggles are config entries on the default row.
		_, llmSent := sentFields["llm"]
		// A NULL blurb_llm is "there is no legacy override", not "remove the
		// layer". It is what this API returns for a project whose table
		// descriptions are on a secondary entry — the mirror is
		// deliberately empty there — so any client that reads a project and
		// writes it back sends it, and treating that as a clear silently
		// dropped the user's override and sent indexing back to the default
		// model with a 200.
		blurbSent := isNonNullJSON(sentFields["blurb_llm"])
		_, cacheSent := sentFields["prompt_cache_enabled"]
		_, reasoningSent := sentFields["reasoning_enabled"]
		if (llmSent || blurbSent || cacheSent || reasoningSent) && existing.LLMConfigured() {
			if llmSent {
				mirrorLegacyLLMOntoDefaultLayer(existing)
			}
			if blurbSent {
				mirrorLegacyBlurbOntoTableDescriptions(existing)
			}
			if cacheSent {
				setDefaultRowToggle(existing, gollm.PromptCacheKey, existing.PromptCacheEnabled)
			}
			if reasoningSent {
				setDefaultRowToggle(existing, gollm.ReasoningEnabledKey, existing.ReasoningEnabled)
			}
			if msg := validateLLMLayerConfig(existing); msg != "" {
				writeError(w, http.StatusBadRequest, msg)
				return false, nil
			}
			// The entries this path REWROTE are subject to the deployment's
			// provider allow-list like any others. Without this, a legacy
			// blurb_llm write was a way around it: it rewrites the shared
			// reserved blurb entry, so every layer pointing at that entry
			// moved to a forbidden provider with only a shape check in the
			// way.
			if err := checkLLMProviderEntriesAllowed(r.Context(), existing); err != nil {
				if writePolicyError(w, err) {
					return false, nil
				}
				writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
				return false, nil
			}
			dualWriteLegacyLLM(existing)
		}
		// Outside the configured-only branch above: on a project with no
		// stored rows that branch does not run at all, and yet the legacy
		// write has just moved the values the settings page is shown. The
		return true, nil
	}

	removed := existing.LLMProviders

	if providersSent {
		incomingCopy := incoming.LLMProviders
		if msg := llmProviderRemovalConflict(existing, incoming); msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return false, nil
		}
		// Only for a write that does NOT carry the rows. A request sending
		// both halves has said what the rows are, and validateLLMLayerConfig
		// below judges them — the settings page repoints and re-chooses in
		// one request, which is the shape this refusal asks for.
		if !layersSent {
			// What a CLEARED list leaves behind: the resolver's synthesis
			// from the legacy block, which is also what
			// applyLLMLayerUpdate materialises below. existing.LLMProviders
			// still holds the stored list at this point, so asking it
			// would answer about the configuration being replaced.
			synthesised := existing.LLMLayerConfig()
			synthesised.Providers = nil
			if msg := llmProviderRepointConflict(
				before.entries, existing.LayerModels, incoming, synthesised.EffectiveProviders(),
			); msg != "" {
				writeError(w, http.StatusBadRequest, msg)
				return false, nil
			}
		}
		existing.LLMProviders = incomingCopy
	}
	if layersSent {
		existing.LayerModels = incoming.LayerModels
	}
	normalizeLLMLayerConfig(existing)
	keepInheritedDefaultToggles(existing, before.inheritedDefaultToggleKeys)

	if msg := validateLLMLayerConfig(existing); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return false, nil
	}
	if err := checkLLMProviderEntriesAllowed(r.Context(), existing); err != nil {
		if writePolicyError(w, err) {
			return false, nil
		}
		writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
		return false, nil
	}

	// Materialise the entries before the mirror is rewritten over the fields
	// they were synthesised FROM.
	//
	// A legacy project sending only layer_models validates against entries
	// synthesised from llm and blurb_llm, and those entries are real to the
	// resolver — a row may name the synthesised "blurb" entry. But nothing
	// had persisted them, and dualWriteLegacyLLM then rewrites blurb_llm
	// (clearing it when table descriptions match the default), so the entry
	// that row pointed at stopped existing: the update succeeded and the
	// layer silently fell back to the default provider.
	//
	// Only when there are ROWS to serve. A PUT clearing both halves is an
	// explicit reset, and rematerialising entries from the legacy mirror
	// turned it into "providers with no layer rows" — a state the settings
	// page will not re-seed, because it seeds only when both halves are
	// empty, so the user lost their default model with nothing to restore
	// it from.
	if len(existing.LLMProviders) == 0 && len(existing.LayerModels) > 0 {
		existing.LLMProviders = existing.EffectiveLLMProviders()
	}

	stampLLMConfigVersion(existing)
	dualWriteLegacyLLM(existing)

	if !providersSent {
		return true, nil
	}
	return true, removedProviderEntries(removed, existing.LLMProviders)
}

// mirrorLegacyLLMOntoDefaultLayer moves a legacy llm write onto the default
// layer row, so a client that only knows the single-provider shape still
// changes what the product reads.
//
// The default ENTRY's provider and connection config move with it — the model
// is the layer's, but a provider change is a connection change. Only the
// default entry is touched: a legacy write carries no information about any
// other entry, and inventing one would be worse than ignoring it.
func mirrorLegacyLLMOntoDefaultLayer(p *models.Project) {
	if p.LLM.Provider == "" {
		return
	}
	entries := p.LLMProviders
	if len(entries) == 0 {
		entries = p.EffectiveLLMProviders()
	}
	updated := make([]llmlayer.ProviderEntry, 0, len(entries))
	sawDefault := false
	providerChanged := false
	for _, e := range entries {
		if llmlayer.NormalizeProviderID(e.ID) == llmlayer.DefaultProviderID {
			sawDefault = true
			providerChanged = e.Provider != "" && e.Provider != p.LLM.Provider
			e.Provider = p.LLM.Provider
			e.Config = llmlayer.ConnectionConfig(p.LLM.Config)
		}
		updated = append(updated, e)
	}
	if !sawDefault {
		updated = append([]llmlayer.ProviderEntry{{
			ID:       llmlayer.DefaultProviderID,
			Provider: p.LLM.Provider,
			Config:   llmlayer.ConnectionConfig(p.LLM.Config),
		}}, updated...)
	}
	p.LLMProviders = updated

	if p.LayerModels == nil {
		p.LayerModels = map[string]llmlayer.LayerModel{}
	}
	row := p.LayerModels[llmlayer.DefaultLayer]
	row.ProviderID = llmlayer.DefaultProviderID
	row.Model = p.LLM.Model
	// The keys ConnectionConfig kept off the ENTRY are model-scoped, so
	// they belong on the row — dropping them would accept a legacy write of
	// max_output_tokens or reasoning_enabled with a 200 and silently discard
	// it. Replaced rather than merged: for a caller writing the legacy block,
	// that block is the whole truth about the default pair.
	row.Config = llmlayer.ModelConfig(p.LLM.Config)
	p.LayerModels[llmlayer.DefaultLayer] = row

	// A legacy PROVIDER change moves every layer on that entry to the new
	// model too.
	//
	// Before per-layer models, `llm` was the whole project's model — so a
	// legacy client switching provider means "this project now uses this".
	// Moving only the default row left an override on the same entry
	// holding the previous provider's model: `claude/gpt-4o-mini`, accepted
	// with a 200 because validation only asks that a model be non-empty,
	// and rejected by the provider at run time. A per-layer choice that
	// cannot survive the switch is better replaced than left invalid; rows
	// on OTHER entries are explicitly elsewhere and are untouched.
	if !providerChanged {
		return
	}
	for key, lm := range p.LayerModels {
		if key == llmlayer.DefaultLayer {
			continue
		}
		if llmlayer.NormalizeProviderID(lm.ProviderID) != llmlayer.DefaultProviderID {
			continue
		}
		lm.Model = p.LLM.Model
		p.LayerModels[key] = lm
	}
}

// llmPreMergeState is what the update handler captures about a project BEFORE
// it merges a request onto it: the fingerprint the revision bump compares
// against, and the provider entries the repoint guard judges from.
//
// Both read through project.llm for a project with no entries of its own, and
// the merge rewrites that field — so both have to be taken first or they
// compare the request against itself.
type llmPreMergeState struct {
	fingerprint string
	entries     []llmlayer.ProviderEntry
	// pin is the revision the request asserted, parsed ONCE: nil when it
	// asserted none. Carried here so the comparison the handler makes and
	// the expectation the write enforces cannot disagree about what was
	// sent.
	pin *int
	// revision is what this request actually READ, which is what an
	// unpinned configuration write is held to.
	revision int
	// inheritedDefaultToggleKeys are the default row's toggles that were
	// INHERITED rather than set, before this request.
	//
	// Kept so a write that merely echoes what GET stated cannot silently
	// turn inheritance into a pin. See keepInheritedDefaultToggles.
	inheritedDefaultToggleKeys []string
}

func captureLLMPreMergeState(p *models.Project, pin *int) llmPreMergeState {
	return llmPreMergeState{
		fingerprint:                llmConfigFingerprint(p),
		entries:                    p.EffectiveLLMProviders(),
		pin:                        pin,
		revision:                   p.LLMConfigRevision,
		inheritedDefaultToggleKeys: inheritedDefaultToggleKeys(p),
	}
}

// inheritedDefaultToggleKeys reports which of the default row's two toggles
// were INHERITED rather than set, before this request touched anything.
func inheritedDefaultToggleKeys(p *models.Project) []string {
	row := p.LayerModels[llmlayer.DefaultLayer]
	var out []string
	for _, key := range []string{gollm.PromptCacheKey, gollm.ReasoningEnabledKey} {
		if _, set := row.Config[key]; !set {
			out = append(out, key)
		}
	}
	return out
}

// keepInheritedDefaultToggles drops a default-row toggle this write would
// turn from inherited into explicit without changing its value.
//
// GET /llm/config states both toggles on that row whatever the stored map
// says, so the form shows what runs. A client that round-trips the response
// back — which is what a careful one does, and what the dashboard does — then
// sends them as explicit row values, and storing them PINS what was
// inheritance. Nothing visible changes, so nothing tells anyone: the next
// change to the project-level toggle moves what every other layer resolves
// and leaves this row behind.
//
// Only where the row did not already set the key, and only where dropping it
// leaves the row resolving to the SAME value against the configuration this
// write produces. A different value is a real choice and is kept.
//
// Resolved rather than compared against what it used to inherit: inheritance
// does not come from one place. A project-level toggle and an entry's own
// config both feed it, and which wins depends on whether rows exist — so on
// the first save of a project with stored connections and no rows, the value
// a row was inheriting and the value it would inherit afterwards differ, and
// dropping the key on the strength of the old one discarded a real setting.
// Asking the merged configuration is the only question that stays correct
// while the configuration itself is changing.
func keepInheritedDefaultToggles(p *models.Project, inheritedKeys []string) {
	if len(inheritedKeys) == 0 || len(p.LayerModels) == 0 {
		return
	}
	row, ok := p.LayerModels[llmlayer.DefaultLayer]
	if !ok || len(row.Config) == 0 {
		return
	}
	for _, key := range inheritedKeys {
		value, set := row.Config[key]
		if !set {
			continue
		}
		// Would the row resolve to this anyway with the key gone?
		delete(row.Config, key)
		p.LayerModels[llmlayer.DefaultLayer] = row
		spec, err := p.LayerSpecUnchecked(llmlayer.DefaultLayer)
		resolves := ""
		if err == nil {
			switch key {
			case gollm.PromptCacheKey:
				resolves = boolConfigValue(spec.PromptCache)
			case gollm.ReasoningEnabledKey:
				resolves = boolConfigValue(spec.Reasoning)
			}
		}
		if err != nil || resolves != value {
			// It would not: the value is load-bearing, so put it back.
			row.Config[key] = value
			p.LayerModels[llmlayer.DefaultLayer] = row
		}
	}
	if len(row.Config) == 0 {
		row.Config = nil
		p.LayerModels[llmlayer.DefaultLayer] = row
	}
}

// llmWriteExpectation is the revision the WRITE must still find stored.
//
// The client's assertion when it made one — it may be older than this
// request's own read, and it is the one the client wants checked. Otherwise
// the revision this request read, but only for a write that touches the
// configuration: that is what stops an unpinned write landing on a
// configuration it never saw and reverting it under a revision someone else
// is holding.
//
// Nothing for a write that does not persist an LLM field, since it cannot
// disturb one.
//
// Managed mode is NOT exempt. The gateway preset is authoritative, but the
// write still persists the configuration — including the two project toggles,
// which a rename reads and writes back — so an unpinned managed write could
// restore a stale one after a concurrent change had advanced the revision,
// and the same revision would then identify two configurations. Being held to
// what it read costs nothing when nothing else is writing.
func llmWriteExpectation(before llmPreMergeState, persistsLLMConfig bool) *int {
	if before.pin != nil {
		return before.pin
	}
	if !persistsLLMConfig {
		return nil
	}
	read := before.revision
	return &read
}

// llmConfigAdvances reports whether the write should advance the revision.
//
// On a real change, and only on a real change — deliberately, because the two
// alternatives are mutually exclusive and this is the one that serves users.
//
// Advancing on every write that NAMES an LLM field, pinned or not, would also
// be defensible: such a request was composed from a read this handler cannot
// reconcile atomically, so if the configuration moved in between, the write
// lands with the older one and publishes it under a revision an editor
// already holds. But the cost falls on the wrong person. A client that sends
// no pin has opted out of concurrency control; making its no-op write bump
// the revision hands a 409 to every OTHER editor for a change nobody made,
// and "reload and re-apply" is then a lie. A round trip of GET /llm/config
// into a PUT — which is exactly what a careful API client does — is such a
// no-op.
//
// So an unpinned client gets what it asked for and no more, and a pinned one
// is told the truth. That is the trade.
func llmConfigAdvances(p *models.Project, before llmPreMergeState) bool {
	return llmConfigFingerprint(p) != before.fingerprint
}

// llmFieldSent reports whether a request named any part of the LLM
// configuration. A request that named none must not write one.
func llmFieldSent(sentFields map[string]json.RawMessage) bool {
	for _, k := range []string{
		"llm_providers", "layer_models", "llm", "blurb_llm",
		"prompt_cache_enabled", "reasoning_enabled",
	} {
		if _, ok := sentFields[k]; ok {
			return true
		}
	}
	return false
}

// canonicaliseSentFields lower-cases the keys of the "what did the client
// send" map, so every guard that reads it agrees with the decoder that bound
// the body. See the note at the call site.
func canonicaliseSentFields(sent map[string]json.RawMessage) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage, len(sent))
	for k, v := range sent {
		lower := strings.ToLower(k)
		// An exact-case key wins, as it does in the decoder.
		if _, taken := out[lower]; taken && lower != k {
			continue
		}
		out[lower] = v
	}
	return out
}

// ambiguousLLMConfigRevisionPin reports a body that names the precondition
// more than once, in any spelling.
//
// Only one can be honoured. Two different cases leave the winner to map
// iteration order, and two IDENTICAL keys are collapsed by the decoder with
// the last one silently winning — so the same body could save or conflict
// depending on nothing the client can see. A request asking for a
// conditional write deserves a refusal it can read.
//
// Counted from the raw TOKENS rather than from a decoded map, because
// decoding is what loses the duplicate.
func ambiguousLLMConfigRevisionPin(body []byte) string {
	dec := json.NewDecoder(bytes.NewReader(body))
	tok, err := dec.Token()
	if err != nil {
		return "" // not an object; the body decode reports it
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return ""
	}
	seen := 0
	depth := 0
	for dec.More() || depth > 0 {
		t, terr := dec.Token()
		if terr != nil {
			return ""
		}
		if delim, ok := t.(json.Delim); ok {
			switch delim {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth < 0 {
					return ""
				}
			}
			continue
		}
		// A string at the top level, in key position, is a field name.
		if depth > 0 {
			continue
		}
		key, ok := t.(string)
		if !ok {
			continue
		}
		if strings.EqualFold(key, "if_llm_config_revision") {
			seen++
		}
		// Skip its value, whatever shape it is.
		if !dec.More() {
			break
		}
		var discard json.RawMessage
		if derr := dec.Decode(&discard); derr != nil {
			return ""
		}
	}
	if seen > 1 {
		return "if_llm_config_revision: sent more than once — use exactly that spelling, once"
	}
	return ""
}

// withEntryToggles lets a value on the default ENTRY override the toggle
// SeedFromLegacy derived.
//
// Two resolvers disagree here, deliberately, and each is right about a
// different thing. SeedFromLegacy models what runs TODAY on an unmigrated
// project — including that the orchestrator ORs the project-level reasoning
// field with the legacy config entry, so a project with the field off and the
// entry on is running with reasoning ON. SpecUnchecked models the per-layer
// rule that applies once rows exist, where the project field wins. Imposing
// the second on the seed made the pre-fill offer to turn reasoning off, and
// saving the untouched form would have done it.
//
// But SeedFromLegacy reads project.llm.config and ignores STORED entries,
// and a value there is merged over the row at run time — so where a stored
// entry names a toggle, that is what runs and the derivation missed it.
//
// So: the entry's value where it has one, SeedFromLegacy's otherwise. Not a
// third resolution of the same question; a choice between the two that exist,
// made on which one has the newer information.
//
// "Has one" means STORED, which is why this reads cfg.Providers rather than
// asking ProviderByID. An effective entry is synthesised from project.llm
// when nothing is stored, so its toggles ARE the legacy config's — the very
// input SeedFromLegacy has already reconciled against the project-level
// field. Overriding the derivation with them inverted that precedence: a
// project with prompt_cache_enabled false and llm.config.prompt_cache true
// read back as true, and saving the untouched form turned caching on. An
// override is only newer information if it comes from somewhere the
// derivation has not already looked.
func withEntryToggles(rowConfig map[string]string, cfg llmlayer.ProjectConfig) map[string]string {
	var entry llmlayer.ProviderEntry
	for _, e := range cfg.Providers {
		if llmlayer.NormalizeProviderID(e.ID) == llmlayer.DefaultProviderID {
			entry = e
			break
		}
	}
	if len(entry.Config) == 0 {
		return rowConfig
	}
	out := make(map[string]string, len(rowConfig)+2)
	for k, v := range rowConfig {
		out[k] = v
	}
	for _, key := range []string{gollm.PromptCacheKey, gollm.ReasoningEnabledKey} {
		if v, set := entry.Config[key]; set {
			out[key] = v
		}
	}
	return out
}

// llmConfigFingerprint identifies the configuration a client would be SHOWN
// for this project.
//
// Taken from the one rendering the GET endpoint uses, not from a second one
// built to mirror it. The revision must move when what a client sees changes,
// and what it sees is derived — halves seeded from the legacy fields, the
// default row's toggles resolved from a merge, rows withheld when their
// connection has moved. A mirror of that drifted from it in both directions
// repeatedly: a legacy write moving the shown value while the revision stood
// still, and an unchanged echo of the response bumping it for nothing. This
// cannot drift, because there is only one renderer.
//
// The revision itself is zeroed before encoding: it is the answer, not part
// of the question.
//
// json.Marshal is deterministic for this shape — Go sorts map keys, and the
// slices keep their order — so equal configurations encode equal.
func llmConfigFingerprint(p *models.Project) string {
	shown := projectLLMConfigFor(p)
	shown.Revision = 0
	encoded, err := json.Marshal(shown)
	if err != nil {
		// Unreachable for this shape; a distinct value keeps a marshal
		// failure from reading as "nothing changed" and skipping a bump.
		return "unencodable"
	}
	// Plus the one thing the rendering deliberately hides: WHICH of the
	// default row's toggles are set rather than inherited.
	//
	// The renderer states both whatever the stored map says, because the form
	// has to show what runs — so removing an explicit value that happens to
	// equal the inherited one changes the stored configuration and renders
	// identically. That is a real change: the row stops following the
	// project-level toggle. Without it here, a concurrent save that read the
	// explicit value passed the same revision check and put it back.
	return string(encoded) + "\x00inherits:" + strings.Join(inheritedDefaultToggleKeys(p), ",")
}

// llmConfigRevisionConflict reports a save made against a configuration that
// has since moved.
//
// The pin comes from the REQUEST, not from the document this handler just
// read. The hazard is a stale editor — a page loaded before someone else
// configured the project, whose save would replace their stored rows with the
// ones it was holding — and only the client knows which configuration its
// form was built from. (domain_packs pins from the document the server read,
// which closes a different window: that handler's own read-modify-write.)
//
// Absent from the body, there is no assertion to check and the write proceeds
// as it always has, so no existing client is affected.
//
// Returns the status to refuse with and a user-facing message, or (0, "") to
// proceed. A malformed pin is the CLIENT's mistake and gets a 400: answering
// 409 would tell the user to reload a page whose next save would be refused
// the same way.
func llmConfigRevisionConflict(existing *models.Project, pin *int) (int, string) {
	if pin == nil {
		return 0, ""
	}
	if *pin == existing.LLMConfigRevision {
		return 0, ""
	}
	return http.StatusConflict, llmConfigRevisionConflictMessage
}

// llmConfigRevisionConflictMessage is shared by the comparison above and by
// the conditional write, which can refuse the same request a moment later.
const llmConfigRevisionConflictMessage = "this project's LLM configuration was changed by someone else while you were editing it — reload and re-apply your change"

// parseLLMConfigRevisionPin reads the revision a request asserted.
//
// Parsed once, here, so the comparison the handler makes and the expectation
// the write enforces cannot disagree about what was sent — two readings of
// the same field was how a malformed value ended up refused by one and
// ignored by the other.
//
// An explicit null is a client error, not an omission. A client that
// serialises a missing revision as null is asking for a conditional write and
// would otherwise get an unconditional one, silently losing the protection it
// asked for.
func parseLLMConfigRevisionPin(sentFields map[string]json.RawMessage) (*int, string) {
	raw, sent := sentFields["if_llm_config_revision"]
	if !sent {
		return nil, ""
	}
	// Checked before Unmarshal, which treats a JSON null as a no-op and
	// leaves the int at zero — so a null read as "revision 0", which is the
	// revision of every project that has never been configured. That is an
	// assertion the client never made, and on such a project it would pass.
	if !isNonNullJSON(raw) {
		return nil, "if_llm_config_revision: must be a number — send the revision this page loaded, or omit the field"
	}
	var pin int
	if err := json.Unmarshal(raw, &pin); err != nil {
		return nil, "if_llm_config_revision: must be a number — send the revision this page loaded"
	}
	return &pin, ""
}

// stampLLMConfigVersion records that this project has been configured for the
// current layer vocabulary. Saving the configuration is what clears the gate.
func stampLLMConfigVersion(p *models.Project) {
	if len(p.LayerModels) == 0 {
		// A configuration cleared back to nothing is unconfigured again — the
		// alternative is a project marked configured with no rows to show.
		p.LLMConfigVersion = 0
		return
	}
	if p.LLMConfigVersion < llmlayer.ConfigVersion {
		p.LLMConfigVersion = llmlayer.ConfigVersion
	}
}

// removedProviderEntries returns the entries present before a write and
// absent after it.
func removedProviderEntries(before, after []llmlayer.ProviderEntry) []llmlayer.ProviderEntry {
	if len(before) == 0 {
		return nil
	}
	kept := make(map[string]bool, len(after))
	for _, e := range after {
		kept[llmlayer.NormalizeProviderID(e.ID)] = true
	}
	var out []llmlayer.ProviderEntry
	for _, e := range before {
		if !kept[llmlayer.NormalizeProviderID(e.ID)] {
			out = append(out, e)
		}
	}
	return out
}

// neutraliseProviderSecrets best-effort blanks the stored credentials of
// removed provider entries.
//
// secrets.Provider has no per-key Delete — the cloud backends route deletion
// through IAM-audited tooling on purpose — so an empty Set is the available
// equivalent, matching what the datasource handler does when a datasource is
// removed. Best-effort: the configuration change itself has already landed,
// and failing the response afterwards would be a lie about what was saved.
//
// A reserved entry is never touched: its secret is the legacy key an older
// agent image still reads.
func (h *ProjectsHandler) neutraliseProviderSecrets(ctx context.Context, projectID string, removed []llmlayer.ProviderEntry) {
	if h.secretProvider == nil {
		return
	}
	for _, e := range removed {
		id := llmlayer.NormalizeProviderID(e.ID)
		if llmlayer.IsReservedProviderID(id) {
			continue
		}
		if err := h.secretProvider.Set(ctx, projectID, llmlayer.CredentialsKey(id), ""); err != nil {
			apilog.WithFields(apilog.Fields{
				"project_id":  projectID,
				"provider_id": id,
				"error":       err.Error(),
			}).Warn("Failed to neutralise the credential of a removed LLM provider entry")
		}
	}
}

// applyLLMLayerCreate settles the per-layer configuration of a NEW project.
//
// A create is an explicit configuration act — the user has just chosen a
// provider and a model — so a created project is configured and never born
// gated. A body that carries no layer rows is seeded from the llm / blurb_llm
// fields it did carry, which is also what keeps a client that only knows the
// legacy shape working.
//
// Writes the error response and returns false on refusal.
func applyLLMLayerCreate(w http.ResponseWriter, r *http.Request, p *models.Project) bool {
	// Server-owned, so a body cannot assert one. POST decodes the whole
	// project, and a client cloning one from its GET response would otherwise
	// carry the source project's revision into the new project — and the bump
	// below would increment that rather than start from nothing.
	p.LLMConfigRevision = 0
	normalizeLLMLayerConfig(p)
	if msg := validateLLMLayerConfig(p); msg != "" {
		writeError(w, http.StatusBadRequest, msg)
		return false
	}
	if len(p.LayerModels) == 0 {
		p.SeedLLMLayersFromLegacy()
		// The seed is DERIVED, so it can be something the user never asked
		// for and could not have been saved: a project created with a
		// reasoning-class analysis model seeds that model into table
		// descriptions, whose own rule refuses it, and the first schema index
		// would then fail with the settings page as the only cure. Leaving
		// such a project unconfigured sends the user there instead — with
		// every value pre-filled and one choice to make. The validation above
		// still rejects a bad REQUEST; this judges a configuration nobody
		// typed.
		if msg := validateLLMLayerConfig(p); msg != "" {
			p.LLMProviders = nil
			p.LayerModels = nil
			p.LLMConfigVersion = 0
			return true
		}
	}
	if err := checkLLMProviderEntriesAllowed(r.Context(), p); err != nil {
		if writePolicyError(w, err) {
			return false
		}
		writeError(w, http.StatusInternalServerError, "policy check failed: "+err.Error())
		return false
	}
	stampLLMConfigVersion(p)
	dualWriteLegacyLLM(p)
	// A created project's configuration is its first revision, so an editor
	// that loads it straight away has a pin to send back. Compared against an
	// EMPTY project, so a project created with no LLM configuration at all —
	// or one whose derived seed was just rejected above — is left at 0 with
	// nothing to pin.
	//
	// Create writes the document outright rather than merging onto a stored
	// one, so there is no atomic increment to defer to here.
	if llmConfigFingerprint(p) != llmConfigFingerprint(&models.Project{}) {
		p.LLMConfigRevision = 1
	}
	return true
}

// stampLLMConfigRequired sets the read-time llm_config_required flag the
// dashboard's project-scoped guard reads, so the guard needs no second
// request.
//
// Always false on a managed deployment: the AI configuration surface is
// hidden there, so there is nothing for a user to define and nowhere to send
// them. That is belt and braces beside managedai.Apply stamping the version
// on every write — an old cloud project carries no version until something
// writes it.
func (h *ProjectsHandler) stampLLMConfigRequired(p *models.Project) {
	if p == nil {
		return
	}
	p.LLMConfigRequired = !managedai.Enabled() && !p.LLMConfigured()
}
